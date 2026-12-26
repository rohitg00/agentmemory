import type { IIIClient } from "iii-sdk";
import type { Memory } from "../types.js";
import { KV } from "../state/schema.js";
import { StateKV, collectAll } from "../state/kv.js";
import { logger } from "../logger.js";
import { escapeXml } from "../prompts/xml.js";
import { getEnvVar } from "../config.js";
import { recordAccessBatch } from "./access-tracker.js";
import { isLoopbackUrl } from "../secret-store.js";

const MAX_CONTEXT_LENGTH = 4000;
const DEFAULT_ENRICH_TIMEOUT_MS = 2000;
const ENRICH_RERANK_BUDGET_MS = 1000;
const ENRICH_RESPONSE_RESERVE_MS = 100;

function normalizeBugPath(file: string): string {
  const normalized = file.replace(/\\/g, "/").replace(/^\/+|^(?:\.\/)+/g, "");
  let end = normalized.length;
  while (end > 0 && normalized[end - 1] === "/") end--;
  return normalized.slice(0, end);
}

function matchesBugPath(stored: string, requested: string): boolean {
  const left = normalizeBugPath(stored);
  const right = normalizeBugPath(requested);
  if (!left || !right) return false;
  const leftSeg = `/${left}/`;
  const rightSeg = `/${right}/`;
  return leftSeg.includes(rightSeg) || rightSeg.includes(leftSeg);
}

function currentBug(row: Memory | null): row is Memory {
  return row?.type === "bug" && Boolean(row.isLatest);
}

async function stateWorkerId(sdk: IIIClient): Promise<string | undefined> {
  try {
    const { workers } = await sdk.trigger<unknown, { workers: { name: string; id: string }[] }>({
      function_id: "engine::workers::list", payload: {}, timeoutMs: 250,
    });
    const states = workers.filter((worker) => worker.name === "state");
    if (states.length !== 1 || workers.filter((worker) => worker.name === "agentmemory").length !== 1) return;
    return states[0].id;
  } catch {
    return undefined;
  }
}

function bugReader(sdk: IIIClient, kv: StateKV) {
  const scan = async () => (await collectAll<Memory>(kv, KV.memories)).filter(currentBug);
  // Shared stores can have writers outside this worker.
  if (kv.backend !== "file" || !process.env.III_COMPOSE_FILE) return scan;
  const engine = getEnvVar("III_ENGINE_URL") || getEnvVar("III_URL");
  if (engine && !isLoopbackUrl(engine)) return scan;
  let candidates: { revision: number; worker: string; keys: string[] } | undefined;
  let pending: { revision: number; result: Promise<Memory[]> } | undefined;

  async function read(revision: number): Promise<Memory[]> {
    const cached = candidates?.revision === revision ? candidates : undefined;
    const worker = cached?.worker ?? await stateWorkerId(sdk);
    if (!worker) return scan();
    const keys = cached?.keys ?? await kv.listKeys(KV.memories);
    const rows = await kv.getMany<Memory>(KV.memories, keys).catch(() => null);
    // Compose can restore a different set of rows while a shared read is in flight.
    const currentWorker = await stateWorkerId(sdk);
    if (currentWorker !== worker || kv.memoryRevision !== revision) {
      if (currentWorker !== worker && candidates === cached) candidates = undefined;
      return scan();
    }
    if (!rows) return [];
    // Retain only keys. A partial read must never exclude a memory from later calls.
    if (!cached && !rows.includes(null)) {
      candidates = { revision, worker, keys: keys.filter((_, i) => currentBug(rows[i])) };
    }
    return rows.filter(currentBug);
  }

  return () => {
    const revision = kv.memoryRevision;
    if (revision === undefined) return scan();
    if (pending?.revision === revision) return pending.result;
    const result = read(revision).finally(() => {
      if (pending?.result === result) pending = undefined;
    });
    pending = { revision, result };
    return result;
  };
}

