import { createHash, randomUUID } from "node:crypto";
import type { GraphEdge, GraphNode, GraphSnapshot, GraphRetrievalIndexControl, GraphRetrievalIndexRecord } from "../types.js";
import type { StateKV } from "./kv.js";
import { generationMatches, getGraphGeneration, pinGraphState, pinGraphStateGeneration } from "./graph-generation.js";
import { payloadByteLength as bytes } from "./frame-guard.js";
import { ensureGraphConsistency, noteGraphSnapshotWrite, withoutGraphRecovery } from "./graph-consistency.js";
import { isKeyedLockHeld, waitForKeyedLocks, withKeyedLock } from "./keyed-mutex.js";
import { earlierEnd, expandSources, journalLimit } from "./graph-provenance.js";
import { KV } from "./schema.js";

export const GRAPH_INDEX_MAX_ID_BYTES = 1024;
export const GRAPH_INDEX_MAX_RECORD_BYTES = 32 * 1024;
export const GRAPH_INDEX_MAX_CONTROL_BYTES = 8 * 1024;
const LIVE_WRITE_WAIT_MS = 300;
const MAX_PROJECTION_BYTES = 16 * 1024;
const MAX_POSTINGS = 192;
const CONTROL_KEY = "current";
export type GraphIndexRecordKind = "node" | "edge" | "history";
export type GraphPostingKind = "name" | "character" | "observation" | "edgeObservation" | "edgeKey" | "adjacency" | "history" | "nodes" | "edges" | "historyEdges";
export type GraphNodeProjection = GraphNode & { indexIncomplete?: boolean };
export type GraphEdgeProjection = GraphEdge & { indexIncomplete?: boolean };
type IndexSchema = GraphRetrievalIndexControl["schema"];
type IndexFormat = Pick<GraphRetrievalIndexControl, "buildId" | "schema">;
export type GraphIndexBuild = IndexFormat;
type PostingRoot = { head: string | null; count: number; ids?: string[]; removing?: string };
type PostingEntry = { id: string; previous: string | null; next: string | null };
type IndexWrite = { key: string; value: unknown };
type IndexJournal = { schema: 1; buildId: string; revision: number; writes: IndexWrite[]; next: GraphRetrievalIndexControl };

export class GraphIndexError extends Error {}
const INLINE_POSTING_IDS = 32;
const INLINE_POSTING_BYTES = 4096;
const HEX_DIGEST = /^[a-f0-9]{64}$/;
const SHORT_DIGEST = /^[A-Za-z0-9_-]{22}$/;
const SHORT_DIGEST_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const compact = (schema: IndexSchema) => schema >= 4;
const derivedPostings = (schema: IndexSchema) => schema === 5;
const digestPattern = (schema: IndexSchema) => compact(schema) ? SHORT_DIGEST : HEX_DIGEST;
function hash(value: string, schema: IndexSchema): string {
  const digest = createHash("sha256").update(JSON.stringify(value));
  return compact(schema) ? digest.digest("base64url").slice(0, 22) : digest.digest("hex");
}
const validId = (value: unknown): value is string => typeof value === "string" && value.length > 0 && Buffer.byteLength(value, "utf8") <= GRAPH_INDEX_MAX_ID_BYTES;
const finiteCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const boundedOption = (value: number | undefined, fallback: number, max: number) => Number.isFinite(value) ? Math.min(max, Math.max(1, Math.floor(value!))) : fallback;
const graphLock = <T>(fn: () => Promise<T>) => isKeyedLockHeld("graph:persist") ? fn() : withKeyedLock("graph:persist", fn);
const retrievalLockKey = async (state: StateKV) => `graph:retrieval:${await getGraphGeneration(state) ?? "legacy"}`;
async function lock<T>(state: StateKV, fn: () => Promise<T>): Promise<T> {
  const key = await retrievalLockKey(state);
  return isKeyedLockHeld(key) ? fn() : withKeyedLock(key, fn);
}
// Direct canonical writes take the generation lock without graph:persist.
// Serialize those too, so publishing the ranking cannot clear a newer invalidation.
export function withGraphSnapshotRebuild<T>(kv: StateKV, rebuild: () => Promise<T>): Promise<T> {
  return graphLock(() => lock(kv, rebuild));
}
const WAIT_FOR_BATCH = Symbol("graph index batch");
const NODE_TYPES = new Set(["file", "function", "concept", "error", "decision", "pattern", "library", "person", "project", "preference", "location", "organization", "event"]);
const EDGE_TYPES = new Set(["uses", "imports", "modifies", "causes", "fixes", "depends_on", "related_to", "works_at", "prefers", "blocked_by", "caused_by", "optimizes_for", "rejected", "avoids", "located_in", "succeeded_by"]);
export const normalizeGraphIndexText = (value: string): string => value.normalize("NFKC").toLowerCase();
export const graphEdgeLookupKey = (edge: Pick<GraphEdge, "sourceNodeId" | "targetNodeId" | "type">): string => JSON.stringify([edge.sourceNodeId, edge.targetNodeId, edge.type]);
const token = (schema: IndexSchema, kind: GraphPostingKind, value: string) => hash(`${kind}\0${kind === "name" || kind === "character" ? normalizeGraphIndexText(value) : value}`, schema);
const KIND_TAGS = { node: "n", edge: "e", history: "h" } as const;
const keyPrefix = (format: IndexFormat) => derivedPostings(format.schema) ? hash(format.buildId, format.schema).slice(0, 10) : format.buildId;
const recordKey = (format: IndexFormat, kind: GraphIndexRecordKind, id: string) => derivedPostings(format.schema)
  ? `${keyPrefix(format)}:r${KIND_TAGS[kind]}:${hash(id, format.schema)}` : `${format.buildId}:record:${kind}:${hash(id, format.schema)}`;
