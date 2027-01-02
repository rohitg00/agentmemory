import type { IIIClient } from "iii-sdk";
import type {
  CompressedObservation,
  EnrichedChunk,
  MemoryProvider,
} from "../types.js";
import { KV, generateId } from "../state/schema.js";
import type { StateKV } from "../state/kv.js";
import { recordAudit } from "./audit.js";
import { logger } from "../logger.js";
import { lastAnswerText } from "../prompts/xml.js";
import { withinDeadline } from "../providers/_fetch.js";

const WINDOW_TIMEOUT_MS = 180_000;

const SLIDING_WINDOW_SYSTEM = `You are a contextual enrichment engine. Given a primary observation and its surrounding context window (previous and next observations from the same session), produce an enriched version.

Your tasks:
1. ENTITY RESOLUTION: Replace all pronouns, implicit references ("that framework", "the file", "it", "he/she") with the explicit entity names found in the context window.
2. PREFERENCE MAPPING: Extract any user preferences, constraints, or opinions expressed directly or indirectly.
3. CONTEXT BRIDGES: Add brief contextual links that make this chunk self-contained without reading adjacent chunks.

Output EXACTLY this XML:
<enriched>
  <content>The fully enriched, self-contained text with all references resolved</content>
  <resolved_entities>
    <entity original="pronoun or reference" resolved="explicit entity name"/>
  </resolved_entities>
  <preferences>
    <preference>extracted user preference or constraint</preference>
  </preferences>
  <context_bridges>
    <bridge>contextual link to adjacent information</bridge>
  </context_bridges>
</enriched>

Rules:
- The enriched content MUST be understandable in complete isolation
- Resolve ALL ambiguous references using the context window
- Do not hallucinate entities not present in the window
- Preserve factual accuracy while adding clarity`;

function buildWindowPrompt(
  primary: CompressedObservation,
  before: CompressedObservation[],
  after: CompressedObservation[],
): string {
  const parts: string[] = [];

  if (before.length > 0) {
    parts.push("=== PRECEDING CONTEXT ===");
    for (const obs of before) {
      parts.push(`[${obs.type}] ${obs.title}: ${obs.narrative}`);
      if (obs.facts.length > 0) parts.push(`Facts: ${obs.facts.join("; ")}`);
      if (obs.concepts.length > 0)
        parts.push(`Concepts: ${obs.concepts.join(", ")}`);
    }
  }

  parts.push("\n=== PRIMARY OBSERVATION (enrich this) ===");
  parts.push(`Type: ${primary.type}`);
  parts.push(`Title: ${primary.title}`);
  if (primary.subtitle) parts.push(`Subtitle: ${primary.subtitle}`);
  parts.push(`Narrative: ${primary.narrative}`);
  if (primary.facts.length > 0)
    parts.push(`Facts: ${primary.facts.join("; ")}`);
  if (primary.concepts.length > 0)
    parts.push(`Concepts: ${primary.concepts.join(", ")}`);
  if (primary.files.length > 0)
    parts.push(`Files: ${primary.files.join(", ")}`);

  if (after.length > 0) {
    parts.push("\n=== FOLLOWING CONTEXT ===");
    for (const obs of after) {
      parts.push(`[${obs.type}] ${obs.title}: ${obs.narrative}`);
      if (obs.facts.length > 0) parts.push(`Facts: ${obs.facts.join("; ")}`);
    }
  }

  return parts.join("\n");
}

