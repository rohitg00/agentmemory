import type { IIIClient } from "iii-sdk";
import { randomUUID } from "node:crypto";
import type {
  CompressedObservation,
  SessionSummary,
  MemoryProvider,
  Session,
} from "../types.js";
import { KV } from "../state/schema.js";
import { StateKV } from "../state/kv.js";
import {
  SUMMARY_SYSTEM,
  buildSummaryPrompt,
  REDUCE_SYSTEM,
  buildReducePrompt,
  readSummaryFields,
} from "../prompts/summary.js";
import { SummaryOutputSchema } from "../eval/schemas.js";
import { validateOutput } from "../eval/validator.js";
import { scoreSummary } from "../eval/quality.js";
import { isNoopProvider } from "../providers/noop.js";
import { withLlmDeadline } from "../providers/_fetch.js";
import type { MetricsStore } from "../eval/metrics-store.js";
import { safeAudit } from "./audit.js";
import { logger } from "../logger.js";
import { safeSessionId } from "../utils/utf16.js";
import { scrubRecord } from "./privacy.js";
import { registerSummaryRecoveryFunction } from "./summary-recovery.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { getSummaryTimeoutMs, summaryFingerprint, summaryObservations, summaryRunFingerprint, type SummaryTarget } from "./summary-state.js";

// Per-chunk observation budget when a session is too large to fit in one
// LLM call. Default ≈ 50k input tokens per chunk at ~110 tok/obs — fits
// comfortably in 128k-window models. Override via SUMMARIZE_CHUNK_SIZE.
const CHUNK_SIZE_DEFAULT = 400;
// Concurrent chunk calls share the summary deadline. Increase this for
// large sessions only when the configured provider supports the load.
const CHUNK_CONCURRENCY_DEFAULT = 6;
// Bail on the merged summary if more than this fraction of chunks fail
// to parse — a half-blind narrative is worse than a clean error.
const MAX_SKIP_RATIO = 0.5;

type SummarizeRequest = SummaryTarget & { force?: boolean };

function getChunkSize(): number {
  const raw = process.env.SUMMARIZE_CHUNK_SIZE;
  if (!raw) return CHUNK_SIZE_DEFAULT;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : CHUNK_SIZE_DEFAULT;
}

function getChunkConcurrency(): number {
  const raw = process.env.SUMMARIZE_CHUNK_CONCURRENCY;
  if (!raw) return CHUNK_CONCURRENCY_DEFAULT;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : CHUNK_CONCURRENCY_DEFAULT;
}