const rootKey = (format: IndexFormat, posting: string) => derivedPostings(format.schema) ? `${keyPrefix(format)}:o:${posting}` : `${format.buildId}:root:${posting}`;
const entryKey = (format: IndexFormat, posting: string, member: string) => derivedPostings(format.schema)
  ? `${keyPrefix(format)}:e:${posting}:${member}` : `${format.buildId}:entry:${posting}:${member}`;
function inlineIds(format: IndexFormat, root: PostingRoot): string[] {
  if (root.ids === undefined) return [];
  if (!compact(format.schema) || !Array.isArray(root.ids) || root.ids.length > INLINE_POSTING_IDS || !root.ids.every(validId)) throw new GraphIndexError("Invalid graph posting root");
  return root.ids;
}
const countKey = (kind: GraphIndexRecordKind) => kind === "node" ? "nodes" : kind === "edge" ? "edges" : "historyEdges";
export const GRAPH_INDEX_DATA_SHARDS = 64;
// The file-backed state worker cannot save one scope past 1 GiB, so schema 3 spreads index data over fixed shards.
function dataScope(control: Pick<GraphRetrievalIndexControl, "schema">, key: string): string {
  if (control.schema === 2) return KV.graphRetrievalData;
  if (compact(control.schema)) {
    const index = SHORT_DIGEST_ALPHABET.indexOf(key.slice(-1));
    if (index < 0) throw new GraphIndexError("Invalid graph retrieval data key");
    return KV.graphRetrievalDataShard(index % GRAPH_INDEX_DATA_SHARDS);
  }
  const suffix = /[a-f0-9]{2}$/.exec(key);
  if (!suffix) throw new GraphIndexError("Invalid graph retrieval data key");
  return KV.graphRetrievalDataShard(parseInt(suffix[0], 16) % GRAPH_INDEX_DATA_SHARDS);
}

function validateControl(value: GraphRetrievalIndexControl): void {
  if (bytes(value) > GRAPH_INDEX_MAX_CONTROL_BYTES || ![2, 3, 4, 5].includes(value.schema) || typeof value.buildId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(value.buildId) ||
      !["building", "ready", "paused"].includes(value.status) ||
      ![value.revision, value.nodes, value.edges, value.historyEdges, value.incompleteRecords, value.otherTypes].every(finiteCount) ||
      !value.nodesByType || !value.edgesByType ||
      Object.entries(value.nodesByType).some(([type, count]) => (!NODE_TYPES.has(type) && type !== "other") || !finiteCount(count)) ||
      Object.entries(value.edgesByType).some(([type, count]) => (!EDGE_TYPES.has(type) && type !== "other") || !finiteCount(count)) ||
      (value.snapshotStale !== undefined && typeof value.snapshotStale !== "boolean") ||
      (value.batchPending !== undefined && typeof value.batchPending !== "boolean") ||
      (value.pending && (!["node", "edge", "history"].includes(value.pending.kind) || !validId(value.pending.id)))) {
    throw new GraphIndexError("Invalid graph retrieval index control; run explicit graph-index migration");
  }
}

export async function getGraphIndexStatus(state: StateKV): Promise<GraphRetrievalIndexControl | null> {
  const value = await state.get<GraphRetrievalIndexControl>(KV.graphRetrievalControl, CONTROL_KEY);
  if (value !== null && value !== undefined) validateControl(value);
  return value ?? null;
}

// A ready index also journals live writes. Wait for the whole extraction (or
// a direct record write), then trust only the persisted control, even on failure.
export async function getGraphIndexReadStatus(state: StateKV, signal?: AbortSignal) {
  const control = await getGraphIndexStatus(state);
  if (control?.status !== "ready" || (!control.pending && !control.batchPending)) {
    return { control, retryBytes: 0, busy: false };
  }
  const settled = await waitForKeyedLocks(["graph:persist", await retrievalLockKey(state)], LIVE_WRITE_WAIT_MS, signal);
  if (!settled || signal?.aborted) return { control, retryBytes: 0, busy: true };
  const current = await getGraphIndexStatus(state);
  return { control: current, retryBytes: bytes(control), busy: false };
}

export async function initializeGraphIndex(state: StateKV, options: { status: "building" | "ready"; buildId?: string }): Promise<GraphRetrievalIndexControl> {
  const kv = await pinGraphState(state);
  return lock(kv, async () => {
    const value: GraphRetrievalIndexControl = { schema: 5, buildId: options.buildId ?? randomUUID(), status: options.status,
      revision: 0, nodes: 0, edges: 0, historyEdges: 0, incompleteRecords: 0, nodesByType: {}, edgesByType: {}, otherTypes: 0, updatedAt: new Date().toISOString() };
    validateControl(value);
    const previous = await kv.get<GraphRetrievalIndexControl>(KV.graphRetrievalControl, CONTROL_KEY);
    if (previous?.buildId === value.buildId) throw new GraphIndexError("A graph index rebuild requires a new build ID");
    await kv.set(KV.graphRetrievalControl, CONTROL_KEY, value);
    return value;
  });
}

