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

// Multi-page generations share immutable content-addressed leaves and
// directories. Appending changes only the tail and its path to the root.
const FANOUT = 128;
type DirectoryCache = Map<string, string[]>;
async function readLeaf(kv: SourceReader, ref: GraphSourceRef, index: number, cache: DirectoryCache) {
  let hash = ref.hash;
  let stride = 1;
  while (stride * FANOUT < ref.pages) stride *= FANOUT;
  while (stride >= 1) {
    let children = cache.get(hash);
    if (!children) {
      const directory = await kv.get<string[]>(KV.graphSources, ref.address + ":dir:" + hash)
        ?? await kv.get<string[]>(KV.graphSources, "directory:" + hash);
      if (!directory) throw Error("Missing source directory");
      if (!Array.isArray(directory) || directory.length > FANOUT || digest(directory) !== hash) throw new InvalidSource("Invalid source directory");
      children = directory;
      cache.set(hash, children);
    }
    hash = children[Math.floor(index / stride) % FANOUT]!;
    if (!hash) throw new InvalidSource("Missing source leaf hash");
    stride /= FANOUT;
  }
  const leaf = await kv.get<GraphSourcePage>(KV.graphSources, ref.address + ":leaf:" + hash)
    ?? await kv.get<GraphSourcePage>(KV.graphSources, "leaf:" + hash);
  if (!leaf) throw Error("Missing graph source page");
  if (!Array.isArray(leaf.ids) || !leaf.ids.length || leaf.ids.length > 128 || digest(leaf) !== hash) throw new InvalidSource("Invalid source leaf");
  return { ids: leaf.ids, next: index + 1 < ref.pages ? digest([ref.hash, index + 1]) : "" };
}

export async function readSourcePage(kv: SourceReader, ref: GraphSourceRef, index: number, hash: string, cache: DirectoryCache = new Map()) {
  if (!Number.isSafeInteger(ref.pages) || !Number.isSafeInteger(index) || index < 0 || index >= ref.pages) throw new InvalidSource("Invalid source page");
  if (ref.tree) {
    if (hash !== (index ? digest([ref.hash, index]) : ref.hash)) throw new InvalidSource("Invalid graph source cursor");
    return readLeaf(kv, ref, index, cache);
  }
  const page = await kv.get<GraphSourcePage>(KV.graphSources, keyFor(ref, index));
  if (!page) throw Error("Missing graph source page");
  if (!Array.isArray(page.ids) || !page.ids.length || page.ids.length > 128 ||
      digest(page) !== hash || (!!page.next !== (index + 1 < ref.pages))) throw new InvalidSource("Incomplete graph source page");
  return page;
}

// Readers never follow a staging pointer. Each published reference names an
// immutable chain, including a digest of the next page in the current page.
export async function expandSources<T extends Row>(kv: SourceReader, row: T, limit = Infinity, newest = false): Promise<T> {
  const { sourceRef: ref, ...rest } = row;
  if (!ref) return row;
  if (address(row) !== ref.address) throw new InvalidSource("Graph source owner mismatch");
  if (!Number.isSafeInteger(ref.pages) || ref.pages < 0 || !Number.isSafeInteger(ref.total) || ref.total < ref.pages) {
    throw new InvalidSource("Invalid graph source page count");
  }
  const ids: string[] = [];
  let hash = ref.hash;
  const cache: DirectoryCache = new Map();
  if (newest && ref.tree) {
    for (let i = ref.pages - 1; i >= 0 && ids.length < limit; i--) {
      const page = await readLeaf(kv, ref, i, cache);
      ids.push(...[...page.ids].reverse());
    }
  } else {
    for (let i = 0; i < ref.pages && (newest || ids.length < limit); i++) {
      const page = await readSourcePage(kv, ref, i, hash, cache);
      ids.push(...page.ids);
      hash = page.next;
    }
    if (newest) ids.reverse();
  }
  if (limit === Infinity && (ids.length !== ref.total || digest(ids) !== ref.generation)) {
    throw new InvalidSource("Invalid graph source generation");
  }
  return { ...rest, sourceObservationIds: ids.slice(0, limit) } as T;
}

