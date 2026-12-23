import type { IIIClient } from "iii-sdk";
import type {
  CompressedObservation,
  Memory,
  Session,
  MemoryProvider,
} from "../types.js";
import { KV, fingerprintId, generateId } from "../state/schema.js";
import { StateKV, collectAll } from "../state/kv.js";
import { scanSessionObservations } from "../state/observation-scan.js";
import { safeAudit } from "./audit.js";
import { withKeyedLocks } from "../state/keyed-mutex.js";
import { stableStringify } from "../capture/event-id.js";
import { supersededAt } from "../state/memory-utils.js";
import { flushIndexSave, indexMemory, unindexMemory } from "./search.js";

const CONSOLIDATION_SYSTEM = `You are a memory consolidation engine. Given a set of related observations from coding sessions, synthesize them into a single long-term memory.

Output XML:
<memory>
  <type>pattern|preference|architecture|bug|workflow|fact</type>
  <title>Concise memory title (max 80 chars)</title>
  <content>2-4 sentence description of the learned insight</content>
  <concepts>
    <concept>key term</concept>
  </concepts>
  <files>
    <file>relevant/file/path</file>
  </files>
  <strength>1-10 how confident/important this memory is</strength>
</memory>`;

import { lastAnswerText, getXmlTag, getXmlChildren } from "../prompts/xml.js";
import { logger } from "../logger.js";
import { withLlmDeadline } from "../providers/_fetch.js";

function parseMemoryXml(
  response: string,
  sessionIds: string[],
): Omit<Memory, "id" | "createdAt" | "updatedAt"> | null {
  const xml = lastAnswerText(response, "memory");
  const type = getXmlTag(xml, "type");
  const title = getXmlTag(xml, "title");
  const content = getXmlTag(xml, "content");
  if (!type || !title || !content) return null;

  const validTypes = new Set([
    "pattern",
    "preference",
    "architecture",
    "bug",
    "workflow",
    "fact",
  ]);

  return {
    type: (validTypes.has(type) ? type : "fact") as Memory["type"],
    title,
    content,
    concepts: getXmlChildren(xml, "concepts", "concept"),
    files: getXmlChildren(xml, "files", "file"),
    sessionIds,
    strength: Math.max(
      1,
      Math.min(10, parseInt(getXmlTag(xml, "strength") || "5", 10) || 5),
    ),
    version: 1,
    isLatest: true,
  };
}

function evidence(o: CompressedObservation) {
  return { id: o.id, type: o.type, title: o.title, narrative: o.narrative, files: o.files, importance: o.importance, concepts: o.concepts };
}

type Source = ReturnType<typeof evidence> & { sid: string };
const MAX_SOURCES_PER_CONCEPT = 8;

function consolidationKey(sources: Source[]): string {
  const rows = sources
    .slice()
    .sort((a, b) => (a.sid === b.sid ? (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) : a.sid < b.sid ? -1 : 1));
  return fingerprintId("cons", stableStringify(rows));
}

function sameIds(left: string[] | undefined, right: string[]): boolean {
  const ids = new Set(left);
  return ids.size === right.length && right.every((id) => ids.has(id));
}