type Projection = { row: GraphRetrievalIndexRecord["row"]; postings: string[]; incomplete: boolean };
function project(schema: IndexSchema, kind: GraphIndexRecordKind, id: string, input: unknown, reasons?: Set<string>): Projection | null {
  if (input === null || input === undefined) return null;
  const source = input as Record<string, unknown>;
  if (!source || typeof source !== "object" || Array.isArray(source) || !validId(id) || source.id !== id) {
    reasons?.add("invalid-record");
    return { row: null, postings: [], incomplete: true };
  }
  if (source.stale === true) return { row: null, postings: [], incomplete: false };
  let incomplete = false;
  const mark = (reason: string) => { incomplete = true; reasons?.add(reason); };
  const text = (value: unknown, max = 512, field = "metadata"): string => {
    if (typeof value !== "string") { mark(field); return ""; }
    const result = Array.from(value.slice(0, max * 2)).slice(0, max).join("");
    if (result !== value) mark(field);
    return result;
  };
  const ids: string[] = [];
  if (!Array.isArray(source.sourceObservationIds)) mark("source-id");
  else for (const value of source.sourceObservationIds.slice(0, 512)) {
    if (!validId(value)) { mark("source-id"); continue; }
    if (ids.includes(value)) continue;
    if (ids.length >= 128) { mark("source-count"); break; }
    ids.push(value);
  }
  if (Array.isArray(source.sourceObservationIds) && source.sourceObservationIds.length > 512) mark("source-count");
  const common = { id, ...(typeof source.project === "string" ? { project: source.project } : {}), type: text(source.type, 64), sourceObservationIds: ids, createdAt: text(source.createdAt, 64) };
  let row: GraphNodeProjection | GraphEdgeProjection;
  if (kind === "node") {
    const properties: Record<string, unknown> = {};
    if (!source.properties || typeof source.properties !== "object" || Array.isArray(source.properties)) mark("properties");
    else for (const key in source.properties) {
      if (!Object.hasOwn(source.properties, key)) continue;
      if (Object.keys(properties).length >= 32) { mark("properties"); break; }
      const value = (source.properties as Record<string, unknown>)[key];
      if (key.length > 128) { mark("properties"); continue; }
      if (typeof value === "string") Object.defineProperty(properties, key, { value: text(value, 512, "properties"), enumerable: true, writable: true, configurable: true });
      else if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) Object.defineProperty(properties, key, { value, enumerable: true, writable: true, configurable: true });
      else mark("properties");
    }
    const aliases = Array.isArray(source.aliases) ? source.aliases.slice(0, 16).filter((v): v is string => typeof v === "string").map((v) => text(v, 512, "aliases")) : [];
    if (Array.isArray(source.aliases) && aliases.length !== source.aliases.length) mark("aliases");
    row = { ...common, type: common.type as GraphNode["type"], name: text(source.name, 512, "name"), properties, ...(aliases.length ? { aliases } : {}),
      ...(typeof source.updatedAt === "string" ? { updatedAt: text(source.updatedAt, 64) } : {}) };
  } else {
    if (!validId(source.sourceNodeId) || !validId(source.targetNodeId)) {
      reasons?.add("endpoint");
      return { row: null, postings: [], incomplete: true };
    }
    const edge: GraphEdgeProjection = { ...common, type: common.type as GraphEdge["type"], sourceNodeId: source.sourceNodeId,
      targetNodeId: source.targetNodeId, weight: typeof source.weight === "number" && Number.isFinite(source.weight) ? source.weight : 0 };
    if (edge.weight !== source.weight) mark("weight");
    for (const key of ["tcommit", "tvalid", "tvalidEnd", "supersededBy"] as const) if (typeof source[key] === "string") edge[key] = text(source[key], key === "supersededBy" ? 1024 : 64);
    if (typeof source.validityBound === "string" && Number.isFinite(Date.parse(source.validityBound))) {
      edge.tvalidEnd = earlierEnd(edge.tvalidEnd, text(source.validityBound, 64));
    }
    if (typeof source.version === "number" && Number.isFinite(source.version)) edge.version = source.version;
    if (typeof source.isLatest === "boolean") edge.isLatest = source.isLatest;
    if (source.context && typeof source.context === "object" && !Array.isArray(source.context)) {
      const context = source.context as Record<string, unknown>;
      edge.context = {};
      for (const key of ["reasoning", "sentiment"] as const) if (typeof context[key] === "string") edge.context[key] = text(context[key], 512, "context");
      if (typeof context.confidence === "number" && Number.isFinite(context.confidence)) edge.context.confidence = context.confidence;
      if (context.alternatives !== undefined || context.situationalFactors !== undefined) mark("context");
    }
    row = edge;
  }
  while (bytes(row) > MAX_PROJECTION_BYTES - 64) {
    mark("record-bytes");
    if ("properties" in row && Object.keys(row.properties).length) delete row.properties[Object.keys(row.properties).at(-1)!];
    else if ("aliases" in row && row.aliases?.length) row.aliases.pop();
    else if ("context" in row && row.context) delete row.context;
    else if (row.sourceObservationIds.length) row.sourceObservationIds.pop();
    else return { row: null, postings: [], incomplete: true };
  }
  const { postings, truncated } = postingsOf(schema, kind, row);
  if (truncated) mark("postings");
  if (incomplete) row.indexIncomplete = true;
  return { row, postings, incomplete };
}

function postingsOf(schema: IndexSchema, kind: GraphIndexRecordKind, row: GraphRetrievalIndexRecord["row"]): { postings: string[]; truncated: boolean } {
  if (!row) return { postings: [], truncated: false };
  let truncated = false;
  const postings = new Set<string>([token(schema, countKey(kind), "")]);
  if (kind === "node") {
    const node = row as GraphNodeProjection;
    for (const value of [node.name, ...(node.aliases ?? [])]) postings.add(token(schema, "name", value));
    const searchable = [node.name, ...(node.aliases ?? []), ...Object.values(node.properties).filter((v): v is string => typeof v === "string")];
    const characters = new Set(searchable.flatMap((value) => Array.from(normalizeGraphIndexText(value))));
    for (const character of characters) {
      if (postings.size >= MAX_POSTINGS - row.sourceObservationIds.length) { truncated = true; break; }
      postings.add(token(schema, "character", character));
    }
    for (const observationId of row.sourceObservationIds) postings.add(token(schema, "observation", observationId));
  } else {
    const edge = row as GraphEdgeProjection;
    for (const nodeId of [edge.sourceNodeId, edge.targetNodeId]) postings.add(token(schema, kind === "history" ? "history" : "adjacency", nodeId));
    if (kind === "edge") {
      if (edge.isLatest !== false) postings.add(token(schema, "edgeKey", graphEdgeLookupKey(edge)));
      for (const observationId of row.sourceObservationIds) postings.add(token(schema, "edgeObservation", observationId));
    }
  }
  return { postings: [...postings], truncated };
}