export function earlierEnd(a?: string, b?: string): string | undefined {
  if (!a) return b;
  if (!b) return a;
  const ta = Date.parse(a), tb = Date.parse(b);
  if (Number.isFinite(ta) !== Number.isFinite(tb)) return Number.isFinite(ta) ? a : b;
  if (Number.isFinite(ta) && ta !== tb) return ta < tb ? a : b;
  return a < b ? a : b;
}

// A concurrent append can retire immutable blocks between collection and expansion.
// Retry only a superseded pointer, using the caller's pinned partition and owner scope.
export async function expandCollectedSources<T extends Row>(kv: StateKV, collected: T, scope: string): Promise<T> {
  let row = collected;
  for (let attempt = 0; ; attempt++) {
    try {
      return await expandSources(kv, row);
    } catch (error) {
      if (attempt >= 2 || !(error instanceof Error) ||
          (error.message !== "Missing graph source page" && error.message !== "Missing source directory")) throw error;
      const latest = await kv.get<T>(scope, collected.id);
      if (!latest || address(latest) !== address(collected) || digest(latest.sourceRef ?? null) === digest(row.sourceRef ?? null)) {
        throw error;
      }
      row = "globalGraph" in collected && collected.globalGraph ? { ...latest, globalGraph: true } : latest;
    }
  }
}

export async function exportGraphSources<T>(kv: StateKV, rows: T[]) {
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i] as Row;
    if (row?.sourceRef) rows[i] = await expandCollectedSources(kv, row, "sourceNodeId" in row ? KV.graphEdges : KV.graphNodes) as T;
  }
  return rows;
}

export function planSourcePages(row: Row, ids: string[], scope: string) {
  const ref: GraphSourceRef = { address: address(row), generation: digest(ids), total: ids.length, pages: 0, hash: "" };
  const pages: GraphSourcePage[] = [];
  let page: GraphSourcePage = { ids: [], next: "" };
  // Budget every page for promotion to a tree. Leaves have a longer key
  // than a single page and neither format stores a successor hash.
  const leafKey = ref.address + ":leaf:" + "0".repeat(64);
  for (const id of ids) {
    if (typeof id !== "string" || !id) throw Error("Invalid source id");
    page.ids.push(id);
    if (page.ids.length > 128 || pageBytes(scope, leafKey, page) > pageLimit) {
      page.ids.pop();
      if (!page.ids.length) throw Error("oversize_id");
      pages.push(page);
      page = { ids: [id], next: "" };
      if (pageBytes(scope, leafKey, page) > pageLimit) throw Error("oversize_id");
    }
  }
  if (page.ids.length) pages.push(page);
  ref.pages = pages.length;
  const blocks = new Map<string, GraphSourcePage | string[]>();
  if (pages.length > 1) {
    ref.tree = true;
    let level = pages.map(leaf => {
      const hash = digest(leaf);
      blocks.set(ref.address + ":leaf:" + hash, leaf);
      return hash;
    });
    while (level.length > 1) {
      const parents: string[] = [];
      for (let i = 0; i < level.length; i += FANOUT) {
        const children = level.slice(i, i + FANOUT);
        const hash = digest(children);
        blocks.set(ref.address + ":dir:" + hash, children);
        parents.push(hash);
      }
      level = parents;
    }
    ref.hash = level[0]!;
  } else if (pages[0]) {
    ref.hash = digest(pages[0]);
    blocks.set(keyFor(ref, 0), pages[0]);
  }
  return { ref, pages, blocks };
}

// Walk only replaced paths. Legacy unprefixed directories and leaves may
// belong to other owners, so they are readable but never deleted here.
async function retiredBlocks(kv: StateKV, ref: GraphSourceRef, retained: Set<string>) {
  const keys = new Set<string>();
  if (!ref.tree) {
    for (let i = 0; i < ref.pages; i++) {
      const key = keyFor(ref, i);
      if (!retained.has(key)) keys.add(key);
    }
    return keys;
  }
  let depth = 1;
  while (FANOUT ** depth < ref.pages) depth++;
  async function visit(hash: string, level: number) {
    const key = ref.address + (level ? ":dir:" : ":leaf:") + hash;
    if (retained.has(key) || keys.has(key)) return;
    if (level) {
      const children = await kv.get<string[]>(KV.graphSources, key);
      if (!children) return;
      if (!Array.isArray(children) || children.length > FANOUT || digest(children) !== hash) throw Error("Invalid source directory");
      for (const child of children) await visit(child, level - 1);
    }
    keys.add(key);
  }
  await visit(ref.hash, depth);
  return keys;
}