function parseEnrichedXml(response: string): {
  content: string;
  resolvedEntities: Record<string, string>;
  preferences: string[];
  contextBridges: string[];
} | null {
  const xml = lastAnswerText(response, "enriched");
  const contentMatch = xml.match(/<content>([\s\S]*?)<\/content>/);
  if (!contentMatch) return null;

  const resolvedEntities: Record<string, string> = {};
  const entityRegex =
    /<entity\s+original="([^"]+)"\s+resolved="([^"]+)"\s*\/>/g;
  let match;
  while ((match = entityRegex.exec(xml)) !== null) {
    resolvedEntities[match[1]] = match[2];
  }

  const preferences: string[] = [];
  const prefRegex = /<preference>([^<]+)<\/preference>/g;
  while ((match = prefRegex.exec(xml)) !== null) {
    preferences.push(match[1]);
  }

  const contextBridges: string[] = [];
  const bridgeRegex = /<bridge>([^<]+)<\/bridge>/g;
  while ((match = bridgeRegex.exec(xml)) !== null) {
    contextBridges.push(match[1]);
  }

  return {
    content: contentMatch[1].trim(),
    resolvedEntities,
    preferences,
    contextBridges,
  };
}

function sortObservations(observations: CompressedObservation[]): CompressedObservation[] {
  return observations.sort(
    (a, b) =>
      new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime(),
  );
}

export function registerSlidingWindowFunction(
  sdk: IIIClient,
  kv: StateKV,
  provider: MemoryProvider,
): void {
  async function enrichWindow(
    sessionId: string,
    allObs: CompressedObservation[],
    primaryIdx: number,
    rawObservationId: string,
    hprev: number,
    hnext: number,
    sessionSignal?: AbortSignal,
  ) {
    let primary = allObs[primaryIdx];
    const observationId = primary.id;
    let before = allObs.slice(Math.max(0, primaryIdx - hprev), primaryIdx);
    let after = allObs.slice(primaryIdx + 1, primaryIdx + 1 + hnext);
    const readObservation = (id: string) =>
      kv.get<CompressedObservation>(KV.observations(sessionId), id);

    try {
      if (sessionSignal) {
        const [livePrimary, liveBefore, liveAfter] = await Promise.all([
          readObservation(observationId),
          Promise.all(before.map((obs) => readObservation(obs.id))),
          Promise.all(after.map((obs) => readObservation(obs.id))),
        ]);
        sessionSignal.throwIfAborted();
        if (livePrimary === null) {
          return { success: false, error: "Observation not found" };
        }
        primary = livePrimary;
        before = liveBefore.filter((obs) => obs !== null);
        after = liveAfter.filter((obs) => obs !== null);
      }

      if (before.length === 0 && after.length === 0) {
        return {
          success: true,
          enriched: null,
          reason: "No adjacent context available",
        };
      }

      const prompt = buildWindowPrompt(primary, before, after);
      const response = await provider.compress(
        SLIDING_WINDOW_SYSTEM,
        prompt,
      );
      sessionSignal?.throwIfAborted();
      const parsed = parseEnrichedXml(response);

      if (!parsed) {
        logger.warn("Failed to parse enrichment XML", {
          obsId: rawObservationId,
        });
        return { success: false, error: "parse_failed" };
      }

      const enriched: EnrichedChunk = {
        id: generateId("ec"),
        originalObsId: observationId,
        sessionId,
        content: parsed.content,
        resolvedEntities: parsed.resolvedEntities,
        preferences: parsed.preferences,
        contextBridges: parsed.contextBridges,
        windowStart: Math.max(0, primaryIdx - hprev),
        windowEnd: Math.min(allObs.length - 1, primaryIdx + hnext),
        createdAt: new Date().toISOString(),
      };

      if (sessionSignal) {
        const livePrimary = await readObservation(observationId);
        sessionSignal.throwIfAborted();
        if (livePrimary === null) {
          return { success: false, error: "Observation not found" };
        }
      }

      await kv.set(
        KV.enrichedChunks(sessionId),
        observationId,
        enriched,
      );
      await recordAudit(kv, "observe", "mem::enrich-window", [enriched.id], {
        action: "persist_enriched_chunk",
        sessionId,
        observationId,
      });

      logger.info("Observation enriched via sliding window", {
        obsId: observationId,
        entitiesResolved: Object.keys(parsed.resolvedEntities).length,
        preferencesFound: parsed.preferences.length,
        bridges: parsed.contextBridges.length,
      });

      return { success: true, enriched };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!sessionSignal?.aborted) {
        logger.error("Sliding window enrichment failed", { error: msg });
      }
      return { success: false, error: msg };
    }
  }

  sdk.registerFunction("mem::enrich-window",
    async (data: {
      observationId: string;
      sessionId: string;
      lookback?: number;
      lookahead?: number;
    }) => {
      if (
        !data ||
        typeof data.sessionId !== "string" ||
        !data.sessionId.trim() ||
        typeof data.observationId !== "string" ||
        !data.observationId.trim()
      ) {
        return { success: false, error: "sessionId and observationId are required" };
      }
      const sessionId = data.sessionId.trim();
      const observationId = data.observationId.trim();
      const allObs = sortObservations(await kv.list<CompressedObservation>(
        KV.observations(sessionId),
      ));
      const primaryIdx = allObs.findIndex((o) => o.id === observationId);
      if (primaryIdx === -1) {
        return { success: false, error: "Observation not found" };
      }

      return enrichWindow(
        sessionId, allObs, primaryIdx, data.observationId,
        data.lookback ?? 3, data.lookahead ?? 2,
      );
    },
  );

  sdk.registerFunction("mem::enrich-session",
    async (data: {
      sessionId: string;
      lookback?: number;
      lookahead?: number;
      minImportance?: number;
    }) => {
      if (!data || typeof data.sessionId !== "string" || !data.sessionId.trim()) {
        return { success: false, error: "sessionId is required" };
      }
      const sessionId = data.sessionId.trim();
      const allObs = await kv.list<CompressedObservation>(
        KV.observations(sessionId),
      );
      const minImp = data.minImportance ?? 4;
      const toEnrich = allObs.filter((o) => o.importance >= minImp);
      const orderedObs = toEnrich.length > 0 ? sortObservations(allObs) : [];
      const indexById = new Map<string, number>();
      for (const [index, obs] of orderedObs.entries()) {
        if (!indexById.has(obs.id)) indexById.set(obs.id, index);
      }
      const hprev = data.lookback ?? 3;
      const hnext = data.lookahead ?? 2;

      let enriched = 0;
      let failed = 0;

      for (const obs of toEnrich) {
        const controller = new AbortController();
        try {
          const observationId = typeof obs.id === "string" ? obs.id.trim() : "";
          const primaryIdx = observationId ? indexById.get(observationId) : undefined;
          if (primaryIdx === undefined) {
            failed++;
            continue;
          }
          const deadline = Date.now() + WINDOW_TIMEOUT_MS;
          const result = await withinDeadline(
            enrichWindow(
              sessionId, orderedObs, primaryIdx, obs.id, hprev, hnext, controller.signal,
            ),
            deadline,
          );
          if (result.success) enriched++;
          else failed++;
        } catch {
          controller.abort(new Error("Window enrichment timed out"));
          failed++;
        }
      }

      logger.info("Session enrichment complete", {
        sessionId,
        total: toEnrich.length,
        enriched,
        failed,
      });

      return { success: true, total: toEnrich.length, enriched, failed };
    },
  );
}
