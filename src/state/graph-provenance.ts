import { createHash } from "node:crypto";
import { getGraphProvenance } from "../config.js";
import type { GraphNode, GraphEdge, GraphSourceRef, GraphSourcePage, GraphQueryResult } from "../types.js";
import type { StateKV } from "./kv.js";
import { KV } from "./schema.js";
import { getGraphGeneration } from "./graph-generation.js";
import { payloadByteLength } from "./frame-guard.js";

type Row = GraphNode | GraphEdge;
export const pageLimit = 65536;
export const journalLimit = 8388608;
export const allSources = () => getGraphProvenance() === "all";
export const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const kind = (row: Row) => "sourceNodeId" in row ? "edge" : "node";
const address = (row: Row) => digest([row.project ?? "", kind(row), row.id]);
const keyFor = (ref: GraphSourceRef, index: number) => [ref.address, ref.generation, index].join(":");
export const pageBytes = (scope: string, key: string, value: GraphSourcePage) =>
  payloadByteLength({ scope, key, value });

export async function protectedSources(kv: StateKV): Promise<boolean> {
  return allSources() || (await kv.get(KV.graphSources, "mode")) === "all";
}

export async function readSourcePage(kv: StateKV, ref: GraphSourceRef, index: number, hash: string) {
  if (!Number.isSafeInteger(index) || index < 0 || index >= ref.pages) throw Error("Invalid source page");
  const page = await kv.get<GraphSourcePage>(KV.graphSources, keyFor(ref, index));
  if (!page || !Array.isArray(page.ids) || !page.ids.length || page.ids.length > 128 ||
      digest(page) !== hash || (!!page.next !== (index + 1 < ref.pages))) throw Error("Incomplete graph source page");
  return page;
}

// Readers never follow a staging pointer. Each published reference names an
// immutable chain, including a digest of the next page in the current page.
export async function expandSources<T extends Row>(kv: StateKV, row: T, limit = Infinity): Promise<T> {
  const { sourceRef: ref, ...rest } = row;
  if (!ref) return row;
  if (address(row) !== ref.address) throw Error("Graph source owner mismatch");
  const ids: string[] = [];
  let hash = ref.hash;
  for (let i = 0; i < ref.pages && ids.length < limit; i++) {
    const page = await readSourcePage(kv, ref, i, hash);
    ids.push(...page.ids);
    hash = page.next;
  }
  if (limit === Infinity && (ids.length !== ref.total || digest(ids) !== ref.generation)) {
    throw Error("Invalid graph source generation");
  }
  return { ...rest, sourceObservationIds: ids.slice(0, limit) } as T;
}

export async function exportGraphSources<T>(kv: StateKV, rows: T[]) {
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i] as Row;
    if (row?.sourceRef) rows[i] = await expandSources(kv, row) as T;
  }
  return rows;
}

export function planSourcePages(row: Row, ids: string[], scope: string) {
  const ref: GraphSourceRef = { address: address(row), generation: digest(ids), total: ids.length, pages: 0, hash: "" };
  const pages: GraphSourcePage[] = [];
  let page: GraphSourcePage = { ids: [], next: "" };
  const full = "0".repeat(64);
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    if (typeof id !== "string" || !id) throw Error("Invalid source id");
    page.next = i < ids.length - 1 ? full : "";
    page.ids.push(id);
    if (page.ids.length > 128 || pageBytes(scope, keyFor(ref, pages.length), page) > pageLimit) {
      page.ids.pop();
      if (!page.ids.length) throw Error("oversize_id");
      pages.push(page);
      page = { ids: [id], next: page.next };
      if (pageBytes(scope, keyFor(ref, pages.length), page) > pageLimit) throw Error("oversize_id");
    }
  }
  if (page.ids.length) pages.push(page);
  ref.pages = pages.length;
  for (let i = pages.length - 1; i >= 0; i--) {
    pages[i].next = ref.hash;
    ref.hash = digest(pages[i]);
  }
  return { ref, pages };
}

// Called under graph:persist. A failed page write can only be resumed by the
// same input on top of the same canonical owner. Never append on replay.
export async function storeSources<T extends Row>(kv: StateKV, row: T, prior?: Row | null): Promise<T> {
  if (!allSources()) {
    if (prior?.sourceRef || row.sourceRef) throw Error("Protected graph provenance");
    return row;
  }
  if (Buffer.byteLength(row.id) > 1024) throw Error("Oversized graph owner id");
  const incoming = row.sourceRef ? await expandSources(kv, row) : row;
  const ids = [...new Set(incoming.sourceObservationIds ?? [])];
  const generation = await getGraphGeneration(kv);
  const scope = generation ? KV.graphSources + ":generation:" + generation : KV.graphSources;
  const { ref, pages } = planSourcePages(row, ids, scope);
  const key = "staging:" + ref.address;
  const intent = { input: digest({ ...incoming, updatedAt: undefined }), before: digest(prior ?? null) };
  const pending = await kv.get<typeof intent>(KV.graphSources, key);
  if (pending && (pending.input !== intent.input || pending.before !== intent.before)) throw Error("Different graph source write pending");
  await kv.set(KV.graphSources, "mode", "all");
  if (!pending) await kv.set(KV.graphSources, key, intent);
  for (let i = 0; i < pages.length; i++) {
    const name = keyFor(ref, i);
    if (pending && digest(await kv.get(KV.graphSources, name)) === digest(pages[i])) continue;
    await kv.set(KV.graphSources, name, pages[i]);
    if (digest(await kv.get(KV.graphSources, name)) !== digest(pages[i])) throw Error("Unverified graph source page");
  }
  await addOwners(kv, row, ref, ids);
  await kv.delete(KV.graphSources, key);
  return { ...row, sourceObservationIds: [], sourceRef: ref };
}