// A legacy single-page key can fit IDs three bytes larger than a tree leaf.
function isReusableSinglePage(ref: GraphSourceRef | undefined, row: Row, ids: string[]): ref is GraphSourceRef {
  return !!ref && !ref.tree && ref.pages === 1 && ref.address === address(row) && ref.generation === digest(ids);
}

export async function validateFullSources(kv: StateKV, row: Row, replace: boolean, existing?: Row | null) {
  if (Buffer.byteLength(row.id) > 1024) throw Error("Oversized graph owner id");
  const ref = row.sourceRef;
  if (ref !== undefined) {
    const hex = (s: unknown) => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);
    if (replace || !ref || ref.address !== address(row) || !hex(ref.generation) ||
        (ref.pages === 0 ? ref.hash !== "" || ref.total !== 0 : !hex(ref.hash)) ||
        (ref.tree !== undefined && (ref.tree !== true || ref.pages < 2)) || row.sourceObservationIds?.length) {
      throw Error("Invalid graph source reference");
    }
  }
  const expanded = await expandSources(kv, row);
  const ids = [...new Set(expanded.sourceObservationIds ?? [])];
  if (!replace) {
    if (isReusableSinglePage(ref, row, ids)) return;
    if (existing && isReusableSinglePage(existing.sourceRef, row, ids)) {
      await expandSources(kv, existing);
      return;
    }
  }
  let generation = await getGraphGeneration(kv);
  if (replace) {
    // The replacement UUID is allocated later. Its encoded length is fixed,
    // including when the destination upgrades a legacy project partition.
    const prefix = generation?.startsWith("project-") ? generation.slice(0, "project-".length + 64 + 1) : "";
    generation = prefix + "00000000-0000-0000-0000-000000000000";
  }
  const scope = generation ? KV.graphSources + ":generation:" + generation : KV.graphSources;
  planSourcePages(row, ids, scope);
}