function validateRecord(value: GraphRetrievalIndexRecord, schema: IndexSchema): void {
  const digest = digestPattern(schema);
  const postingsValid = derivedPostings(schema) ? value.postings === undefined
    : Array.isArray(value.postings) && value.postings.length <= MAX_POSTINGS && value.postings.every((p) => digest.test(p));
  if (bytes(value) > GRAPH_INDEX_MAX_RECORD_BYTES || !postingsValid || typeof value.incomplete !== "boolean") throw new GraphIndexError("Invalid graph retrieval record");
}

function storedPostings(format: IndexFormat, kind: GraphIndexRecordKind, record: GraphRetrievalIndexRecord): string[] {
  return derivedPostings(format.schema) ? postingsOf(format.schema, kind, record.row).postings : record.postings!;
}

function storedRecord(format: IndexFormat, projection: Projection | null): GraphRetrievalIndexRecord | null {
  if (!projection) return null;
  const { row, postings, incomplete } = projection;
  return derivedPostings(format.schema) ? { row, incomplete } : { row, postings, incomplete };
}

async function planRecord(kv: StateKV, control: GraphRetrievalIndexControl, kind: GraphIndexRecordKind, id: string, input: unknown): Promise<IndexJournal> {
  const writes = new Map<string, unknown>();
  const read = async <T>(key: string): Promise<T | null> => writes.has(key) ? writes.get(key) as T | null : kv.get<T>(dataScope(control, key), key);
  const put = (key: string, value: unknown) => { if (bytes(value) > GRAPH_INDEX_MAX_RECORD_BYTES) throw new GraphIndexError("Graph retrieval index write exceeds record budget"); writes.set(key, value); };
  const key = recordKey(control, kind, id);
  const before = await read<GraphRetrievalIndexRecord>(key);
  if (before) validateRecord(before, control.schema);
  // One lookahead ID signals overflow without extending the 512-ID scan.
  const row = input as GraphNode | GraphEdge | null;
  const projection = row?.sourceRef ? await expandSources(kv, row, 513, true) : input;
  const after = project(control.schema, kind, id, projection);
  const stored = storedRecord(control, after);
  if (stored) validateRecord(stored, control.schema);
  const memberId = hash(id, control.schema), digest = digestPattern(control.schema);
  const editPosting = async (posting: string, add: boolean) => {
    const rootId = rootKey(control, posting), itemId = entryKey(control, posting, memberId);
    const root = await read<PostingRoot>(rootId) ?? { head: null, count: 0 };
    if (!finiteCount(root.count) || (root.head !== null && !digest.test(root.head))) throw new GraphIndexError("Invalid graph posting root");
    const inline = inlineIds(control, root);
    const save = (head: string | null, count: number, ids: string[]) =>
      put(rootId, compact(control.schema) && count === 0 ? null : { head, count, ...(ids.length ? { ids } : {}) });
    if (inline.includes(id)) {
      if (!add) save(root.head, Math.max(0, root.count - 1), inline.filter((value) => value !== id));
      return;
    }
    const saved = root.head === null && compact(control.schema) ? null : await read<PostingEntry>(itemId);
    if (add) {
      if (saved) return;
      if (compact(control.schema) && root.head === null && inline.length < INLINE_POSTING_IDS && bytes([...inline, id]) <= INLINE_POSTING_BYTES) {
        save(root.head, root.count + 1, [...inline, id]);
        return;
      }
      if (root.head) {
        const headId = entryKey(control, posting, root.head), head = await read<PostingEntry>(headId);
        if (!head) throw new GraphIndexError("Missing graph posting head");
        put(headId, { ...head, previous: memberId });
      }
      put(itemId, { id, previous: null, next: root.head });
      save(memberId, root.count + 1, inline);
    } else {
      if (!saved) return;
      let head = root.head;
      if (saved.previous) {
        const previousId = entryKey(control, posting, saved.previous), previous = await read<PostingEntry>(previousId);
        if (!previous) throw new GraphIndexError("Missing previous graph posting entry");
        put(previousId, { ...previous, next: saved.next });
      } else {
        if (head !== memberId) throw new GraphIndexError("Invalid graph posting head link");
        head = saved.next;
      }
      if (saved.next) {
        const nextId = entryKey(control, posting, saved.next), next = await read<PostingEntry>(nextId);
        if (!next) throw new GraphIndexError("Missing next graph posting entry");
        put(nextId, { ...next, previous: saved.previous });
      }
      put(itemId, null);
      save(head, Math.max(0, root.count - 1), inline);
    }
  };
  const oldPostings = new Set(before ? storedPostings(control, kind, before) : []), newPostings = new Set(after?.postings ?? []);
  for (const posting of oldPostings) if (!newPostings.has(posting)) await editPosting(posting, false);
  for (const posting of newPostings) if (!oldPostings.has(posting)) await editPosting(posting, true);
  put(key, stored);
  const { pending: _, ...clean } = control;
  const next = { ...clean, revision: control.revision + 1, updatedAt: new Date().toISOString() };
  const counted = (row: GraphNode | GraphEdge | null | undefined) => Boolean(row && (kind !== "edge" || (row as GraphEdge).isLatest !== false));
  next[countKey(kind)] += Number(counted(after?.row)) - Number(counted(before?.row));
  next.incompleteRecords += Number(Boolean(after?.incomplete)) - Number(Boolean(before?.incomplete));
  if (kind !== "history") {
    // Counts alone cannot detect a replacement edge or a renamed node.
    if (control.status === "ready" && !control.batchPending) next.snapshotStale = true;
    const field = kind === "node" ? "nodesByType" : "edgesByType";
    const known = kind === "node" ? NODE_TYPES : EDGE_TYPES;
    next[field] = { ...control[field] };
    for (const [row, amount] of [[before?.row, -1], [after?.row, 1]] as const) {
      if (!row || !counted(row)) continue;
      const type = known.has(row.type) ? row.type : "other";
      next[field][type] = (next[field][type] ?? 0) + amount;
      if (!next[field][type]) delete next[field][type];
      if (type === "other") next.otherTypes += amount;
    }
  }
  validateControl(next);
  const journal: IndexJournal = { schema: 1, buildId: control.buildId, revision: control.revision, writes: [...writes].map(([key, value]) => ({ key, value })), next };
  if (bytes(journal) > journalLimit) throw new GraphIndexError("Graph retrieval index journal exceeds payload budget");
  return journal;
}