export function registerEnrichFunction(sdk: IIIClient, kv: StateKV): void {
  const readBugs = bugReader(sdk, kv);
  sdk.registerFunction("mem::enrich",
    async (data: {
      sessionId: string;
      files: string[];
      terms?: string[];
      toolName?: string;
      project?: string;
      enrichTimeoutMs?: number;
    }) => {
      const project =
        typeof data.project === "string" && data.project.trim().length > 0
          ? data.project.trim()
          : undefined;

      const parts: string[] = [];
      const requestedBudget = data.enrichTimeoutMs;
      const totalBudget = typeof requestedBudget === "number" && Number.isSafeInteger(requestedBudget) && requestedBudget > 0
        ? Math.min(requestedBudget, 2_147_483_647)
        : DEFAULT_ENRICH_TIMEOUT_MS;
      const started = Date.now();
      const responseReserve = Math.min(ENRICH_RESPONSE_RESERVE_MS, Math.floor(totalBudget / 4));
      const contextBudget = Math.max(1, totalBudget - responseReserve);
      const contextDeadline = started + contextBudget;
      const searchDeadline = started + Math.min(ENRICH_RERANK_BUDGET_MS, contextBudget);

      let fileContext = { context: "" };
      let fileContextCompletedBeforeDeadline = false;
      const fileContextPromise = sdk
        .trigger<{ sessionId: string; files: string[]; project?: string }, { context: string }>({
          function_id: "mem::file-context",
          payload: {
            sessionId: data.sessionId,
            files: data.files,
            ...(project !== undefined && { project }),
          },
        })
        .then((value) => {
          fileContext = value;
          fileContextCompletedBeforeDeadline = Date.now() < contextDeadline;
          return value;
        })
        .catch(() => {
          fileContextCompletedBeforeDeadline = Date.now() < contextDeadline;
          return fileContext;
        });

      const searchQueries: string[] = [
        ...data.files.map((f) => f.split("/").pop() || f),
        ...(data.terms || []),
      ].filter((q) => q.length > 0);

      let searchResult: { results: Array<{ observation: { id: string; narrative: string } }> } = { results: [] };
      let searchCompletedBeforeDeadline = searchQueries.length === 0;
      const searchPromise =
        searchQueries.length > 0
          ? sdk
              .trigger<
                { query: string; limit: number; project?: string; rerankDeadline: number; rerankDeadlineIsHard: boolean; suppressAccessTracking: boolean },
                { results: Array<{ observation: { id: string; narrative: string } }> }
              >({
                function_id: "mem::search",
                payload: {
                  query: searchQueries.join(" "),
                  limit: 5,
                  ...(project !== undefined && { project }),
                  rerankDeadline: searchDeadline,
                  rerankDeadlineIsHard: true,
                  suppressAccessTracking: true,
                },
              })
              .then((value) => {
                searchResult = value;
                searchCompletedBeforeDeadline = Date.now() < contextDeadline;
                return value;
              })
              .catch(() => {
                searchCompletedBeforeDeadline = Date.now() < contextDeadline;
                return searchResult;
              })
          : Promise.resolve(searchResult);

      let bugMemories: Memory[] = [];
      let bugMemoriesCompletedBeforeDeadline = data.files.length === 0;
      const bugMemoriesPromise = (data.files.length ? readBugs() : Promise.resolve([]))
        .then((memories) =>
          memories
            .filter(
              (m) =>
                // Guard only when both sides have an explicit project; unscoped memories pass through.
                (!project || !m.project || m.project === project) &&
                m.files.some((f) =>
                  data.files.some((df) => matchesBugPath(f, df)),
                ),
            )
            .sort(
              (a, b) =>
                new Date(b.updatedAt || b.createdAt).getTime() -
                new Date(a.updatedAt || a.createdAt).getTime(),
            ),
        )
        .then((value) => {
          bugMemories = value;
          bugMemoriesCompletedBeforeDeadline = Date.now() < contextDeadline;
          return value;
        })
        .catch(() => {
          bugMemoriesCompletedBeforeDeadline = Date.now() < contextDeadline;
          return bugMemories;
        });

      let timer: ReturnType<typeof setTimeout> | undefined;
      const allSourcesCompleted = await Promise.race([
        Promise.all([fileContextPromise, searchPromise, bugMemoriesPromise]).then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), Math.max(1, contextDeadline - Date.now()));
        }),
      ]);
      clearTimeout(timer);
      const returnedSearchResults = searchCompletedBeforeDeadline ? searchResult.results : [];

      if (fileContext.context) {
        parts.push(fileContext.context);
      }

      if (returnedSearchResults.length > 0) {
        const observations = returnedSearchResults
          .map((r) => r.observation?.narrative)
          .filter(Boolean)
          .map((n) => escapeXml(n as string))
          .join("\n");
        if (observations) {
          parts.push(
            `<agentmemory-relevant-context>\n${observations}\n</agentmemory-relevant-context>`,
          );
        }
      }

      if (bugMemories.length > 0) {
        const bugs = bugMemories
          .slice(0, 3)
          .map((m) => `- ${escapeXml(m.title)}: ${escapeXml(m.content)}`)
          .join("\n");
        parts.push(
          `<agentmemory-past-errors>\n${bugs}\n</agentmemory-past-errors>`,
        );
      }

      let context = parts.join("\n\n");
      let truncated = false;
      if (context.length > MAX_CONTEXT_LENGTH) {
        context = context.slice(0, MAX_CONTEXT_LENGTH);
        truncated = true;
      }

      logger.info("Enrichment completed", {
        sessionId: data.sessionId,
        project,
        fileCount: data.files.length,
        contextLength: context.length,
        truncated,
      });

      const deliveredSearchIds = returnedSearchResults.length > 0
        ? returnedSearchResults
            .filter((result) => context.includes(escapeXml(result.observation.narrative)))
            .map((result) => result.observation.id)
        : [];
      if (deliveredSearchIds.length > 0) void recordAccessBatch(kv, deliveredSearchIds);

      const complete = allSourcesCompleted && fileContextCompletedBeforeDeadline &&
        searchCompletedBeforeDeadline && bugMemoriesCompletedBeforeDeadline;
      return { context, truncated, complete };
    },
  );
}