// Plan the fixed-size reference before checking the enclosing snapshot budget.
// Only an admitted batch may publish immutable pages and reverse postings.
export async function planSources<T extends Row>(
  kv: StateKV, row: T, prior?: Row | null, previousIds?: string[], history = false,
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
  const previous = prior?.sourceRef;
  const reuse = isReusableSinglePage(previous, row, ids);
  if (reuse && prior && previous !== row.sourceRef) await expandSources(kv, prior);
  const { ref, blocks } = reuse
    ? { ref: previous, blocks: new Map<string, GraphSourcePage | string[]>() }
    : planSourcePages(row, ids, scope);
  const key = (history ? "staging:history:" : "staging:") + ref.address;
  const intent = { input: digest({ ...incoming, updatedAt: undefined }), before: digest(prior ?? null) };
  let delta = reuse ? [] : ids;
  if (!reuse && prior?.sourceRef) {
    const published = new Set(previousIds ?? (await expandSources(kv, prior)).sourceObservationIds);
    delta = ids.filter(id => !published.has(id));
  }
  const publish = async () => {
    const pending = await kv.get<typeof intent>(KV.graphSources, key);
    if (pending && pending.before !== intent.before) throw Error("Graph source owner changed while pending");
    // The canonical row still pins the old immutable chain. An abandoned
    // attempt can be replaced only against that same predecessor.
    await kv.set(KV.graphSources, "mode", "all");
    if (pending?.input !== intent.input) await kv.set(KV.graphSources, key, intent);
    // The logical generation identifies the IDs, not their physical layout.
    // Converting an unchanged legacy chain must still publish the tree.
    const priorRef = prior?.sourceRef;
    if (!priorRef || priorRef.generation !== ref.generation || priorRef.address !== ref.address ||
        priorRef.tree !== ref.tree || priorRef.hash !== ref.hash || priorRef.pages !== ref.pages) {
      for (const [name, page] of blocks) {
        if ((ref.tree || pending) && digest(await kv.get(KV.graphSources, name)) === digest(page)) continue;
        await kv.set(KV.graphSources, name, page);
        if (digest(await kv.get(KV.graphSources, name)) !== digest(page)) throw Error("Unverified graph source page");
      }
    }
    if (!history) await addOwners(kv, row, delta);
    await kv.delete(KV.graphSources, key);
  };
  const reclaim = async () => {
    if (!previous || previous.address !== ref.address || previous.hash === ref.hash && previous.tree === ref.tree) return;
    const retained = new Set(blocks.keys());
    if (kind(row) === "edge") {
      // A superseded edge can share immutable blocks with its historical copy.
      const other = await kv.get<GraphEdge>(history ? KV.graphEdges : KV.graphEdgeHistory, row.id);
      if (other?.sourceRef?.address === previous.address) {
        for (const key of await retiredBlocks(kv, other.sourceRef, new Set())) retained.add(key);
      }
    }
    for (const name of await retiredBlocks(kv, previous, retained)) await kv.delete(KV.graphSources, name);
  };
  return { row: { ...row, sourceObservationIds: [], sourceRef: ref } as T, publish, reclaim };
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

export async function querySourcePage(
  kv: SourceReader & { onVerifiedNode?: () => void }, data: SourceQuery, build: string,
  nodeLimit = Infinity, ownerLimit = Infinity,
): Promise<GraphQueryResult> {
  const { sourceId: id, sourceKind: type, sourceCursor: cursor } = data;
  if (!id || typeof id !== "string" || !type || !["observation", "node", "edge"].includes(type)) {
    throw Error("Expected a graph source kind and id");
  }
  const empty = { nodes: [], edges: [], depth: 0 };
  const stamp = digest([type, id, build]);
  let index = 0, hash = "", sourcePage = 0;
  if (cursor) {
    const [generation, position, proof, resume, ...extra] = cursor.split(".");
    if (resume !== undefined) {
      sourcePage = Number(resume);
      if (type !== "observation" || !Number.isSafeInteger(sourcePage) || sourcePage <= 0 ||
          String(sourcePage) !== resume || !proof) throw Error("Invalid owner cursor");
    }
    index = Number(position);
    if (extra.length || generation !== stamp || !Number.isSafeInteger(index) || index < 0 || !/^([a-f0-9]{64})?$/.test(proof) || position !== String(index) ||
        (!!proof !== (type === "observation" ? sourcePage > 0 : index > 0))) {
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
          if (!row || row.stale || ("isLatest" in row && row.isLatest === false)) { sourcePage = 0; continue; }
          if (row.id !== owner.id || kind(row) !== owner.kind) throw new InvalidSource("Graph source owner mismatch");
          const ref = row.sourceRef;
          let member = !ref && row.sourceObservationIds.includes(id);
          if (ref) {
            if (ref.address !== address(row) || !Number.isSafeInteger(ref.pages) || ref.pages < 0 ||
                (sourcePage && sourcePage >= ref.pages)) throw new InvalidSource("Invalid graph source owner");
            const cache: DirectoryCache = new Map();
            if (!sourcePage) hash = ref.hash;
            for (; sourcePage < ref.pages; sourcePage++) {
              const leaf = await readSourcePage(kv, ref, sourcePage, hash, cache);
              hash = leaf.next;
              if (leaf.ids.includes(id)) { member = true; break; }
            }
          }
          sourcePage = 0;
          if (member) {
            sourceOwners.push(owner);
            if (owner.kind === "node") {
              nodes++;
              if (nodes === 1) kv.onVerifiedNode?.();
            }
          }
        } catch (error) {
          if (error instanceof InvalidSource) throw error;
          const sourceCursor = sourcePage ? token(index, hash) + "." + sourcePage : token(index, "");
          return { ...empty, sourceOwners, partial: true, sourceCursor };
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