async function applyJournal(kv: StateKV, control: GraphRetrievalIndexControl, journal: IndexJournal): Promise<void> {
  if (journal.schema !== 1 || journal.buildId !== control.buildId || journal.revision !== control.revision ||
      !Array.isArray(journal.writes) || journal.writes.length > 2048 || bytes(journal) > journalLimit || journal.next.buildId !== control.buildId ||
      journal.next.revision !== control.revision + 1 || journal.next.pending) throw new GraphIndexError("Invalid graph retrieval recovery journal");
  validateControl(journal.next);
  for (const write of journal.writes) {
    if (!write || typeof write.key !== "string" || !write.key.startsWith(`${keyPrefix(control)}:`) || write.key.length > 512 || bytes(write.value) > GRAPH_INDEX_MAX_RECORD_BYTES) {
      throw new GraphIndexError("Invalid graph retrieval recovery write");
    }
  }
  for (const write of journal.writes) {
    if (write.value === null) await kv.delete(dataScope(control, write.key), write.key);
    else await kv.set(dataScope(control, write.key), write.key, write.value);
  }
  await kv.set(KV.graphRetrievalControl, CONTROL_KEY, journal.next);
}

async function reconcilePending(kv: StateKV, control: GraphRetrievalIndexControl, input?: unknown): Promise<void> {
  if (!control.pending) return;
  const journalKey = `journal:${control.buildId}`;
  const saved = await kv.get<IndexJournal>(KV.graphRetrievalControl, journalKey);
  if (saved?.buildId === control.buildId && saved.revision === control.revision) return applyJournal(kv, control, saved);
  const { kind, id } = control.pending;
  const scope = kind === "node" ? KV.graphNodes : kind === "edge" ? KV.graphEdges : KV.graphEdgeHistory;
  const row = input === undefined ? await withoutGraphRecovery(() => kv.get(scope, id)) : input;
  const journal = await planRecord(kv, control, kind, id, row);
  await kv.set(KV.graphRetrievalControl, journalKey, journal);
  await applyJournal(kv, control, journal);
}

export async function recoverGraphIndex(state: StateKV, options: { allowSnapshotRecovery?: boolean } = {}): Promise<void> {
  const kv = await pinGraphState(state);
  await graphLock(() => lock(kv, async () => {
    let control = await getGraphIndexStatus(kv);
    if (control?.batchPending && options.allowSnapshotRecovery) {
      const snapshot = await withoutGraphRecovery(() => kv.get<GraphSnapshot>(KV.graphSnapshot, "current"));
      if (snapshot?.pendingMutation) {
        const generation = await getGraphGeneration(kv);
        const scope = generation === null ? KV.graphSnapshot : `${KV.graphSnapshot}:generation:${generation}`;
        noteGraphSnapshotWrite(kv, scope, "current");
        await ensureGraphConsistency(kv, scope);
      } else if (snapshot && !snapshot.dirty) {
        const { batchPending: _, ...clean } = control;
        await kv.set(KV.graphRetrievalControl, CONTROL_KEY, { ...clean, revision: clean.revision + 1 });
      }
      control = await getGraphIndexStatus(kv);
    }
    if (control?.pending) await reconcilePending(kv, control);
  }));
}

export async function reconcileGraphIndexRecord(state: StateKV, kind: GraphIndexRecordKind, id: string, row: GraphNode | GraphEdge | null, options: { readCanonical?: boolean } = {}): Promise<void> {
  const kv = await pinGraphState(state);
  await lock(kv, async () => {
    let control = await getGraphIndexStatus(kv);
    if (!control) throw new GraphIndexError("Graph retrieval index must be initialized explicitly");
    if (control.status === "paused") throw new GraphIndexError("Graph retrieval index is paused; run explicit migration");
    if (control.pending) { await reconcilePending(kv, control); control = (await getGraphIndexStatus(kv))!; }
    if (!validId(id)) throw new GraphIndexError("Graph record ID exceeds index migration budget");
    control = { ...control, pending: { kind, id } };
    await kv.set(KV.graphRetrievalControl, CONTROL_KEY, control);
    await reconcilePending(kv, control, options.readCanonical ? undefined : row);
  });
}

export async function mutateIndexedGraphRecord(state: StateKV, kind: GraphIndexRecordKind, id: string, transform: (row: GraphNode | GraphEdge | null) => GraphNode | GraphEdge | null | undefined | Promise<GraphNode | GraphEdge | null | undefined>): Promise<boolean> {
  const kv = await pinGraphState(state);
  return graphLock(() => lock(kv, async () => {
    const control = await getGraphIndexStatus(kv);
    if (!control || control.status !== "ready" || control.pending || control.batchPending) throw new GraphIndexError("Graph index is unavailable; retry the graph mutation after recovery");
    const scope = kind === "node" ? KV.graphNodes : kind === "edge" ? KV.graphEdges : KV.graphEdgeHistory;
    const current = await withoutGraphRecovery(() => kv.get<GraphNode | GraphEdge>(scope, id));
    const next = await transform(current);
    if (next === undefined) return false;
    if (next === null) await withoutGraphRecovery(() => kv.delete(scope, id));
    else await withoutGraphRecovery(() => kv.set(scope, id, next));
    return true;
  }));
}

