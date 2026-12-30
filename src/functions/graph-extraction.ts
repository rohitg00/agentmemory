import { createHash } from "node:crypto";
import { buildGraphExtractionPrompt } from "../prompts/graph-extraction.js";
import type { StateKV } from "../state/kv.js";
import { KV } from "../state/schema.js";
import type { CompressedObservation, GraphCoverage } from "../types.js";

export const GRAPH_BATCH_MAX_OBSERVATIONS = 25;
// About 6k tokens, so a batch and its answer also fit a small local model.
export const GRAPH_BATCH_MAX_BYTES = 24 * 1024;
const FIELD_MAX_BYTES = 4 * 1024;
// An observation the provider keeps rejecting is left with its heuristic links. The
// cause can also be a wrong key or an outage, so it gets another try after a while.
export const GRAPH_MAX_LLM_FAILURES = 3;
export const GRAPH_LLM_RETRY_MS = 60 * 60 * 1000;

type PromptObservation = Parameters<typeof buildGraphExtractionPrompt>[0][number];

function promptBytes(observations: PromptObservation[]): number {
  return Buffer.byteLength(buildGraphExtractionPrompt(observations), "utf8");
}

function clipUtf8(value: string, maxBytes: number): string {
  const encoded = Buffer.from(value, "utf8");
  if (encoded.length <= maxBytes) return value;
  let end = Math.max(0, maxBytes);
  while (end > 0 && (encoded[end]! & 0xc0) === 0x80) end--;
  return encoded.toString("utf8", 0, end);
}

function clipList(values: string[], maxBytes: number): string[] {
  let left = maxBytes;
  return values.filter((value) => {
    const size = Buffer.byteLength(value, "utf8") + 2;
    if (size > left) return false;
    left -= size;
    return true;
  });
}

/** An import checks only the ID of an observation, so its other fields can be anything. */
export function withCleanFields(observation: CompressedObservation): CompressedObservation {
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  const list = (value: unknown) => (Array.isArray(value) ? value.filter((item) => typeof item === "string") : []);
  return {
    ...observation,
    type: text(observation.type) as CompressedObservation["type"],
    title: text(observation.title),
    narrative: text(observation.narrative),
    concepts: list(observation.concepts),
    files: list(observation.files),
  };
}

function promptObservation({ type, title, narrative, concepts, files }: CompressedObservation): PromptObservation {
  const full: PromptObservation = { type, title, narrative, concepts, files };
  if (promptBytes([full]) <= GRAPH_BATCH_MAX_BYTES) return full;
  const bounded = {
    type: clipUtf8(full.type, 64),
    title: clipUtf8(full.title, FIELD_MAX_BYTES),
    narrative: "",
    concepts: clipList(full.concepts, FIELD_MAX_BYTES),
    files: clipList(full.files, FIELD_MAX_BYTES),
  };
  return { ...bounded, narrative: clipUtf8(full.narrative, GRAPH_BATCH_MAX_BYTES - promptBytes([bounded])) };
}

export interface GraphBatch {
  observations: CompressedObservation[];
  // Absent when the model is not asked.
  prompt?: string;
}

/** Batches for the heuristic links alone, so that a long session can stop halfway too. */
export function batchWithoutPrompt(
  observations: CompressedObservation[],
  maxObservations = GRAPH_BATCH_MAX_OBSERVATIONS,
): GraphBatch[] {
  const size = Math.min(maxObservations, GRAPH_BATCH_MAX_OBSERVATIONS);
  const batches: GraphBatch[] = [];
  for (let start = 0; start < observations.length; start += size) {
    batches.push({ observations: observations.slice(start, start + size) });
  }
  return batches;
}

