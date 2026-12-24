import { createHash } from "node:crypto";
import { getGraphProvenance } from "../config.js";
import type { GraphNode, GraphEdge, GraphSourceRef, GraphSourcePage } from "../types.js";
import type { StateKV } from "./kv.js";
import { KV } from "./schema.js";
import { payloadByteLength } from "./frame-guard.js";

type Row = GraphNode | GraphEdge;
export const pageLimit = 65536;
export const journalLimit = 8388608;
export const allSources = () => getGraphProvenance() === "all";
export const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const kind = (row: Row) => "sourceNodeId" in row ? "edge" : "node";
const address = (row: Row) => digest([row.project ?? "", kind(row), row.id]);
const keyFor = (ref: GraphSourceRef, index: number) => [ref.address, ref.generation, index].join(":");
export const pageBytes = (key: string, value: GraphSourcePage) =>
  payloadByteLength({ scope: KV.graphSources, key, value });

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

export function planSourcePages(row: Row, ids: string[]) {
  const ref: GraphSourceRef = { address: address(row), generation: digest(ids), total: ids.length, pages: 0, hash: "" };
  const pages: GraphSourcePage[] = [];
  let page: GraphSourcePage = { ids: [], next: "" };
  const full = "0".repeat(64);
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    if (typeof id !== "string" || !id) throw Error("Invalid source id");
    page.next = i < ids.length - 1 ? full : "";
    page.ids.push(id);
    if (page.ids.length > 128 || pageBytes(keyFor(ref, pages.length), page) > pageLimit) {
      page.ids.pop();
      if (!page.ids.length) throw Error("oversize_id");
      pages.push(page);
      page = { ids: [id], next: page.next };
      if (pageBytes(keyFor(ref, pages.length), page) > pageLimit) throw Error("oversize_id");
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
  const incoming = row.sourceRef ? await expandSources(kv, row) : row;
  const ids = [...new Set(incoming.sourceObservationIds ?? [])];
  const { ref, pages } = planSourcePages(row, ids);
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
  await kv.delete(KV.graphSources, key);
  return { ...row, sourceObservationIds: [], sourceRef: ref };
}