const REMOVAL_BATCH = 32;
async function removeRecord(kv: StateKV, build: IndexFormat, kind: GraphIndexRecordKind, id: string, keptPosting?: string): Promise<void> {
  const key = recordKey(build, kind, id);
  const record = await kv.get<GraphRetrievalIndexRecord>(dataScope(build, key), key);
  if (!record) return;
  let postings: string[] = [];
  try { validateRecord(record, build.schema); postings = storedPostings(build, kind, record); } catch { postings = []; }
  const member = hash(id, build.schema);
  const keys = postings.filter((posting) => posting !== keptPosting).flatMap((posting) => [entryKey(build, posting, member), rootKey(build, posting)]);
  for (let start = 0; start < keys.length; start += REMOVAL_BATCH) {
    await Promise.all(keys.slice(start, start + REMOVAL_BATCH).map((item) => kv.delete(dataScope(build, item), item)));
  }
  await kv.delete(dataScope(build, key), key);
}

export async function removeGraphIndexRecord(state: StateKV, build: GraphIndexBuild, kind: GraphIndexRecordKind, id: string): Promise<void> {
  if (validId(id)) await removeRecord(await pinGraphState(state), build, kind, id);
}

export async function removeNextGraphIndexInventoryRecord(state: StateKV, build: GraphIndexBuild, kind: GraphIndexRecordKind): Promise<boolean> {
  const kv = await pinGraphState(state);
  const inventory = token(build.schema, countKey(kind), ""), rootId = rootKey(build, inventory), scope = dataScope(build, rootId);
  const root = await kv.get<PostingRoot>(scope, rootId);
  if (!root) return false;
  const ids = Array.isArray(root.ids) ? root.ids : [];
  const digest = digestPattern(build.schema);
  const memberOf = (value: unknown) => typeof value === "string" && digest.test(value) ? value : null;
  const head = memberOf(root.head), removing = memberOf(root.removing);
  if (removing) {
    const consumedId = entryKey(build, inventory, removing);
    await kv.delete(dataScope(build, consumedId), consumedId);
  }
  const count = finiteCount(root.count) ? Math.max(0, root.count - 1) : 0;
  const saveRoot = (nextHead: string | null, nextIds: string[], consumed: string | null = null) => nextHead === null && nextIds.length === 0 && consumed === null
    ? kv.delete(scope, rootId)
    : kv.set(scope, rootId, { head: nextHead, count, ...(nextIds.length ? { ids: nextIds } : {}), ...(consumed ? { removing: consumed } : {}) });
  const inlineId = ids.at(-1);
  if (validId(inlineId)) {
    await removeRecord(kv, build, kind, inlineId, inventory);
    await saveRoot(head, ids.slice(0, -1));
    return true;
  }
  const headId = head === null ? null : entryKey(build, inventory, head);
  const entry = headId === null ? null : await kv.get<PostingEntry>(dataScope(build, headId), headId);
  if (!entry || !validId(entry.id)) {
    await kv.delete(scope, rootId);
    return false;
  }
  await removeRecord(kv, build, kind, entry.id, inventory);
  await saveRoot(memberOf(entry.next), [], head);
  await kv.delete(dataScope(build, headId!), headId!);
  return true;
}

export async function removeGraphIndexLeftovers(state: StateKV, build: GraphIndexBuild, options: { unreachableWrites?: boolean } = {}): Promise<number> {
  if (compact(build.schema) && !options.unreachableWrites) return 0;
  const kv = await pinGraphState(state);
  const scopes = build.schema === 2 ? [KV.graphRetrievalData] : Array.from({ length: GRAPH_INDEX_DATA_SHARDS }, (_, index) => KV.graphRetrievalDataShard(index));
  let unlisted = 0;
  for (const scope of scopes) {
    let keys: string[];
    try { keys = await kv.listKeys(scope); } catch { unlisted++; continue; }
    const leftovers = keys.filter((key) => key.startsWith(`${keyPrefix(build)}:`));
    for (let start = 0; start < leftovers.length; start += REMOVAL_BATCH) {
      await Promise.all(leftovers.slice(start, start + REMOVAL_BATCH).map((key) => kv.delete(scope, key)));
    }
  }
  return unlisted;
}

export async function removeGraphIndexJournal(state: StateKV, buildId: string): Promise<void> {
  const kv = await pinGraphState(state);
  if ((await getGraphIndexStatus(kv))?.buildId !== buildId) await kv.delete(KV.graphRetrievalControl, `journal:${buildId}`);
}

export async function finishGraphIndexBuild(state: StateKV, buildId: string): Promise<GraphRetrievalIndexControl> {
  const kv = await pinGraphState(state);
  return lock(kv, async () => {
    const current = await getGraphIndexStatus(kv);
    if (!current || current.buildId !== buildId || current.status === "paused" || current.pending || current.batchPending) throw new GraphIndexError("Graph index build is incomplete or superseded");
    const next = { ...current, status: "ready" as const, revision: current.revision + 1, updatedAt: new Date().toISOString() };
    await kv.set(KV.graphRetrievalControl, CONTROL_KEY, next);
    return next;
  });
}

function canonicalScope(scope: string): { kind: GraphIndexRecordKind; generation: string | null } | null {
  for (const [base, kind] of [[KV.graphNodes, "node"], [KV.graphEdges, "edge"], [KV.graphEdgeHistory, "history"]] as const) {
    if (scope === base) return { kind, generation: null };
    if (scope.startsWith(`${base}:generation:`)) return { kind, generation: scope.slice(base.length + 12) };
  }
  return null;
}