/** Splits observations so that no prompt exceeds the count or byte limit. */
export function batchForGraphPrompt(
  observations: CompressedObservation[],
  maxObservations = GRAPH_BATCH_MAX_OBSERVATIONS,
): Array<GraphBatch & { prompt: string }> {
  const batches: Array<GraphBatch & { prompt: string }> = [];
  let members: CompressedObservation[] = [];
  let items: PromptObservation[] = [];
  let bytes = 0;
  const close = () => {
    if (members.length) batches.push({ observations: members, prompt: buildGraphExtractionPrompt(items) });
    members = [];
    items = [];
    bytes = 0;
  };
  for (const observation of observations) {
    const item = promptObservation(observation);
    // Counts the prompt's fixed text once per item, so the sum never falls short.
    const size = promptBytes([item]);
    if (members.length >= Math.min(maxObservations, GRAPH_BATCH_MAX_OBSERVATIONS) || bytes + size > GRAPH_BATCH_MAX_BYTES) close();
    members.push(observation);
    items.push(item);
    bytes += size;
  }
  close();
  return batches;
}

export function textFingerprint(observation: CompressedObservation): string {
  return createHash("sha256")
    .update(JSON.stringify([
      observation.type, observation.title, observation.narrative,
      observation.concepts ?? [], observation.files ?? [],
    ]))
    .digest("hex")
    .slice(0, 12);
}

export type GraphPassOutcome = "llm" | "heuristic" | "failed" | "unavailable";

/**
 * The session's titled observations, and those that still need graph extraction. The
 * first `fresh` of them were never tried. Retries come last, so a batch that keeps
 * failing cannot hold back new ones.
 */
export async function graphWork(
  kv: StateKV,
  sessionId: string,
  llmEnabled: boolean,
): Promise<{ known: Set<string>; titled: CompressedObservation[]; pending: CompressedObservation[]; fresh: number }> {
  const rows = await kv.list<CompressedObservation>(KV.observations(sessionId));
  const titled = rows
    .filter((row) => row && typeof row.title === "string" && row.title.length > 0)
    .map(withCleanFields);
  const known = new Set(titled.map((row) => row.id));
  if (titled.length === 0) return { known, titled, pending: [], fresh: 0 };
  const covered = (await kv.get<GraphCoverage>(KV.graphCoverage, sessionId))?.observations ?? {};
  const pending = titled.filter((row) => {
    const entry = covered[row.id];
    if (!entry || entry.text !== textFingerprint(row)) return true;
    return llmEnabled && !entry.llm && ((entry.failures ?? 0) < GRAPH_MAX_LLM_FAILURES ||
      Date.now() - Date.parse(entry.failedAt ?? "") >= GRAPH_LLM_RETRY_MS);
  });
  const fresh: CompressedObservation[] = [];
  const tried: CompressedObservation[] = [];
  for (const row of pending) (covered[row.id]?.text === textFingerprint(row) ? tried : fresh).push(row);
  return { known, titled, pending: [...fresh, ...tried], fresh: fresh.length };
}

/** Records a stored batch. The caller holds the session's extraction lock. */
export async function markGraphCoverage(
  kv: StateKV,
  sessionId: string,
  known: Set<string>,
  batch: CompressedObservation[],
  outcome: GraphPassOutcome,
): Promise<void> {
  const saved = await kv.get<GraphCoverage>(KV.graphCoverage, sessionId);
  // Evicted and forgotten observations leave the record with the next write.
  const observations = Object.fromEntries(
    Object.entries(saved?.observations ?? {}).filter(([id]) => known.has(id)),
  );
  for (const row of batch) {
    const text = textFingerprint(row);
    const before = observations[row.id]?.text === text ? observations[row.id] : undefined;
    observations[row.id] = {
      text,
      llm: outcome === "llm",
      ...(outcome === "failed"
        ? { failures: (before?.failures ?? 0) + 1, failedAt: new Date().toISOString() }
        : before?.failures && outcome !== "llm" ? { failures: before.failures, failedAt: before.failedAt } : {}),
    };
  }
  await kv.set<GraphCoverage>(KV.graphCoverage, sessionId, {
    sessionId,
    observations,
    updatedAt: new Date().toISOString(),
  });
}