export function registerConsolidateFunction(
  sdk: IIIClient,
  kv: StateKV,
  provider: MemoryProvider,
): void {
  sdk.registerFunction("mem::consolidate", 
    async (data: { project?: string; minObservations?: number }) => {
      const minObs = data.minObservations ?? 10;

      const sessions = await kv.list<Session>(KV.sessions);
      const filtered = data.project
        ? sessions.filter((s) => s.project === data.project)
        : sessions;

      let totalObservations = 0;
      const conceptGroups = new Map<string, { count: number; top: Source[] }>();
      for await (const { sessionId, observations } of scanSessionObservations(kv, filtered)) {
        for (const obs of observations) {
          if (!obs.title || !(obs.importance >= 5)) continue;
          totalObservations++;
          if (!Array.isArray(obs.concepts)) continue;
          const source = { sid: sessionId, ...evidence(obs) };
          for (const concept of obs.concepts) {
            if (typeof concept !== "string") continue;
            const key = concept.toLowerCase();
            let group = conceptGroups.get(key);
            if (!group) {
              group = { count: 0, top: [] };
              conceptGroups.set(key, group);
            }
            // Rank by all matches, but keep only the evidence the prompt will use.
            group.count++;
            group.top.push(source);
            group.top.sort((a, b) => b.importance - a.importance);
            if (group.top.length > MAX_SOURCES_PER_CONCEPT) group.top.pop();
          }
        }
      }

      if (totalObservations < minObs) {
        return { consolidated: 0, reason: "insufficient_observations" };
      }

      let consolidated = 0;

      const MAX_LLM_CALLS = 10;
      let llmCallCount = 0;

      const sortedGroups = [...conceptGroups.entries()]
        .filter(([, g]) => g.count >= 3)
        .sort((a, b) => b[1].count - a[1].count);

      for (const [concept, { top }] of sortedGroups) {
        if (llmCallCount >= MAX_LLM_CALLS) break;

        const sessionIds = [...new Set(top.map((o) => o.sid))];

        const prompt = top
          .map(
            (o) =>
              `[${o.type}] ${o.title}\n${o.narrative}\nFiles: ${o.files.join(", ")}\nImportance: ${o.importance}`,
          )
          .join("\n\n");

        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          llmCallCount++;
          const response = await Promise.race([
            withLlmDeadline(Date.now() + 30_000, () => provider.compress(
              CONSOLIDATION_SYSTEM,
              `Concept: "${concept}"\n\nObservations:\n${prompt}`,
            )),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error("compress timeout")), 30_000);
            }),
          ]);
          clearTimeout(timer);
          const parsed = parseMemoryXml(response, sessionIds);
          if (!parsed) continue;

          const now = new Date().toISOString();
          const obsIds = [...new Set(top.map((o) => o.id))];
          const sourceKey = consolidationKey(top);
          const scopedProject =
            typeof data.project === "string" && data.project.trim().length > 0
              ? data.project.trim()
              : undefined;

          const publicationLocks = ["mem:remember", ...sessionIds.map((sid) => `obs:${sid}`)];
          let adoptedId: string | undefined;
          let publishedMemory: Memory | undefined;
          const published = await withKeyedLocks(publicationLocks, async () => {
            for (const sid of sessionIds) {
              const current = await kv.get<Session>(KV.sessions, sid);
              const original = filtered.find((session) => session.id === sid)!;
              if (!current || current.project !== original.project || current.agentId !== original.agentId) return false;
            }
            for (const { sid, ...original } of top) {
              const current = await kv.get<CompressedObservation>(KV.observations(sid), original.id);
              if (!current || stableStringify(evidence(current)) !== stableStringify(original)) return false;
            }
            const memories = await collectAll<Memory>(kv, KV.memories);
            const candidates = memories.filter((memory) =>
              memory.isLatest !== false &&
              memory.agentId === undefined &&
              (!scopedProject || memory.project === scopedProject),
            );
            const children = new Map<string, Memory[]>();
            for (const memory of candidates) {
              if (!memory.parentId) continue;
              const siblings = children.get(memory.parentId) ?? [];
              siblings.push(memory);
              children.set(memory.parentId, siblings);
            }
            for (const parent of candidates) {
              const successors = children.get(parent.id);
              if (successors?.length !== 1) continue;
              const child = successors[0];
              if (child.title.toLowerCase() !== parent.title.toLowerCase() ||
                  child.version !== (parent.version || 1) + 1 ||
                  !child.supersedes?.includes(parent.id)) continue;
              const updatedAt = supersededAt(parent.updatedAt, new Date().toISOString());
              await kv.set(KV.memories, parent.id, { ...parent, isLatest: false, updatedAt });
              parent.isLatest = false;
              parent.updatedAt = updatedAt;
              unindexMemory(parent.id);
              await safeAudit(kv, "evolve", "mem::consolidate", [parent.id], {
                action: "complete_publication", newId: child.id,
              });
            }
            const heads = candidates.filter((memory) => memory.isLatest !== false);
            if (heads.some((memory) => memory.consolidationKeys?.[concept] === sourceKey)) return false;
            const legacy = heads.find((memory) =>
              !memory.consolidationKeys &&
              sameIds(memory.sourceObservationIds, obsIds) &&
              sameIds(memory.sessionIds, sessionIds),
            );
            if (legacy) {
              await kv.set(KV.memories, legacy.id, { ...legacy, consolidationKeys: { [concept]: sourceKey } });
              adoptedId = legacy.id;
              return false;
            }

            const sameTitle = heads.filter((memory) =>
              memory.title.toLowerCase() === parsed.title.toLowerCase(),
            );
            if (sameTitle.length > 1) return false;
            const previous = sameTitle[0];
            const memory: Memory = {
              id: generateId("mem"),
              createdAt: now,
              updatedAt: now,
              ...parsed,
              sourceObservationIds: obsIds,
              consolidationKeys: { ...previous?.consolidationKeys, [concept]: sourceKey },
              version: previous ? (previous.version || 1) + 1 : 1,
              isLatest: true,
              ...(previous && {
                recurrence: (previous.recurrence ?? 1) +
                  (obsIds.some((id) => !(previous.sourceObservationIds ?? []).includes(id)) ? 1 : 0),
                parentId: previous.id,
                supersedes: [previous.id, ...(previous.supersedes || [])],
              }),
              ...(scopedProject !== undefined && { project: scopedProject }),
            };

            try {
              await kv.set(KV.memories, memory.id, memory);
            } catch (error) {
              if (!(await kv.get<Memory>(KV.memories, memory.id))) throw error;
            }
            if (previous) {
              try {
                await kv.set(KV.memories, previous.id, { ...previous, isLatest: false, updatedAt: supersededAt(previous.updatedAt, now) });
              } catch (error) {
                await kv.set(KV.memories, previous.id, previous);
                await kv.delete(KV.memories, memory.id);
                throw error;
              }
              unindexMemory(previous.id);
            }
            publishedMemory = memory;
            await safeAudit(kv, previous ? "evolve" : "remember", "mem::consolidate", [memory.id], {
              action: previous ? "evolve_memory" : "create_memory",
              ...(previous && { oldId: previous.id, newId: memory.id }),
              concept,
            });
            return true;
          });
          if (adoptedId) {
            await safeAudit(kv, "evolve", "mem::consolidate", [adoptedId], { action: "adopt_legacy", concept });
          }
          if (publishedMemory) await indexMemory(kv, publishedMemory);
          if (published) consolidated++;
        } catch (err) {
          logger.warn("Consolidation failed for concept", {
            concept,
            error: err instanceof Error ? err.message : String(err),
          });
        } finally {
          clearTimeout(timer);
        }
      }

      if (consolidated > 0) await flushIndexSave().catch(() => {});
      logger.info("Consolidation complete", {
        consolidated,
        totalObs: totalObservations,
      });
      return { consolidated, totalObservations };
    },
  );
}