export async function withGraphIndexMutation<T>(state: StateKV, scope: string, id: string, mutate: () => Promise<T>): Promise<T> {
  const location = canonicalScope(scope);
  if (!location) return mutate();
  const kv = pinGraphStateGeneration(state, location.generation);
  const run = () => lock(kv, async () => {
    let control = await getGraphIndexStatus(kv);
    if (!control || control.status === "paused") return mutate();
    if (control.batchPending && !isKeyedLockHeld("graph:persist")) throw WAIT_FOR_BATCH;
    if (control.pending) { await reconcilePending(kv, control); control = (await getGraphIndexStatus(kv))!; }
    if (!validId(id)) {
      await kv.set(KV.graphRetrievalControl, CONTROL_KEY, { ...control, status: "paused", error: "Graph record ID exceeds bounded recovery budget", revision: control.revision + 1 });
      return mutate();
    }
    control = { ...control, pending: { kind: location.kind, id } };
    await kv.set(KV.graphRetrievalControl, CONTROL_KEY, control);
    const result = await mutate();
    await reconcilePending(kv, control);
    return result;
  });
  try { return await run(); } catch (error) {
    if (error !== WAIT_FOR_BATCH) throw error;
    return graphLock(run);
  }
}

function snapshotControlUpdate(control: GraphRetrievalIndexControl | null) {
  if (!control || control.pending || !(control.batchPending || control.snapshotStale)) return null;
  const { batchPending: _, snapshotStale: _stale, ...clean } = control;
  return { ...clean, revision: clean.revision + 1, updatedAt: new Date().toISOString() };
}

export async function withGraphSnapshotIndexBarrier<T>(state: StateKV, scope: string, key: string, value: unknown, mutate: () => Promise<T>): Promise<T> {
  if (key !== "current" || !(scope === KV.graphSnapshot || scope.startsWith(`${KV.graphSnapshot}:generation:`))) return mutate();
  const kv = pinGraphStateGeneration(state, scope === KV.graphSnapshot ? null : scope.slice(KV.graphSnapshot.length + 12));
  return graphLock(() => lock(kv, async () => {
    const control = await getGraphIndexStatus(kv);
    if (!control) return mutate();
    const snapshot = value as GraphSnapshot | null;
    const dirty = !snapshot || typeof snapshot !== "object" || snapshot.version !== 1 || snapshot.dirty !== false || Boolean(snapshot.pendingMutation);
    if (dirty && !control.batchPending) await kv.set(KV.graphRetrievalControl, CONTROL_KEY, { ...control, batchPending: true });
    const result = await mutate();
    if (!dirty) {
      const update = snapshotControlUpdate(await getGraphIndexStatus(kv));
      if (update) await kv.set(KV.graphRetrievalControl, CONTROL_KEY, update);
    }
    return result;
  }));
}

export async function withGraphSnapshotUnknownMutation<T>(state: StateKV, scope: string, key: string, mutate: () => Promise<T>): Promise<T> {
  if (key !== "current" || !(scope === KV.graphSnapshot || scope.startsWith(`${KV.graphSnapshot}:generation:`))) return mutate();
  return graphLock(async () => {
    const result = await withGraphSnapshotIndexBarrier(state, scope, key, { dirty: true }, mutate);
    const snapshot = await withoutGraphRecovery(() => state.get(scope, key));
    return withGraphSnapshotIndexBarrier(state, scope, key, snapshot, async () => result);
  });
}

function finishBytes(control: GraphRetrievalIndexControl | null, generation: string | null) {
  return bytes(control) + bytes(generation);
}

// Both reader checks see the control record *after* the snapshot barrier clears invalidation.
export async function graphSnapshotReaderOverhead(kv: StateKV): Promise<number> {
  const current = await getGraphIndexStatus(kv);
  const published = snapshotControlUpdate(current) ?? current;
  return bytes(published) + finishBytes(published, await getGraphGeneration(kv));
}