async function summarizeChunk(
  provider: MemoryProvider,
  chunk: CompressedObservation[],
  sessionId: string,
  project: string,
  idx: number,
  total: number,
): Promise<SessionSummary | null> {
  try {
    const xml = await provider.summarize(SUMMARY_SYSTEM, buildSummaryPrompt(chunk));
    const parsed = parseSummaryXml(xml, sessionId, project, chunk.length);
    if (!parsed) logger.warn("Summarize chunk parse failed", { sessionId, chunk: `${idx + 1}/${total}` });
    return parsed;
  } catch (err) {
    logger.warn("Summarize chunk LLM call failed", {
      sessionId,
      chunk: `${idx + 1}/${total}`,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

async function produceSummaryXml(
  provider: MemoryProvider,
  compressed: CompressedObservation[],
  sessionId: string,
  project: string,
): Promise<{
  response: string;
  mode: "single" | "chunked";
  chunks: number;
  skipped?: number;
}> {
  const chunkSize = getChunkSize();
  if (compressed.length <= chunkSize) {
    const response = await provider.summarize(
      SUMMARY_SYSTEM,
      buildSummaryPrompt(compressed),
    );
    return { response, mode: "single", chunks: 1 };
  }

  const chunks: CompressedObservation[][] = [];
  for (let i = 0; i < compressed.length; i += chunkSize) {
    chunks.push(compressed.slice(i, i + chunkSize));
  }
  const concurrency = getChunkConcurrency();
  logger.info("Summarize chunking session", {
    sessionId,
    chunks: chunks.length,
    chunkSize,
    concurrency,
    totalObservations: compressed.length,
  });

  // Sparse array preserves chunk → index mapping after parallel resolution,
  // so the reduce step sees partials in chronological order even when some
  // were skipped.
  const partialByIdx: Array<SessionSummary | null> = new Array(chunks.length).fill(null);
  for (let batchStart = 0; batchStart < chunks.length; batchStart += concurrency) {
    const batch = chunks.slice(batchStart, batchStart + concurrency);
    await Promise.all(
      batch.map(async (chunk, j) => {
        const idx = batchStart + j;
        partialByIdx[idx] = await summarizeChunk(
          provider,
          chunk,
          sessionId,
          project,
          idx,
          chunks.length,
        );
      }),
    );
  }

  const skipped = partialByIdx.filter((p) => p === null).length;
  const partials = partialByIdx.filter((p): p is SessionSummary => p !== null);

  if (skipped > Math.floor(chunks.length * MAX_SKIP_RATIO)) {
    throw new Error(
      `too_many_chunks_skipped: ${skipped}/${chunks.length} chunks failed`,
    );
  }
  if (skipped > 0) {
    logger.warn("Summarize chunks partially skipped", {
      sessionId,
      skipped,
      total: chunks.length,
    });
  }

  const reduceInput = partials.map((p) => {
    const originalIdx = partialByIdx.indexOf(p);
    return {
      title: p.title,
      narrative: p.narrative,
      keyDecisions: p.keyDecisions,
      filesModified: p.filesModified,
      concepts: p.concepts,
      obsRangeStart: originalIdx * chunkSize + 1,
      obsRangeEnd: Math.min((originalIdx + 1) * chunkSize, compressed.length),
    };
  });
  const response = await provider.summarize(
    REDUCE_SYSTEM,
    buildReducePrompt(reduceInput),
  );
  return { response, mode: "chunked", chunks: chunks.length, skipped };
}

function parseSummaryXml(
  xml: string,
  sessionId: string,
  project: string,
  obsCount: number,
): SessionSummary | null {
  const fields = readSummaryFields(xml);
  if (!fields.title) return null;

  return {
    sessionId,
    project,
    createdAt: new Date().toISOString(),
    ...fields,
    observationCount: obsCount,
  };
}

function distinctConcepts(concepts: string[]): string[] {
  const seen = new Set<string>();
  return concepts.filter((concept) => {
    const key = concept.trim().replace(/\s+/g, " ").toLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function visibleAt(observation: CompressedObservation): string {
  return observation.compressedAt ?? observation.timestamp;
}

async function reduceWithExisting(
  provider: MemoryProvider,
  existing: SessionSummary,
  delta: SessionSummary,
  total: number,
): Promise<string> {
  const existingEnd = Math.max(1, total - delta.observationCount);
  const partial = (s: SessionSummary, obsRangeStart: number, obsRangeEnd: number) => ({
    title: s.title,
    narrative: s.narrative,
    keyDecisions: s.keyDecisions,
    filesModified: s.filesModified,
    concepts: s.concepts,
    obsRangeStart,
    obsRangeEnd,
  });
  return provider.summarize(
    REDUCE_SYSTEM,
    buildReducePrompt([
      partial(existing, 1, existingEnd),
      partial(delta, existingEnd + 1, total),
    ]),
  );
}

export function registerSummarizeFunction(
  sdk: IIIClient,
  kv: StateKV,
  provider: MemoryProvider,
  metricsStore?: MetricsStore,
): void {
  registerSummaryRecoveryFunction(sdk, kv, () => !isNoopProvider(provider));
  const lockPrefix = `summary:${randomUUID()}`;
  const summarize = async (data: SummarizeRequest | undefined) => {
      const startMs = Date.now();
      if (!data || typeof data.sessionId !== "string" || !data.sessionId.trim()) {
        return { success: false, error: "sessionId is required" };
      }
      const sessionId = safeSessionId(data.sessionId.trim());

      const readSnapshot = async () => {
        const session = await kv.get<Session>(KV.sessions, sessionId);
        if (!session) return null;
        if (data.expectedRun !== undefined && summaryRunFingerprint(session) !== data.expectedRun) return "stale_run" as const;
        const compressed = summaryObservations(await kv.list<CompressedObservation>(KV.observations(sessionId)));
        const storedSummary = compressed.length ? await kv.get<SessionSummary>(KV.summaries, sessionId) : null;
        return { session, compressed, storedSummary };
      };
      // Session start uses this lock. Release it before calling the provider.
      const snapshot = data.expectedRun === undefined
        ? await readSnapshot()
        : await withKeyedLock(`obs:${sessionId}`, readSnapshot);
      if (!snapshot) {
        logger.warn("Session not found for summarize", {
          sessionId,
        });
        return { success: false, error: "session_not_found" };
      }

      if (snapshot === "stale_run") return { success: false, error: snapshot };
      const { session, compressed, storedSummary } = snapshot;

      if (compressed.length === 0) {
        logger.info("No observations to summarize", {
          sessionId,
        });
        return { success: false, error: "no_observations" };
      }

      const summaryRevision = JSON.stringify(storedSummary);
      const existing = data.force === true ? null : storedSummary;
      const fingerprint = summaryFingerprint(session, compressed);
      const coveredCount = existing?.observationCount ?? 0;
      const prefixMatches = existing?.coveredFingerprint && Number.isSafeInteger(coveredCount) &&
        coveredCount > 0 && coveredCount <= compressed.length &&
        summaryFingerprint(session, compressed.slice(0, coveredCount)) === existing.coveredFingerprint;
      if (existing && prefixMatches && coveredCount === compressed.length) {
        return { success: true, unchanged: true, summary: existing };
      }
      const incremental = existing && prefixMatches ? existing : null;
      const input = incremental ? compressed.slice(coveredCount) : compressed;
      const coveredThrough = visibleAt(compressed[compressed.length - 1]);

      if (isNoopProvider(provider)) {
        logger.info("Summarize skipped — no LLM provider configured", {
          sessionId,
        });
        return {
          success: false,
          error: "no_provider",
          reason:
            "No LLM provider chosen; Summarize is a no-op. Set AGENTMEMORY_LLM_PROVIDER and that provider's key in ~/.agentmemory/.env to enable.",
        };
      }

      const deadline = startMs + getSummaryTimeoutMs();
      const call = async (system: string, prompt: string) => {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error("summary_timeout");
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([
            withLlmDeadline(deadline, () => provider.summarize(system, prompt)),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error("summary_timeout")), remaining);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      };
      const boundedProvider: MemoryProvider = {
        name: provider.name,
        compress: (system, prompt) => provider.compress(system, prompt),
        summarize: async (system, prompt) => {
          // Transport retries belong to the provider. Retry only the malformed
          // stage so a broken merge never replays all the successful chunks.
          const xml = await call(system, prompt);
          if (xml && readSummaryFields(xml).title) return xml;
          const delay = 500 + Math.floor(Math.random() * 250);
          if (deadline - Date.now() <= delay) return xml;
          logger.warn("Retrying malformed summary XML", { sessionId, provider: provider.name, delay });
          await new Promise((resolve) => setTimeout(resolve, delay));
          return call(system, prompt);
        },
      };
      try {
        const produced = await produceSummaryXml(boundedProvider, input, sessionId, session.project);
        const incomplete = (produced.skipped ?? 0) > 0;
        let response = produced.response;
        let summary = parseSummaryXml(response, sessionId, session.project, input.length);
        if (summary && incremental) {
          response = await reduceWithExisting(boundedProvider, incremental, summary, compressed.length);
          summary = parseSummaryXml(response, sessionId, session.project, compressed.length);
        }

        if (!response || !response.trim()) {
          logger.warn("Empty provider response on summarize", {
            sessionId, provider: provider.name, mode: incremental ? "incremental" : produced.mode,
            chunks: produced.chunks, observationCount: input.length,
          });
          const latencyMs = Date.now() - startMs;
          if (metricsStore) {
            await metricsStore.record("mem::summarize", latencyMs, false);
          }
          return { success: false, error: "empty_provider_response" };
        }

        if (!summary) {
          const latencyMs = Date.now() - startMs;
          if (metricsStore) {
            await metricsStore.record("mem::summarize", latencyMs, false);
          }
          return { success: false, error: "parse_failed" };
        }
        summary = scrubRecord<SessionSummary>({
          ...summary,
          observationCount: compressed.length,
          ...(incomplete
            ? { incomplete: true, skippedChunks: produced.skipped, totalChunks: produced.chunks }
            : { coveredThrough, coveredFingerprint: fingerprint }),
        });
        if (produced.mode === "chunked" || incremental) {
          summary.concepts = distinctConcepts(summary.concepts);
        }

        const summaryForValidation = {
          title: summary.title,
          narrative: summary.narrative,
          keyDecisions: summary.keyDecisions,
          filesModified: summary.filesModified,
          concepts: summary.concepts,
        };
        const validation = validateOutput(
          SummaryOutputSchema,
          summaryForValidation,
          "mem::summarize",
        );

        if (!validation.valid) {
          const latencyMs = Date.now() - startMs;
          if (metricsStore) {
            await metricsStore.record("mem::summarize", latencyMs, false);
          }
          logger.warn("Summary validation failed", {
            sessionId,
            errors: validation.result.errors,
          });
          return { success: false, error: "validation_failed" };
        }

        const qualityScore = scoreSummary(summaryForValidation);

        const published = await withKeyedLock(`obs:${sessionId}`, async () => {
          const currentSession = await kv.get<Session>(KV.sessions, sessionId);
          if (!currentSession || currentSession.id !== sessionId) return false;
          if (data.expectedRun !== undefined && summaryRunFingerprint(currentSession) !== data.expectedRun) return false;
          const currentObservations = summaryObservations(await kv.list<CompressedObservation>(KV.observations(sessionId)));
          if (summaryFingerprint(currentSession, currentObservations) !== fingerprint ||
              JSON.stringify(await kv.get(KV.summaries, sessionId)) !== summaryRevision) return false;
          await kv.set(KV.summaries, sessionId, summary);
          return true;
        });
        if (!published) return { success: false, error: "source_changed" };
        await safeAudit(kv, "compress", "mem::summarize", [sessionId], {
          title: summary.title,
          observationCount: compressed.length,
          newObservations: input.length,
        });

        const latencyMs = Date.now() - startMs;
        if (metricsStore) {
          await metricsStore.record(
            "mem::summarize",
            latencyMs,
            true,
            qualityScore,
          );
        }

        logger.info("Session summarized", {
          sessionId,
          title: summary.title,
          decisions: summary.keyDecisions.length,
          qualityScore,
          valid: validation.valid,
        });

        return { success: true, summary, qualityScore, incremental: incremental !== null, ...(incomplete ? { incomplete: true } : {}) };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const latencyMs = Date.now() - startMs;
        if (metricsStore) {
          await metricsStore.record("mem::summarize", latencyMs, false);
        }
        logger.error("Summarize failed", {
          sessionId,
          error: msg,
        });
        return { success: false, error: msg };
      }
    };
  sdk.registerFunction("mem::summarize", (data: SummarizeRequest | undefined) =>
    typeof data?.sessionId === "string" && data.sessionId.trim()
      ? withKeyedLock(`${lockPrefix}:${data.sessionId.trim()}`, () => summarize(data))
      : summarize(data),
  );
}