// Append a bounded list of owners for each observation. New owners are
// invisible until their canonical record points at this generation.
type Owner = { kind: "node" | "edge"; id: string; generation: string };
const posting = (id: string) => "owners:" + digest(id);

async function addOwners(kv: StateKV, row: Row, ref: GraphSourceRef, ids: string[]) {
  const owner: Owner = { kind: kind(row), id: row.id, generation: ref.generation };
  for (const id of ids) {
    const root = posting(id);
    const count = await kv.get<number>(KV.graphSources, root) ?? 0;
    const cursor = root + ":" + digest(owner);
    const saved = await kv.get<number>(KV.graphSources, cursor);
    if (saved != null && saved < count) {
      const page = await kv.get<Owner[]>(KV.graphSources, root + ":" + Math.floor(saved / 128));
      if (page?.[saved % 128] && digest(page[saved % 128]) === digest(owner)) continue;
      throw Error("Missing graph source posting");
    }
    const key = root + ":" + Math.floor(count / 128);
    const page = count % 128 ? await kv.get<Owner[]>(KV.graphSources, key) : [];
    if (!page || page.length < count % 128) throw Error("Incomplete source posting");
    const next = [...page.slice(0, count % 128), owner];
    if (payloadByteLength(next) > journalLimit) throw Error("Oversized graph source posting");
    await kv.set(KV.graphSources, key, next);
    await kv.set(KV.graphSources, cursor, count);
    await kv.set(KV.graphSources, root, count + 1);
    if (digest(await kv.get(KV.graphSources, key)) !== digest(next)) throw Error("Unverified graph source posting");
  }
}

export interface SourceQuery {
  sourceKind?: "observation" | "node" | "edge";
  sourceId?: string;
  sourceCursor?: string;
}

export async function querySourcePage(kv: StateKV, data: SourceQuery, build: string): Promise<GraphQueryResult> {
  const { sourceId: id, sourceKind: type, sourceCursor: cursor } = data;
  if (!id || typeof id !== "string" || !type || !["observation", "node", "edge"].includes(type)) {
    throw Error("Expected a graph source kind and id");
  }
  const empty = { nodes: [], edges: [], depth: 0 };
  const stamp = digest([type, id, build]);
  let index = 0, hash = "";
  if (cursor) {
    const [generation, position, proof, ...extra] = cursor.split(".");
    index = Number(position);
    if (extra.length || generation !== stamp || !Number.isSafeInteger(index) || index < 0 || !/^[a-f0-9]{0,64}$/.test(proof)) {
      throw Error("Stale or invalid graph source cursor");
    }
    hash = proof;
  }
  const token = (page: number, proof: string) => [stamp, page, proof].join(".");
  const retry = { ...empty, partial: true, sourceCursor: cursor || token(0, "") };
  try {
    if (type === "observation") {
      const root = posting(id);
      const total = await kv.get<number>(KV.graphSources, root);
      if (!total) return retry;
      const page = await kv.get<Owner[]>(KV.graphSources, root + ":" + index);
      const expected = Math.min(128, total - index * 128);
      if (!page || expected <= 0 || page.length < expected) return retry;
      const sourceOwners = [];
      for (const owner of page.slice(0, expected)) {
        const row = await kv.get<Row>(owner.kind === "node" ? KV.graphNodes : KV.graphEdges, owner.id);
        if (row?.sourceRef?.generation === owner.generation && !row.stale && !("isLatest" in row && row.isLatest === false)) {
          sourceOwners.push({ kind: owner.kind, id: owner.id });
        }
      }
      return { ...empty, sourceOwners, ...((index + 1) * 128 < total ? { sourceCursor: token(index + 1, "") } : {}) };
    }
    const row = await kv.get<Row>(type === "node" ? KV.graphNodes : KV.graphEdges, id);
    if (!row || row.stale) return retry;
    const ref = row.sourceRef;
    if (!ref) return { ...empty, sourceIds: row.sourceObservationIds };
    if (!ref.pages) return { ...empty, sourceIds: [] };
    const page = await readSourcePage(kv, ref, index, index ? hash : ref.hash);
    return { ...empty, sourceIds: page.ids, ...(page.next ? { sourceCursor: token(index + 1, page.next) } : {}) };
  } catch {
    return retry;
  }
}