export interface GraphIndexReaderOptions { signal?: AbortSignal; maxReads?: number; maxBytes?: number; maxConcurrent?: number }
export class GraphIndexReader {
  readonly status: GraphRetrievalIndexControl;
  exhausted = false;
  private reads = 2;
  private readBytes: number;
  private active = 0;
  private waiting: Array<() => void> = [];
  private cache = new Map<string, Promise<unknown>>();
  private readonly maxReads: number;
  private readonly maxBytes: number;
  private readonly maxConcurrent: number;
  constructor(private state: StateKV, private generation: string | null, status: GraphRetrievalIndexControl, private options: GraphIndexReaderOptions, retryBytes = 0) {
    this.status = status;
    if (retryBytes) this.reads++;
    this.readBytes = bytes(status) + retryBytes;
    this.maxReads = boundedOption(options.maxReads, 512, 4096);
    this.maxBytes = boundedOption(options.maxBytes, 2 * 1024 * 1024, 16 * 1024 * 1024);
    this.maxConcurrent = boundedOption(options.maxConcurrent, 4, 8);
  }
  get remainingReads(): number { return Math.max(0, this.maxReads - this.reads - 2); }
  async read<T>(scope: string, key: string): Promise<T | null> {
    if (scope !== KV.graphRetrievalData) return this.readFresh<T>(scope, key);
    const cached = this.cache.get(key);
    if (cached) return cached as Promise<T | null>;
    const pending = this.readFresh<T>(scope, key);
    if (!this.exhausted) this.cache.set(key, pending);
    return pending;
  }
  async readFresh<T>(scope: string, key: string): Promise<T | null> {
    if (this.options.signal?.aborted || this.exhausted || this.remainingReads === 0 || this.readBytes >= this.maxBytes) { this.exhausted = true; return null; }
    this.reads++;
    if (this.active >= this.maxConcurrent) await new Promise<void>((resolve) => this.waiting.push(resolve));
    else this.active++;
    try {
      if (this.options.signal?.aborted || this.exhausted) { this.exhausted = true; return null; }
      const value = await this.state.get<T>(scope === KV.graphRetrievalData ? dataScope(this.status, key) : scope, key);
      const size = bytes(value);
      this.readBytes += size;
      if (this.readBytes > this.maxBytes || this.options.signal?.aborted) { this.exhausted = true; return null; }
      if (scope === KV.graphRetrievalData && size > GRAPH_INDEX_MAX_RECORD_BYTES) throw new GraphIndexError("Graph retrieval record exceeds payload budget");
      return value;
    } finally {
      const next = this.waiting.shift();
      if (next) next(); else this.active--;
    }
  }
  private async record(kind: GraphIndexRecordKind, id: string): Promise<GraphRetrievalIndexRecord | null> {
    if (!validId(id)) { this.exhausted = true; return null; }
    const value = await this.read<GraphRetrievalIndexRecord>(KV.graphRetrievalData, recordKey(this.status, kind, id));
    if (value) validateRecord(value, this.status.schema);
    return value;
  }
  async incompleteReasons(kind: GraphIndexRecordKind, id: string): Promise<string[]> {
    const record = await this.record(kind, id);
    if (!record || record.row?.id !== id) throw new GraphIndexError("Missing graph inventory record");
    if (!record.incomplete) return [];
    const scope = kind === "node" ? KV.graphNodes : kind === "edge" ? KV.graphEdges : KV.graphEdgeHistory;
    const canonical = await this.read<GraphNode | GraphEdge>(scope, id);
    const reasons = new Set<string>();
    project(this.status.schema, kind, id, canonical, reasons);
    return reasons.size ? [...reasons] : ["canonical-mismatch"];
  }
  async getNode(id: string): Promise<GraphNodeProjection | null> { return (await this.record("node", id))?.row as GraphNodeProjection | null ?? null; }
  async getEdge(id: string): Promise<GraphEdgeProjection | null> { return (await this.record("edge", id))?.row as GraphEdgeProjection | null ?? null; }
  async getHistoryEdge(id: string): Promise<GraphEdgeProjection | null> { return (await this.record("history", id))?.row as GraphEdgeProjection | null ?? null; }
  async posting(kind: GraphPostingKind, key = "", options: { cursor?: string | null; limit?: number; maxLinkedEntries?: number } = {}): Promise<{ ids: string[]; cursor: string | null; total: number }> {
    const schema = this.status.schema, digest = digestPattern(schema);
    const posting = token(schema, kind, key), root = await this.read<PostingRoot>(KV.graphRetrievalData, rootKey(this.status, posting));
    const inventoryCount = key === "" && (kind === "nodes" || kind === "edges" || kind === "historyEdges") ? this.status[kind] : undefined;
    if (!root) {
      if (!this.exhausted && inventoryCount) throw new GraphIndexError("Missing graph inventory root");
      if (!this.exhausted && options.cursor) throw new GraphIndexError("Invalid or expired graph posting cursor");
      return { ids: [], cursor: null, total: 0 };
    }
    if (!finiteCount(root.count) || (root.head !== null && !digest.test(root.head))) throw new GraphIndexError("Invalid graph posting root");
    const inline = [...inlineIds(this.status, root)].reverse();
    if (root.count < inline.length || (root.count === inline.length) !== (root.head === null)) throw new GraphIndexError("Invalid graph posting root");
    if (inventoryCount !== undefined && (kind === "edges" ? root.count < inventoryCount : root.count !== inventoryCount)) {
      throw new GraphIndexError("Graph inventory count does not match index control");
    }
    const prefix = `${this.status.buildId}.${this.status.revision}.${posting}.`;
    const position = options.cursor?.startsWith(prefix) ? options.cursor.slice(prefix.length) : null;
    const inlineOffset = position !== null && /^@\d{1,2}$/.test(position) ? Number(position.slice(1)) : null;
    if (options.cursor && (position === null || (inlineOffset === null ? !digest.test(position) : inlineOffset >= inline.length))) {
      throw new GraphIndexError("Invalid or expired graph posting cursor");
    }
    const limit = boundedOption(options.limit, 64, 128), ids: string[] = [], seen = new Set<string>();
    let current = inlineOffset !== null ? null : position ?? root.head;
    const linkedLimit = boundedOption(options.maxLinkedEntries, limit, limit);
    while (current && ids.length < linkedLimit) {
      if (seen.has(current)) throw new GraphIndexError("Cyclic graph posting entry");
      seen.add(current);
      const value = await this.read<PostingEntry>(KV.graphRetrievalData, entryKey(this.status, posting, current));
      if (!value) { if (this.exhausted) break; throw new GraphIndexError("Missing graph posting entry"); }
      if (!validId(value.id) || hash(value.id, schema) !== current || (value.next !== null && !digest.test(value.next))) throw new GraphIndexError("Invalid graph posting entry");
      ids.push(value.id); current = value.next;
    }
    if (current) return { ids, cursor: `${prefix}${current}`, total: root.count };
    const start = inlineOffset ?? 0;
    const taken = inline.slice(start, start + limit - ids.length);
    ids.push(...taken);
    const next = start + taken.length;
    return { ids, cursor: next < inline.length ? `${prefix}@${next}` : null, total: root.count };
  }
  async finish(options: { allowPartial?: boolean } = {}): Promise<boolean> {
    if (this.options.signal?.aborted || this.reads + 2 > this.maxReads) return false;
    this.reads += 2;
    const current = await getGraphIndexStatus(this.state);
    const generation = await this.state.get<string>(KV.graphControl, "generation");
    if (!generationMatches(this.generation, generation ?? null)) return false;
    this.readBytes += finishBytes(current, generation);
    if (this.readBytes > this.maxBytes) {
      this.exhausted = true;
      if (!options.allowPartial) return false;
    }
    return Boolean(current && current.status === "ready" && !current.pending && !current.batchPending && current.buildId === this.status.buildId && current.revision === this.status.revision);
  }
}

export async function createGraphIndexReader(state: StateKV, options: GraphIndexReaderOptions = {}): Promise<GraphIndexReader | null> {
  if (options.signal?.aborted) return null;
  const kv = await pinGraphState(state), generation = await getGraphGeneration(kv);
  const { control: status, retryBytes } = await getGraphIndexReadStatus(kv, options.signal);
  if (options.signal?.aborted || !status || status.status !== "ready" || status.pending || status.batchPending) return null;
  return new GraphIndexReader(kv, generation, status, options, retryBytes);
}
