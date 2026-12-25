import { createHash } from "node:crypto";
import { getGraphProvenance } from "../config.js";
import type { GraphNode, GraphEdge, GraphSourceRef, GraphSourcePage, GraphQueryResult } from "../types.js";
import type { StateKV } from "./kv.js";
import { KV } from "./schema.js";
import { getGraphGeneration } from "./graph-generation.js";
import { payloadByteLength } from "./frame-guard.js";

type Row = GraphNode | GraphEdge;
class InvalidSource extends Error {}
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

type SourceReader = Pick<StateKV, "get">;

export async function readSourcePage(kv: SourceReader, ref: GraphSourceRef, index: number, hash: string) {
  if (!Number.isSafeInteger(index) || index < 0 || index >= ref.pages) throw new InvalidSource("Invalid source page");
  const page = await kv.get<GraphSourcePage>(KV.graphSources, keyFor(ref, index));
  if (!page) throw Error("Missing graph source page");
  if (!Array.isArray(page.ids) || !page.ids.length || page.ids.length > 128 ||
      digest(page) !== hash || (!!page.next !== (index + 1 < ref.pages))) throw new InvalidSource("Incomplete graph source page");
  return page;
}

// Readers never follow a staging pointer. Each published reference names an
// immutable chain, including a digest of the next page in the current page.
export async function expandSources<T extends Row>(kv: SourceReader, row: T, limit = Infinity): Promise<T> {
  const { sourceRef: ref, ...rest } = row;
  if (!ref) return row;
  if (address(row) !== ref.address) throw new InvalidSource("Graph source owner mismatch");
  const ids: string[] = [];
  let hash = ref.hash;
  for (let i = 0; i < ref.pages && ids.length < limit; i++) {
    const page = await readSourcePage(kv, ref, i, hash);
    ids.push(...page.ids);
    hash = page.next;
  }
  if (limit === Infinity && (ids.length !== ref.total || digest(ids) !== ref.generation)) {
    throw new InvalidSource("Invalid graph source generation");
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

// Plan the fixed-size reference before checking the enclosing snapshot budget.
// Only an admitted batch may publish immutable pages and reverse postings.
export async function planSources<T extends Row>(
  kv: StateKV, row: T, prior?: Row | null, previousIds?: string[],
) {
  if (!allSources()) {
    if (prior?.sourceRef || row.sourceRef) throw Error("Protected graph provenance");
    return { row };
  }
  if (Buffer.byteLength(row.id) > 1024) throw Error("Oversized graph owner id");
  const incoming = await expandSources(kv, row);
  const ids = [...new Set(incoming.sourceObservationIds ?? [])];
  const generation = await getGraphGeneration(kv);
  const scope = generation ? KV.graphSources + ":generation:" + generation : KV.graphSources;
  const { ref, pages } = planSourcePages(row, ids, scope);
  const key = "staging:" + ref.address;
  const intent = { input: digest({ ...incoming, updatedAt: undefined }), before: digest(prior ?? null) };
  const published = prior?.sourceRef
    ? new Set(previousIds ?? (await expandSources(kv, prior)).sourceObservationIds)
    : new Set<string>();
  const delta = ids.filter(id => !published.has(id));
  const publish = async () => {
    const pending = await kv.get<typeof intent>(KV.graphSources, key);
    if (pending && pending.before !== intent.before) throw Error("Graph source owner changed while pending");
    // The canonical row still pins the old immutable chain. An abandoned
    // attempt can be replaced only against that same predecessor.
    await kv.set(KV.graphSources, "mode", "all");
    if (pending?.input !== intent.input) await kv.set(KV.graphSources, key, intent);
    if (prior?.sourceRef?.generation !== ref.generation || prior.sourceRef.address !== ref.address) {
      for (const [i, page] of pages.entries()) {
        const name = keyFor(ref, i);
        if (pending && digest(await kv.get(KV.graphSources, name)) === digest(page)) continue;
        await kv.set(KV.graphSources, name, page);
        if (digest(await kv.get(KV.graphSources, name)) !== digest(page)) throw Error("Unverified graph source page");
      }
    }
    await addOwners(kv, row, delta);
    await kv.delete(KV.graphSources, key);
  };
  return { row: { ...row, sourceObservationIds: [], sourceRef: ref } as T, publish };
}

export async function storeSources<T extends Row>(kv: StateKV, row: T, prior?: Row | null, previousIds?: string[]): Promise<T> {
  const plan = await planSources(kv, row, prior, previousIds);
  await plan.publish?.();
  return plan.row;
}

// A posting is a candidate, not evidence. Store its first page inline so
// the usual single-owner case takes one read and one write.
type Owner = { kind: "node" | "edge"; id: string };
type Posting = { count: number; first: Owner[] };
const posting = (id: string) => "owners:" + digest(id);
const sameOwner = (a: Owner, b: Owner) => a.kind === b.kind && a.id === b.id;

async function addOwners(kv: StateKV, row: Row, delta: string[]) {
  const owner: Owner = { kind: kind(row), id: row.id };
  for (const id of delta) {
    const root = posting(id);
    const { count, first } = await kv.get<Posting>(KV.graphSources, root) ?? { count: 0, first: [] };
    if (!Number.isSafeInteger(count) || !Array.isArray(first) || first.length !== Math.min(count, 128)) {
      throw Error("Invalid source posting");
    }
    if (first.some(item => sameOwner(item, owner))) continue;
    if (count < 128) {
      await kv.set(KV.graphSources, root, { count: count + 1, first: [...first, owner] });
      continue;
    }
    const slot = root + ":" + digest(owner);
    const saved = await kv.get<number>(KV.graphSources, slot);
    if (saved != null && saved < count) {
      const page = await kv.get<Owner[]>(KV.graphSources, root + ":" + Math.floor(saved / 128));
      const entry = page?.[saved % 128];
      if (!entry) throw Error("Missing graph source posting");
      if (sameOwner(entry, owner)) continue;
      // A different append claimed this uncommitted slot after a crash.
    }
    const key = root + ":" + Math.floor(count / 128);
    const page = count % 128 ? await kv.get<Owner[]>(KV.graphSources, key) : [];
    if (!page || page.length < count % 128) throw Error("Incomplete source posting");
    // Publish count last. An interrupted append leaves an uncommitted tail.
    await kv.set(KV.graphSources, key, [...page.slice(0, count % 128), owner]);
    await kv.set(KV.graphSources, slot, count);
    await kv.set(KV.graphSources, root, { count: count + 1, first });
  }
}

export function graphInputError(input: Record<string, unknown>): string | undefined {
  const { project, sourceKind, sourceId, sourceCursor } = input;
  if (project !== undefined && (typeof project !== "string" || !project || project !== project.trim())) {
    return "project must be a non-empty string without surrounding whitespace";
  }
  if (sourceKind !== undefined || sourceId !== undefined || sourceCursor !== undefined) {
    if (sourceKind !== "node" && sourceKind !== "edge" && sourceKind !== "observation") {
      return "sourceKind must be node, edge or observation";
    }
    if (typeof sourceId !== "string" || !sourceId) return "sourceId is required";
    if (sourceCursor !== undefined && typeof sourceCursor !== "string") return "sourceCursor must be a string";
  }
}

export interface SourceQuery {
  sourceKind?: "observation" | "node" | "edge";
  sourceId?: string;
  sourceCursor?: string;
}

export async function querySourcePage(kv: SourceReader, data: SourceQuery, build: string, nodeLimit = Infinity, ownerLimit = Infinity): Promise<GraphQueryResult> {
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
    if (extra.length || generation !== stamp || !Number.isSafeInteger(index) || index < 0 || !/^([a-f0-9]{64})?$/.test(proof) || position !== String(index) ||
        (!!proof !== (type !== "observation" && index > 0))) {
      throw Error("Stale or invalid graph source cursor");
    }
    hash = proof;
  }
  const token = (page: number, proof: string) => [stamp, page, proof].join(".");
  const retry = { ...empty, partial: true, sourceCursor: cursor || token(0, "") };
  try {
    if (type === "observation") {
      const root = posting(id);
      const entry = await kv.get<Posting>(KV.graphSources, root);
      if (!entry || entry.count === 0) return { ...empty, sourceOwners: [] };
      const { count, first } = entry;
      if (!Number.isSafeInteger(count) || index >= count) throw new InvalidSource("Invalid owner cursor");
      // An owner cursor is an absolute offset, so a short consumer or a
      // transient fault can resume in the middle of a physical posting page.
      const number = Math.floor(index / 128);
      const page = number ? await kv.get<Owner[]>(KV.graphSources, root + ":" + number) : first;
      const expected = Math.min(128, count - number * 128);
      if (!page) return retry;
      if (!Array.isArray(page) || page.length < expected || page.length > 128) {
        throw new InvalidSource("Invalid graph source posting");
      }
      const sourceOwners: Owner[] = [];
      let nodes = 0;
      for (; index < number * 128 + expected && nodes < nodeLimit && sourceOwners.length < ownerLimit; index++) {
        const owner = page[index % 128];
        if (!owner?.id || (owner.kind !== "node" && owner.kind !== "edge")) throw new InvalidSource("Invalid owner");
        try {
          const row = await kv.get<Row>(owner.kind === "node" ? KV.graphNodes : KV.graphEdges, owner.id);
          if (!row || row.stale || ("isLatest" in row && row.isLatest === false)) continue;
          if (row.id !== owner.id || kind(row) !== owner.kind) throw new InvalidSource("Graph source owner mismatch");
          if ((await expandSources(kv, row)).sourceObservationIds.includes(id)) {
            sourceOwners.push(owner);
            if (owner.kind === "node") nodes++;
          }
        } catch (error) {
          if (error instanceof InvalidSource) throw error;
          return { ...empty, sourceOwners, partial: true, sourceCursor: token(index, "") };
        }
      }
      return { ...empty, sourceOwners, ...(index < count ? { sourceCursor: token(index, "") } : {}) };
    }
    const row = await kv.get<Row>(type === "node" ? KV.graphNodes : KV.graphEdges, id);
    if (!row || row.stale || ("isLatest" in row && row.isLatest === false)) return { ...empty, sourceIds: [] };
    const ref = row.sourceRef;
    if (row.id !== id || kind(row) !== type || (ref && address(row) !== ref.address)) {
      throw new InvalidSource("Graph source owner mismatch");
    }
    if (index && (!ref || index >= ref.pages)) throw new InvalidSource("Invalid graph source cursor");
    if (!ref) return { ...empty, sourceIds: row.sourceObservationIds };
    if (!Number.isSafeInteger(ref.pages) || ref.pages < 0 || (!ref.pages && ref.total)) {
      throw new InvalidSource("Invalid graph source page count");
    }
    if (!ref.pages) return { ...empty, sourceIds: [] };
    const page = await readSourcePage(kv, ref, index, index ? hash : ref.hash);
    return { ...empty, sourceIds: page.ids, ...(page.next ? { sourceCursor: token(index + 1, page.next) } : {}) };
  } catch (error) {
    if (error instanceof InvalidSource) throw error;
    return retry;
  }
}
