import type { IIIClient } from 'iii-sdk'
import type { GraphObservationAuthorization } from "./graph-retrieval.js";
import type { HybridSearchRequest } from "../state/hybrid-search.js";
import type { IndexPersistenceStatus } from "../state/index-persistence.js";
import type { CaptureSessionForget, CompressedObservation, Memory, SearchResult, Session } from '../types.js'
import { KV } from '../state/schema.js'
import { snapshotPending } from './codex-lifecycle-import.js'
import { lookupObservationSession, withObservationLocation } from "../state/obs-index.js"
import { StateKV, collectAll } from '../state/kv.js'
import { getSearchResultLayer, isSearchLayer, matchesSearchLayer, type SearchLayer, type SearchResultLayer } from "../state/search-layer.js";
import { SearchIndex, type SearchIndexRevision } from '../state/search-index.js'
import { VectorIndex } from '../state/vector-index.js'
import type { EmbeddingProvider } from '../types.js'
import { memoryToObservation, observationEmbedText, supersededAt, supersededButLatest, updateMemoryLinks } from '../state/memory-utils.js'
import { buildRecallResponse, type RecallFormat } from "./recall-response.js";
import { recordAccessBatch } from './access-tracker.js'
import { logger } from "../logger.js";
import { withoutObservationSource } from "./observation-source.js";
import { withKeyedLocks, withReentrantKeyedLock } from "../state/keyed-mutex.js";
import { recordAudit } from "./audit.js";
import {
  getAgentId,
  getVectorBackfillMax,
  isAgentScopeIsolated,
  isVectorBackfillAllEnabled,
} from "../config.js";

let index: SearchIndex | null = null
let vectorIndex: VectorIndex | null = null
let currentEmbeddingProvider: EmbeddingProvider | null = null

// Hybrid ranking hook for mem::search. Wired by index.ts once the
// hybrid searcher exists (it is constructed after this module's
// registration runs). The graph stream can retrieve evidence even when
// embeddings are disabled or the vector index is still empty.
type HybridRanker = (
  query: string,
  limit: number,
  targetLayer?: SearchLayer,
  authorizeGraph?: GraphObservationAuthorization,
  request?: HybridSearchRequest,
) => Promise<Array<{ observation: CompressedObservation; sessionId: string; combinedScore: number; layer?: SearchResultLayer }>>
let hybridRanker: HybridRanker | null = null

export function setHybridRanker(fn: HybridRanker | null): void {
  hybridRanker = fn
}

// Dedupes the lazy cold-start rebuild kicked off from the mem::search
// request path. A full rebuildIndex walks every observation across every
// session, so N concurrent queries against an empty index would each
// launch their own rebuild and saturate the engine invocation pool. The
// first query with an empty index starts one rebuild and shares its
// promise; concurrent queries await the same rebuild instead of spawning
// duplicates. The boot-time rebuild in index.ts is unaffected.
let rebuildPromise: Promise<number> | null = null

let memoryIndexReady = false
export function isMemoryIndexReady(): boolean {
  return memoryIndexReady
}

let bm25RebuildIncomplete = false
export function isBm25RebuildIncomplete(): boolean {
  return bm25RebuildIncomplete
}

let keywordRebuildPending = false
let keywordRebuildsRunning = 0
let keywordRebuildEpoch = 0
export function getKeywordRebuildEpoch(): number {
  return keywordRebuildEpoch
}
export function markKeywordRebuildPending(): void {
  keywordRebuildPending = true
}
export function isKeywordRebuildInProgress(): boolean {
  return keywordRebuildPending || keywordRebuildsRunning > 0
}

let pendingVectorBackfill = 0
export type VectorBackfillState = "idle" | "running" | "paused" | "waiting-for-opt-in"
let vectorBackfillState: VectorBackfillState = "idle"
export function getVectorBackfillState(): VectorBackfillState {
  return vectorBackfillState
}
let vectorBackfillReason: string | null = null
export function getVectorBackfillReason(): string | null {
  return vectorBackfillReason
}
export function setVectorBackfillState(state: VectorBackfillState, reason?: string): void {
  vectorBackfillState = state
  vectorBackfillReason = state === "paused" ? reason ?? null : null
}
export function getPendingVectorBackfillCount(): number {
  return pendingVectorBackfill
}
export function setPendingVectorBackfillCount(n: number): void {
  pendingVectorBackfill = Math.max(0, n)
}

export function getSearchIndex(): SearchIndex {
  if (!index) index = new SearchIndex()
  return index
}

export function setVectorIndex(idx: VectorIndex | null): void {
  vectorIndex = idx
}

export function getVectorIndex(): VectorIndex | null {
  return vectorIndex
}

export function setEmbeddingProvider(provider: EmbeddingProvider | null): void {
  currentEmbeddingProvider = provider
}

export function getEmbeddingProvider(): EmbeddingProvider | null {
  return currentEmbeddingProvider
}

// A previous batch may have stopped between keyword and vector publication.
export function needsMemoryIndexing(id: string): boolean {
  return !getSearchIndex().has(id) || Boolean(vectorIndex && currentEmbeddingProvider && !vectorIndex.has(id))
}

const RANK_FUSION_K = 60

export async function rankMemoryIds(
  query: string,
  limit: number,
): Promise<{ ids: string[]; mode: "hybrid" | "keyword" }> {
  const fetchLimit = Math.max(limit * 4, 50)
  const keyword = getSearchIndex()
    .search(query, fetchLimit, "memory")
  let semantic: Array<{ obsId: string }> = []
  if (vectorIndex && vectorIndex.size > 0 && currentEmbeddingProvider) {
    try {
      const embedding = await currentEmbeddingProvider.embed(query)
      semantic = vectorIndex
        .search(embedding, fetchLimit, "memory", (id) => getSearchIndex().layerOf(id))
    } catch (err) {
      logger.warn("memory vector ranking failed, using keyword ranking", {
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
  const scores = new Map<string, number>()
  const addRanks = (hits: Array<{ obsId: string }>) => {
    hits.forEach((hit, rank) => {
      scores.set(hit.obsId, (scores.get(hit.obsId) ?? 0) + 1 / (RANK_FUSION_K + rank + 1))
    })
  }
  addRanks(keyword)
  addRanks(semantic)
  const ids = Array.from(scores.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([id]) => id)
  return { ids, mode: semantic.length > 0 ? "hybrid" : "keyword" }
}

export function vectorIndexRemove(id: string): void {
  getSearchIndex().invalidateRevision(id);
  vectorIndex?.remove(id);
}

// Persistence sync hook. Without this, index removals only live in
// memory; a crash/SIGKILL before graceful shutdown reloads a stale
// snapshot at boot and the deleted entry resurrects in the index.
// Wired by src/index.ts after IndexPersistence is constructed; no-op
// until then so unit tests that exercise the delete paths in
// isolation don't need to wire persistence.
type IndexPersistenceHook = {
  scheduleSave: () => void;
  save: () => Promise<void>;
  status?: () => IndexPersistenceStatus;
};

let indexPersistence: IndexPersistenceHook | null = null;

export function setIndexPersistence(p: IndexPersistenceHook | null): void {
  indexPersistence = p;
}

export function getIndexPersistenceStatus(): IndexPersistenceStatus | null {
  return indexPersistence?.status?.() ?? null;
}

export function scheduleIndexSave(): void {
  indexPersistence?.scheduleSave();
}

// Synchronous flush variant for delete paths. The debounced
// scheduleSave is fine for adds (chatty), but a hard process exit
// inside the 5s debounce window would lose deletes and resurrect
// removed entries on next boot. Deletes are infrequent enough that
// awaiting a single write per operation is acceptable. save() catches
// its own errors via IndexPersistence.logFailure, so this resolves
// even when persistence fails — callers must not treat a failed
// flush as a fatal error on the delete itself (the KV delete already
// committed before this is invoked).
export async function flushIndexSave(): Promise<void> {
  await indexPersistence?.save();
}

// Hard cap on embedding input length. Most providers cap input around
// 8k tokens (~32k chars at ~4 chars/token). Truncate defensively so a
// huge memory.content can't 400 the embed call or blow context budget
// on a single doc. 16k chars ≈ 4k tokens, safely under every provider.
const EMBED_MAX_CHARS = 16_000

export function clipEmbedInput(text: string): string {
  if (text.length <= EMBED_MAX_CHARS) return text
  return text.slice(0, EMBED_MAX_CHARS)
}

export function unindexMemory(id: string): void {
  try {
    getSearchIndex().remove(id)
  } catch {}
  vectorIndexRemove(id)
  scheduleIndexSave()
}

export async function indexMemory(kv: StateKV, memory: Memory): Promise<void> {
  const locks = ["mem:remember", `mem:memory:${memory.id}`]
  const snapshot = await withKeyedLocks(locks, async () => {
    const current = await kv.get<Memory>(KV.memories, memory.id)
    if (!current || current.isLatest === false) {
      unindexMemory(memory.id)
      return null
    }
    try {
      getSearchIndex().add(memoryToObservation(current), "memory")
      scheduleIndexSave()
    } catch (err) {
      logger.warn("Failed to index memory into BM25", {
        memId: memory.id,
        error: err instanceof Error ? err.message : String(err),
      })
    }
    return { memory: current, revision: getSearchIndex().watchRevision(current.id) }
  })
  if (!snapshot) return
  const { memory: currentMemory, revision } = snapshot
  const sessionId = currentMemory.sessionIds?.[0] ?? "memory"
  try {
    if (!revision.isCurrent()) return
    await vectorIndexAddGuarded(
      memory.id,
      sessionId,
      observationEmbedText({ title: currentMemory.title, narrative: currentMemory.content, concepts: currentMemory.concepts }),
      { kind: "memory", logId: memory.id },
      (embedding, isCurrent) => withKeyedLocks(locks, async () => {
        const current = await kv.get<Memory>(KV.memories, memory.id).catch(() => null)
        if (!isCurrent() || !current || current.isLatest === false || current.updatedAt !== currentMemory.updatedAt) return false
        vectorIndex?.add(memory.id, sessionId, embedding)
        scheduleIndexSave()
        return true
      }),
    )
  } finally {
    revision.release()
  }
}

export async function vectorIndexAddGuarded(
  id: string,
  sessionId: string,
  text: string,
  context: { kind: "memory" | "observation" | "synthetic"; logId: string },
  commit?: (embedding: Float32Array, isCurrent: () => boolean) => Promise<boolean> | boolean,
): Promise<boolean> {
  const vi = vectorIndex
  const ep = currentEmbeddingProvider
  if (!vi || !ep) return false
  const keyword = getSearchIndex()
  const revision = keyword.watchRevision(id)
  const previous = vi.get(id)
  const isCurrent = () => vectorIndex === vi && currentEmbeddingProvider === ep &&
    revision.isCurrent() && vi.get(id) === previous
  try {
    let embedding: Float32Array
    try {
      embedding = await ep.embed(clipEmbedInput(text))
    } catch (err) {
      logger.warn("vector-index add: embed failed — skipping", {
        kind: context.kind,
        id: context.logId,
        provider: ep.name,
        error: err instanceof Error ? err.message : String(err),
      })
      return false
    }
    if (!isCurrent()) return false
    if (embedding.length !== ep.dimensions) {
      logger.warn("vector-index add: dimension mismatch — skipping", {
        kind: context.kind,
        id: context.logId,
        provider: ep.name,
        expected: ep.dimensions,
        received: embedding.length,
      })
      return false
    }
    if (commit) {
      try {
        const committed = await commit(embedding, isCurrent)
        if (committed) scheduleIndexSave()
        return committed
      } catch (err) {
        logger.warn("vector-index add: commit failed — skipping", {
          kind: context.kind,
          id: context.logId,
          provider: ep.name,
          error: err instanceof Error ? err.message : String(err),
        })
        return false
      }
    }
    vi.add(id, sessionId, embedding)
    scheduleIndexSave()
    return true
  } finally {
    revision.release()
  }
}

// Batched variant: calls EmbeddingProvider.embedBatch ONCE for the whole
// batch, then writes each resulting vector. Use this for bulk paths
// (rebuildIndex, future bulk-add APIs) where per-item serial awaits
// dominate wallclock. A batch of N has roughly the latency of a single
// embed (network + GPU setup amortized), so backfilling a 500k-obs
// corpus drops from days to hours on a per-batch endpoint like vLLM.
//
// Per-item failure shape:
//   - whole-batch network/provider error → all skipped, single warn line
//   - per-item dimension mismatch → that item skipped, others continue
export async function vectorIndexAddBatchGuarded(
  items: VectorBackfillJob[],
): Promise<{ ok: number; fail: number; skipped: number }> {
  const vi = vectorIndex
  const ep = currentEmbeddingProvider
  if (!vi || !ep || items.length === 0) return { ok: 0, fail: 0, skipped: 0 }
  const keyword = getSearchIndex()
  const guarded = items.map((item) => ({ item, revision: item.revision ?? keyword.watchRevision(item.id), previous: vi.get(item.id) }))
  const isCurrent = (job: typeof guarded[number]) => vectorIndex === vi && currentEmbeddingProvider === ep &&
    job.revision.isCurrent() && vi.get(job.item.id) === job.previous
  try {
    const active = guarded.filter(isCurrent)
    let skipped = items.length - active.length
    if (!active.length) return { ok: 0, fail: 0, skipped }
    const failedBatch = () => {
      const fail = active.filter(isCurrent).length
      return { ok: 0, fail, skipped: items.length - fail }
    }

    let embeddings: Float32Array[]
    try {
      embeddings = await ep.embedBatch(active.map(({ item }) => clipEmbedInput(item.text)))
    } catch (err) {
      logger.warn("vector-index add batch: embed failed — skipping batch", {
        batchSize: active.length,
        provider: ep.name,
        error: err instanceof Error ? err.message : String(err),
      })
      return failedBatch()
    }
    if (embeddings.length !== active.length) {
      logger.warn("vector-index add batch: provider returned wrong length — skipping batch", {
        batchSize: active.length, returned: embeddings.length, provider: ep.name,
      })
      return failedBatch()
    }

    let ok = 0
    let fail = 0
    for (let i = 0; i < active.length; i++) {
      const job = active[i]
      if (!isCurrent(job)) { skipped++; continue }
      const item = job.item
      const embedding = embeddings[i]
      if (embedding.length !== ep.dimensions) {
        logger.warn("vector-index add batch: dimension mismatch — skipping item", {
          kind: item.context.kind, id: item.context.logId, provider: ep.name,
          expected: ep.dimensions, received: embedding.length,
        })
        fail++
        continue
      }
      try {
        vi.add(item.id, item.sessionId, embedding)
        ok++
      } catch (err) {
        logger.warn("vector-index add batch: index write failed — skipping item", {
          kind: item.context.kind, id: item.context.logId,
          error: err instanceof Error ? err.message : String(err),
        })
        fail++
      }
    }
    return { ok, fail, skipped }
  } finally {
    for (const job of guarded) if (!job.item.revision) job.revision.release()
  }
}

// Embed-batch size for rebuild. Each item is one /v1/embeddings call's
// `input` array element; the provider sees the whole batch as one HTTP
// round-trip. 32 fits comfortably under typical per-request token budgets
// (32 × ~110 tok/item ≈ 3.5k tokens) and gets close to per-call
// throughput for GPU-backed endpoints (vLLM, Triton, etc.). Override via
// REBUILD_EMBED_BATCH_SIZE for endpoints that prefer smaller/larger
// batches. Set to 1 to fall back to the legacy per-item path.
const DEFAULT_REBUILD_EMBED_BATCH = 32

function getRebuildEmbedBatchSize(): number {
  const raw = process.env.REBUILD_EMBED_BATCH_SIZE
  if (!raw) return DEFAULT_REBUILD_EMBED_BATCH
  const n = parseInt(raw, 10)
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_REBUILD_EMBED_BATCH
}

interface StoredObservationBatch {
  kv: StateKV
  idsBySession: ReadonlyMap<string, readonly string[]>
  onLocationReadFailure?: (id: string) => void
}

interface StoredMemoryBatch {
  kv: StateKV
  ids: readonly string[]
  recheckRestoredChains?: boolean
}

function expandMemoryChains(ids: Set<string>, ...sources: Memory[][]): void {
  const links = new Map<string, Set<string>>()
  const connect = (from: string, to: string) => {
    if (!links.has(from)) links.set(from, new Set())
    links.get(from)!.add(to)
  }
  for (const rows of sources) {
    for (const row of rows) {
      if (!Array.isArray(row.supersedes)) continue
      for (const previous of row.supersedes) {
        connect(row.id, previous)
        connect(previous, row.id)
      }
    }
  }
  // Set iteration also visits newly reached IDs, once each.
  for (const id of ids) {
    for (const other of links.get(id) ?? []) ids.add(other)
  }
}

async function withCurrentMemories<T>(
  kv: StateKV, ids: readonly string[], publish: (rows: Memory[], complete: boolean) => T,
  rebuildListing?: Memory[],
): Promise<T> {
  return withReentrantKeyedLock("mem:remember", async () => {
    const current: Memory[] = []
    const failed = new Set<string>()
    for (let offset = 0; offset < ids.length; offset += 20) {
      const chunk = ids.slice(offset, offset + 20)
      const rows = await Promise.all(chunk.map(async id => {
        try {
          return await kv.get<Memory>(KV.memories, id)
        } catch (err) {
          if (!rebuildListing) throw err
          failed.add(id)
          return null
        }
      }))
      for (const [index, row] of rows.entries()) {
        if (row && row.id === chunk[index]) current.push(row)
        else if (row) failed.add(chunk[index])
      }
    }
    // Reuse the boot/retry point reads, including non-latest peers.
    if (rebuildListing) for (const row of current) updateMemoryLinks(kv, row)
    if (!rebuildListing || !failed.size) return publish(current, true)
    logger.warn("Keyword rebuild will retry unreadable memories", { count: failed.size })
    // Neither side of an unreadable chain can be classified from the partial set.
    expandMemoryChains(failed, rebuildListing, current)
    return publish(current.filter(row => !failed.has(row.id)), false)
  })
}

// Collect only keys before publishing the first chunk. Another session
// can own an ID even when its row is unreadable or has no searchable text.
async function observationCollisions(kv: StateKV, sessions: Session[]): Promise<Set<string>> {
  const repeated = new Set<string>()
  if (sessions.length < 2) return repeated
  const seen = new Set<string>()
  for (let i = 0; i < sessions.length; i += 10) {
    const keys = await Promise.all(sessions.slice(i, i + 10).map(s => kv.listKeys(KV.observations(s.id))))
    for (const group of keys) {
      for (const id of group) {
        if (seen.has(id)) repeated.add(id)
        else seen.add(id)
      }
    }
  }
  return repeated
}

// The same ID can occur in two ordinary sessions. Consult the durable
// location only for collisions, including those spanning chunks or retries.
type RebuildOwners = { kv: StateKV; collisions: Set<string>; invalidated: Set<string> }

async function publishRebuiltObservations(
  { kv, collisions, invalidated }: RebuildOwners, rows: CompressedObservation[],
  publish: (row: CompressedObservation) => void,
  retry?: (session: string) => void, current = () => true,
): Promise<void> {
  const idx = getSearchIndex()
  const first = new Map<string, CompressedObservation>()
  const conflicts = new Map<string, CompressedObservation[]>()
  for (const row of rows) {
    const prior = first.get(row.id)
    if (!prior) first.set(row.id, row)
    const owner = prior?.sessionId ?? idx.sessionOf(row.id)
    if (owner !== undefined && owner !== row.sessionId) collisions.add(row.id)
    if (collisions.has(row.id)) {
      const group = conflicts.get(row.id) ?? (prior ? [prior] : [])
      group.push(row)
      conflicts.set(row.id, group)
    }
  }
  for (const row of first.values()) {
    if (!conflicts.has(row.id) && !invalidated.has(`row:${row.id}`) && !invalidated.has(`session:${row.sessionId}`)) publish(row)
  }
  for (const [id, candidates] of conflicts) {
    await withObservationLocation(id, async () => {
      let owner: string | null
      try {
        owner = await lookupObservationSession(kv, id, { throwOnError: true })
      } catch {
        if (!current()) return
        owner = null
        const previous = idx.sessionOf(id)
        if (previous) retry?.(previous)
        for (const row of candidates) retry?.(row.sessionId)
      }
      if (!current() || invalidated.has(`row:${id}`) || (owner !== null && invalidated.has(`session:${owner}`))) return
      if (idx.layerOf(id) === 'observation' && idx.sessionOf(id) !== owner) idx.remove(id)
      const vector = vectorIndex?.get(id)
      if (vector && vector.sessionId !== owner) vectorIndexRemove(id)
      const chosen = candidates.find(row => row.sessionId === owner)
      if (chosen) publish(chosen)
    })
  }
}

// Shared BM25 + batched-vector indexing for a set of records. The full
// rebuild and every import path (export-import, jsonl replay) funnel
// through this so they index identically and none can silently skip the
// vector side. It does NOT clear the index — callers that rebuild clear
// first; importers add. When no embedding provider is configured it skips
// the vector enqueue entirely, so a keyless install never allocates embed
// jobs it would immediately discard.
export async function indexRecords(
  observations: CompressedObservation[] | StoredObservationBatch,
  memories: Memory[] | StoredMemoryBatch,
  rebuilding?: RebuildOwners,
): Promise<number> {
  const idx = getSearchIndex()
  const vectorEnabled = Boolean(vectorIndex && currentEmbeddingProvider)
  const batchSize = getRebuildEmbedBatchSize()
  const revisions = new Map<Memory | CompressedObservation, SearchIndexRevision>()
  const published: CompressedObservation[] = []
  const publishedMemories: Memory[] = []
  let count = 0
  const addMemory = (memory: Memory) => {
    if (memory.isLatest === false || !memory.title || !memory.content) return
    idx.add(memoryToObservation(memory), "memory")
    if (vectorEnabled) {
      revisions.set(memory, idx.watchRevision(memory.id))
      publishedMemories.push(memory)
    }
    count++
  }
  const addObservation = (obs: CompressedObservation) => {
    if (!obs.title || !obs.narrative) return
    idx.add(obs)
    if (vectorEnabled) {
      revisions.set(obs, idx.watchRevision(obs.id))
      published.push(obs)
    }
    count++
  }
  const pending: VectorBackfillJob[] = []
  const flush = async (): Promise<void> => {
    if (pending.length === 0) return
    await vectorIndexAddBatchGuarded(pending)
    pending.length = 0
  }
  const enqueue = async (job: VectorBackfillJob): Promise<void> => {
    pending.push(job)
    if (pending.length >= batchSize) await flush()
  }
  try {
    if (Array.isArray(memories)) {
      for (const memory of memories) addMemory(memory)
    } else if (memories.ids.length || memories.recheckRestoredChains) {
      await withCurrentMemories(memories.kv, memories.ids, async rows => {
        // A non-latest row on a later page can connect two already indexed
        // endpoints. Reconcile visibility without re-embedding the entire chain.
        let hidden: Set<string> | undefined
        if (memories.recheckRestoredChains || rows.some(row => row.supersedes?.length)) {
          const chains = new Set(await memories.kv.listKeys(KV.restoredMemoryStates))
          if (chains.size) {
            const active = await collectAll<Memory>(memories.kv, KV.memories)
            expandMemoryChains(chains, active)
            hidden = setAsideInterruptedSupersedes(active.filter(row => chains.has(row.id))).ids
          }
        }
        for (const row of rows) if (!hidden?.has(row.id)) addMemory(row)
      })
    }
    if (Array.isArray(observations)) {
      if (rebuilding) await publishRebuiltObservations(rebuilding, observations, addObservation)
      else for (const obs of observations) addObservation(obs)
    } else {
      const { kv, idsBySession, onLocationReadFailure } = observations
      for (const [sessionId, ids] of idsBySession) {
        await withReentrantKeyedLock(`obs:${sessionId}`, async () => {
          const forgotten = await kv.get<CaptureSessionForget>(KV.captureSessionForgets, sessionId)
          if (forgotten?.codexExclusion || forgotten?.pending) return
          const scope = KV.observations(sessionId)
          for (let offset = 0; offset < ids.length; offset += 20) {
            const chunk = ids.slice(offset, offset + 20)
            const rows = await Promise.all(chunk.map(id => kv.get<CompressedObservation>(scope, id)))
            for (const [index, row] of rows.entries()) {
              if (!row || row.id !== chunk[index] || row.sessionId !== sessionId) continue
              if (!onLocationReadFailure) {
                addObservation(row)
                continue
              }
              // A different session may have claimed this ID since import
              // released the session locks. Check again at BM25 publication.
              await withObservationLocation(row.id, async () => {
                let owner: string | null
                try {
                  owner = await lookupObservationSession(kv, row.id, { throwOnError: true })
                } catch {
                  onLocationReadFailure(row.id)
                  return
                }
                if (owner !== null ? owner === sessionId : !idx.has(row.id) || idx.sessionOf(row.id) === sessionId) {
                  addObservation(row)
                }
              })
            }
          }
        })
      }
    }
    if (count > 0) scheduleIndexSave()
    // Send vector work after the locks are released, guarded by the revisions above.
    for (const memory of publishedMemories) {
      const revision = revisions.get(memory)
      if (!revision?.isCurrent()) continue
      await enqueue({
        id: memory.id, revision,
        sessionId: memory.sessionIds?.[0] ?? 'memory',
        text: observationEmbedText({ title: memory.title, narrative: memory.content, concepts: memory.concepts }),
        context: { kind: "memory", logId: memory.id },
      })
    }
    for (const obs of published) {
      const revision = revisions.get(obs)
      if (!revision?.isCurrent()) continue
      await enqueue({
        id: obs.id, revision, sessionId: obs.sessionId,
        text: observationEmbedText(obs),
        context: { kind: "observation", logId: obs.id },
      })
    }
    await flush()
    if (count > 0 && vectorEnabled) scheduleIndexSave()
  } finally {
    for (const revision of revisions.values()) revision.release()
  }
  return count
}

// Scans can outlive their session listing. Avoid a header round trip per
// session unless a snapshot reservation was made during the scan.
let reservationEpoch = 0
// A session's read may finish before a sibling or a location lookup.
// Track only writes that overtake an active scan, through publication.
const activeScans = new Set<Set<string>>()
async function withRebuildGuard<T>(scan: (invalidated: Set<string>) => Promise<T>): Promise<T> {
  const invalidated = new Set<string>()
  activeScans.add(invalidated)
  try {
    return await scan(invalidated)
  } finally {
    activeScans.delete(invalidated)
  }
}

export function noteImportedObservation(id: string): void {
  for (const scan of activeScans) scan.add(`row:${id}`)
}

export function noteSnapshotReservation(id: string, rows: readonly CompressedObservation[]): void {
  reservationEpoch++
  for (const scan of activeScans) scan.add(`session:${id}`)
  // A scan can also have published after the previous forget but before
  // the reservation write. Invalidate those hits before writing any rows.
  const idx = getSearchIndex()
  for (const row of rows) {
    if (idx.sessionOf(row.id) === id && idx.layerOf(row.id) === 'observation') idx.remove(row.id)
    if (vectorIndex?.get(row.id)?.sessionId === id) vectorIndexRemove(row.id)
  }
}

async function readRebuildRows(
  kv: StateKV, id: string, epoch: number, pageSize?: number,
): Promise<CompressedObservation[]> {
  const scope = KV.observations(id)
  const read = () => pageSize === undefined
    ? kv.list<CompressedObservation>(scope) : listSessionObservations(kv, scope, pageSize)
  if (epoch === reservationEpoch) {
    const rows = await read()
    if (epoch === reservationEpoch) return rows
  }
  return withReentrantKeyedLock(`obs:${id}`, async () => {
    const session = await kv.get<Session>(KV.sessions, id)
    if (!session || session.id !== id || snapshotPending(session)) return []
    return read()
  })
}

export async function findUnindexedObservations(
  kv: StateKV,
): Promise<{ sessions: number; missing: CompressedObservation[] }> {
  const idx = getSearchIndex()
  const epoch = reservationEpoch
  const sessions = (await kv.list<Session>(KV.sessions)).filter(s => !snapshotPending(s))
  const indexed = idx.observationCountsBySession()
  const missing: CompressedObservation[] = []
  for (const session of sessions) {
    const known = session.observationCount ?? 0
    if (known > 0 && known <= (indexed.get(session.id) ?? 0)) continue
    const observations = await readRebuildRows(kv, session.id, epoch)
    for (const obs of observations) {
      if (!obs.title || !obs.narrative || idx.has(obs.id)) continue
      missing.push(obs)
    }
  }
  return { sessions: sessions.length, missing }
}

export async function reconcileIndex(kv: StateKV): Promise<number> {
  return withRebuildGuard(invalidated => reconcileMissing(kv, invalidated))
}

async function reconcileMissing(kv: StateKV, invalidated: Set<string>): Promise<number> {
  const idx = getSearchIndex()
  const { missing } = await findUnindexedObservations(kv)
  const stillMissing = missing.filter((obs) => !idx.has(obs.id))
  if (stillMissing.length === 0) return 0
  const collisions = await observationCollisions(kv, await kv.list<Session>(KV.sessions))
  return indexRecords(stillMissing, [], { kv, collisions, invalidated })
}

export async function rebuildIndex(kv: StateKV): Promise<number> {
  return withRebuildGuard(invalidated => rebuildAll(kv, invalidated))
}

async function rebuildAll(kv: StateKV, invalidated: Set<string>): Promise<number> {
  const idx = getSearchIndex()
  idx.clear()
  memoryIndexReady = false

  // BM25 clear above wipes stale doc entries; the vector index has the
  // symmetric concern — memories/observations deleted between runs
  // would leave orphan embeddings here forever. Clear both before the
  // repopulation loops run, so BM25 and vector stay in sync.
  vectorIndex?.clear()

  // Memories live in their own KV scope outside per-session observation
  // scopes, so they need a separate walk. Without this, mem::remember
  // entries vanish from BM25 on every restart even after the live-write
  // fix in remember.ts.
  let memories: Memory[] = []
  let memoriesLoaded = false
  try {
    memories = await collectAll<Memory>(kv, KV.memories)
    memoriesLoaded = true
  } catch (err) {
    logger.warn('rebuildIndex: failed to load memories', {
      error: err instanceof Error ? err.message : String(err),
    })
  }

  const epoch = reservationEpoch
  const sessions = (await kv.list<Session>(KV.sessions)).filter(s => !snapshotPending(s))
  const failedSessions: string[] = []
  // Index each session chunk as it loads instead of accumulating every
  // observation first, so peak memory stays bounded to one chunk.
  let indexed = 0
  const rebuilding = { kv, invalidated, collisions: await observationCollisions(kv, sessions) }
  for (let batch = 0; batch < sessions.length; batch += 10) {
    const chunk = sessions.slice(batch, batch + 10)
    const results = await Promise.all(
      chunk.map(async (s) => {
        try {
          return await readRebuildRows(kv, s.id, epoch)
        } catch {
          failedSessions.push(s.id)
          return [] as CompressedObservation[]
        }
      })
    )
    const chunkObs = results.flat()
    if (chunkObs.length > 0) {
      indexed += await indexRecords(chunkObs, [], rebuilding)
    }
  }
  if (failedSessions.length > 0) {
    logger.warn('rebuildIndex: failed to load observations for sessions', { failedSessions })
  }

  indexed += await indexRecords([], { kv, ids: memories.map(memory => memory.id) })
  if (memoriesLoaded) memoryIndexReady = true
  return indexed
}

export type VectorBackfillJob = {
  id: string
  revision?: SearchIndexRevision
  sessionId: string
  text: string
  context: { kind: "memory" | "observation" | "synthetic"; logId: string }
}

const LIST_RETRY_ATTEMPTS = 8
const LIST_RETRY_BASE_MS = 2500
const LIST_RETRY_BUDGET_MS = 70_000

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function isStateNotReadyError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code
  if (code === "function_not_found" || code === "invocation_timeout" || code === "timeout" || code === "ECONNRESET" || code === "ECONNREFUSED" || code === "EPIPE") return true
  const message = err instanceof Error ? err.message : String(err)
  return /function_not_found|Function state::\w+ not found|timed out|timeout|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EPIPE|socket hang up|connection (?:closed|reset)/i.test(message)
}

async function listWithRetry<T>(kv: StateKV, scope: string, label: string, deadline: number): Promise<T[] | null> {
  let lastErr: unknown
  let attempts = 0
  while (attempts < LIST_RETRY_ATTEMPTS) {
    attempts++
    try {
      return await collectAll<T>(kv, scope)
    } catch (err) {
      lastErr = err
      if (!isStateNotReadyError(err)) break
      const remaining = deadline - performance.now()
      const wait = LIST_RETRY_BASE_MS * attempts
      if (attempts >= LIST_RETRY_ATTEMPTS || wait >= remaining) break
      await delay(wait)
    }
  }
  logger.warn(`${label}: failed to load`, {
    attempts,
    error: lastErr instanceof Error ? lastErr.message : String(lastErr),
  })
  return null
}

type KeywordRebuildResult = { documents: number; vectorJobs: VectorBackfillJob[]; fullBackfillPending: number; historicalVectorGaps: number }

export async function rebuildKeywordIndex(
  kv: StateKV,
  vectorBackfillSince?: string | null,
): Promise<KeywordRebuildResult> {
  keywordRebuildsRunning++
  try {
    return await withRebuildGuard(invalidated => runKeywordRebuild(kv, invalidated, vectorBackfillSince))
  } finally {
    keywordRebuildsRunning--
    keywordRebuildPending = false
    keywordRebuildEpoch++
  }
}

async function demoteInterruptedSupersedes(kv: StateKV, pairs: Array<{ id: string; successorId: string }>): Promise<void> {
  const demoted: string[] = []
  for (const { id, successorId } of pairs) {
    const stillCurrent = await withReentrantKeyedLock("mem:remember", async () => {
      const [current, successor] = await Promise.all([
        kv.get<Memory>(KV.memories, id),
        kv.get<Memory>(KV.memories, successorId),
      ])
      if (!current || current.isLatest === false) return null
      if (!successor || successor.isLatest === false) return current
      // Search already excludes this predecessor. Its restoration digest
      // covers the original body, so only demote an unprotected row on disk.
      if (await kv.get(KV.restoredMemoryStates, id)) return null
      await kv.set(KV.memories, id, { ...current, isLatest: false, updatedAt: supersededAt(current.updatedAt, new Date().toISOString()) })
      demoted.push(id)
      return null
    }).catch(() => null)
    if (stillCurrent) await indexMemory(kv, stillCurrent).catch(() => {})
  }
  if (demoted.length === 0) return
  logger.warn('rebuildKeywordIndex: demoted memories left current by an interrupted supersede', { count: demoted.length })
  await recordAudit(kv, "heal", "mem::rebuild-keyword-index", demoted, { reason: "interrupted_supersede" }).catch(() => {})
}

function setAsideInterruptedSupersedes(memories: Memory[]) {
  const interrupted = supersededButLatest(memories)
  const ids = new Set(interrupted.map((pair) => pair.id))
  for (const id of ids) unindexMemory(id)
  return { interrupted, ids }
}

async function runKeywordRebuild(
  kv: StateKV, invalidated: Set<string>,
  vectorBackfillSince?: string | null,
): Promise<KeywordRebuildResult> {
  const idx = getSearchIndex()
  idx.clear()
  memoryIndexReady = false
  bm25RebuildIncomplete = false
  resetKeywordRetry()
  const vi = vectorIndex
  const backfillEligible = Boolean(vi && currentEmbeddingProvider) && vectorBackfillSince !== undefined
  const wholeStoreBackfill = vectorBackfillSince === null
  const backfillGated = backfillEligible && wholeStoreBackfill && !isVectorBackfillAllEnabled()
  const backfillActive = backfillEligible && !backfillGated
  const cutoff = typeof vectorBackfillSince === 'string' ? Date.parse(vectorBackfillSince) : Number.NaN
  const backfillCap = backfillActive ? getVectorBackfillMax() : 0
  const vectorJobs: VectorBackfillJob[] = []
  let fullBackfillPending = 0
  let historicalVectorGaps = 0
  const consider = (
    id: string,
    sessionId: string,
    text: string,
    timestamp: string | undefined,
    kind: "memory" | "observation",
  ): void => {
    if (!backfillEligible || vi?.has(id)) return
    if (!Number.isNaN(cutoff) && !(Date.parse(timestamp ?? '') > cutoff)) {
      historicalVectorGaps++
      return
    }
    if (backfillGated || (wholeStoreBackfill && vectorJobs.length >= backfillCap)) {
      fullBackfillPending++
      return
    }
    if (!backfillActive) return
    vectorJobs.push({ id, sessionId, text, revision: idx.watchRevision(id), context: { kind, logId: id } })
  }

  let documents = 0
  let memoriesLoaded = false
  const listDeadline = performance.now() + LIST_RETRY_BUDGET_MS
  const memories = await listWithRetry<Memory>(kv, KV.memories, 'rebuildKeywordIndex: memories', listDeadline)
  const epoch = reservationEpoch
  const listed = await listWithRetry<Session>(kv, KV.sessions, 'rebuildKeywordIndex: sessions', listDeadline)
  const sessions = listed?.filter(s => !snapshotPending(s)) ?? null
  if (memories !== null) {
    try {
      const interrupted = await withCurrentMemories(kv, memories.map(memory => memory.id), (active, complete) => {
        const { interrupted, ids } = setAsideInterruptedSupersedes(active)
        for (const memory of active) {
          if (memory.isLatest === false || ids.has(memory.id)) continue
          if (!memory.title || !memory.content) continue
          idx.add(memoryToObservation(memory), "memory")
          consider(memory.id, memory.sessionIds?.[0] ?? 'memory', observationEmbedText({ title: memory.title, narrative: memory.content, concepts: memory.concepts }), memory.createdAt, "memory")
          documents++
        }
        memoriesLoaded = complete
        return interrupted
      }, memories)
      if (interrupted.length > 0) void demoteInterruptedSupersedes(kv, interrupted)
    } catch (err) {
      logger.warn('rebuildKeywordIndex: failed to recheck current memories', {
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
  if (!memoriesLoaded) {
    bm25RebuildIncomplete = true
    keywordRetry.memories = true
  }

  const collisions = sessions && await observationCollisions(kv, sessions).catch(() => null)
  if (!sessions || !collisions) {
    bm25RebuildIncomplete = true
    keywordRetry.sessionList = true
    if (memoriesLoaded) memoryIndexReady = true
    scheduleKeywordRetry(kv)
    return { documents, vectorJobs, fullBackfillPending, historicalVectorGaps }
  }
  keywordRetry.collisions = collisions
  const failedSessions: string[] = []
  for (let batch = 0; batch < sessions.length; batch += 10) {
    const chunk = sessions.slice(batch, batch + 10)
    const results = await Promise.all(
      chunk.map(async (s) => {
        try {
          return await readRebuildRows(kv, s.id, epoch)
        } catch {
          failedSessions.push(s.id)
          return [] as CompressedObservation[]
        }
      })
    )
    await publishRebuiltObservations({ kv, invalidated, collisions: keywordRetry.collisions }, results.flat(), obs => {
      if (!obs.title || !obs.narrative) return
      idx.add(obs)
      consider(obs.id, obs.sessionId, observationEmbedText(obs), obs.timestamp, "observation")
      documents++
    }, id => failedSessions.push(id))
  }
  if (failedSessions.length > 0) {
    bm25RebuildIncomplete = true
    for (const id of failedSessions) keywordRetry.sessions.add(id)
    logger.warn('rebuildKeywordIndex: failed to load observations for sessions', { failedSessions })
  }
  if (memoriesLoaded) memoryIndexReady = true
  scheduleKeywordRetry(kv)
  return { documents, vectorJobs, fullBackfillPending, historicalVectorGaps }
}

const KEYWORD_RETRY_BASE_MS = 30_000
const KEYWORD_RETRY_MAX_MS = 30 * 60_000
const KEYWORD_RETRY_PAGE_SIZE = 200
const KEYWORD_RETRY_MIN_PAGE_SIZE = 25
const KEYWORD_RETRY_CONCURRENCY = 4

type KeywordRetryState = {
  memories: boolean
  sessionList: boolean
  sessions: Set<string>
  reservationEpoch: number
  collisions: Set<string>
  attempts: number
  nextAt: number | null
  timer: ReturnType<typeof setTimeout> | null
  runningGeneration: number | null
  stopped: boolean
  generation: number
}

const keywordRetry: KeywordRetryState = {
  memories: false,
  sessionList: false,
  sessions: new Set(),
  reservationEpoch: 0,
  collisions: new Set(),
  attempts: 0,
  nextAt: null,
  timer: null,
  runningGeneration: null,
  stopped: false,
  generation: 0,
}

export type KeywordRetryStatus = {
  failedSessions: number
  sessionListPending: boolean
  memoriesPending: boolean
  attempts: number
  running: boolean
  nextRetryAt: string | null
}

export function getKeywordRetryStatus(): KeywordRetryStatus {
  return {
    failedSessions: keywordRetry.sessions.size,
    sessionListPending: keywordRetry.sessionList,
    memoriesPending: keywordRetry.memories,
    attempts: keywordRetry.attempts,
    running: keywordRetryRunning(),
    nextRetryAt: keywordRetry.nextAt === null ? null : new Date(keywordRetry.nextAt).toISOString(),
  }
}

function keywordRetryRunning(): boolean {
  return keywordRetry.runningGeneration !== null && keywordRetry.runningGeneration === keywordRetry.generation
}

function keywordRetryPending(): boolean {
  return keywordRetry.memories || keywordRetry.sessionList || keywordRetry.sessions.size > 0
}

function clearKeywordRetryTimer(): void {
  if (keywordRetry.timer) clearTimeout(keywordRetry.timer)
  keywordRetry.timer = null
  keywordRetry.nextAt = null
}

function resetKeywordRetry(): void {
  clearKeywordRetryTimer()
  keywordRetry.generation++
  keywordRetry.memories = false
  keywordRetry.sessionList = false
  keywordRetry.sessions.clear()
  keywordRetry.reservationEpoch = reservationEpoch
  keywordRetry.collisions.clear()
  keywordRetry.attempts = 0
  keywordRetry.stopped = false
}

export function stopKeywordRebuildRetry(): void {
  clearKeywordRetryTimer()
  keywordRetry.generation++
  keywordRetry.stopped = true
}

function scheduleKeywordRetry(kv: StateKV): void {
  if (keywordRetry.stopped || !keywordRetryPending() || keywordRetry.timer || keywordRetryRunning()) return
  const wait = Math.min(KEYWORD_RETRY_MAX_MS, KEYWORD_RETRY_BASE_MS * 2 ** keywordRetry.attempts)
  const generation = keywordRetry.generation
  keywordRetry.nextAt = Date.now() + wait
  keywordRetry.timer = setTimeout(() => {
    keywordRetry.timer = null
    keywordRetry.nextAt = null
    if (generation !== keywordRetry.generation) return
    void withRebuildGuard(invalidated => retryKeywordRebuild(kv, generation, invalidated))
  }, wait)
  keywordRetry.timer.unref?.()
}

async function listSessionObservations(kv: StateKV, scope: string, pageSize: number): Promise<CompressedObservation[]> {
  if (typeof kv.iterate !== 'function') return kv.list<CompressedObservation>(scope)
  const out: CompressedObservation[] = []
  for await (const page of kv.iterate<CompressedObservation>(scope, { pageSize })) out.push(...page)
  return out
}

async function retryKeywordRebuild(kv: StateKV, generation: number, invalidated: Set<string>): Promise<void> {
  keywordRetry.runningGeneration = generation
  keywordRetry.attempts++
  const pageSize = Math.max(KEYWORD_RETRY_MIN_PAGE_SIZE, Math.floor(KEYWORD_RETRY_PAGE_SIZE / 2 ** (keywordRetry.attempts - 1)))
  const current = () => generation === keywordRetry.generation
  const idx = getSearchIndex()
  let added = 0
  try {
    if (keywordRetry.memories) {
      const memories = await collectAll<Memory>(kv, KV.memories).catch(() => null)
      if (!current()) return
      if (memories) {
        const interrupted = await withCurrentMemories(kv, memories.map(memory => memory.id), (active, complete) => {
          if (!current()) return []
          const { interrupted, ids } = setAsideInterruptedSupersedes(active)
          for (const memory of active) {
            if (memory.isLatest === false || ids.has(memory.id)) continue
            if (!memory.title || !memory.content || idx.has(memory.id)) continue
            idx.add(memoryToObservation(memory), "memory")
            added++
          }
          keywordRetry.memories = !complete
          memoryIndexReady = complete
          return interrupted
        }, memories).catch(err => {
          if (current()) logger.warn('keyword memory recheck failed', { error: err instanceof Error ? err.message : String(err) })
          return []
        })
        if (!current()) return
        if (interrupted.length > 0) void demoteInterruptedSupersedes(kv, interrupted)
      }
    }
    if (keywordRetry.sessionList) {
      const sessions = await collectAll<Session>(kv, KV.sessions).catch(() => null)
      if (!current()) return
      if (sessions) {
        const collisions = await observationCollisions(kv, sessions)
        if (!current()) return
        keywordRetry.collisions = collisions
        for (const session of sessions) if (!snapshotPending(session)) keywordRetry.sessions.add(session.id)
        keywordRetry.sessionList = false
      }
    }
    const pending = [...keywordRetry.sessions]
    for (let batch = 0; batch < pending.length; batch += KEYWORD_RETRY_CONCURRENCY) {
      const chunk = pending.slice(batch, batch + KEYWORD_RETRY_CONCURRENCY)
      const results = await Promise.all(chunk.map((id) =>
        readRebuildRows(kv, id, keywordRetry.reservationEpoch, pageSize).catch(() => null)))
      if (!current()) return
      for (const [i, rows] of results.entries()) if (rows) keywordRetry.sessions.delete(chunk[i])
      await publishRebuiltObservations({ kv, invalidated, collisions: keywordRetry.collisions }, results.flatMap(rows => rows ?? []), obs => {
        if (!obs.title || !obs.narrative || idx.has(obs.id)) return
        idx.add(obs)
        added++
      }, id => keywordRetry.sessions.add(id), current)
      if (!current()) return
    }
  } catch (err) {
    logger.warn('keyword index retry failed', { error: err instanceof Error ? err.message : String(err) })
  } finally {
    if (keywordRetry.runningGeneration === generation) keywordRetry.runningGeneration = null
    if (added > 0) scheduleIndexSave()
    scheduleKeywordRetry(kv)
  }
  if (!current()) return
  if (keywordRetryPending()) {
    logger.warn('keyword index retry incomplete', {
      failedSessions: keywordRetry.sessions.size,
      sessionListPending: keywordRetry.sessionList,
      memoriesPending: keywordRetry.memories,
      added,
    })
    return
  }
  bm25RebuildIncomplete = false
  keywordRetry.attempts = 0
  logger.info('keyword index retry complete', { added })
}

const BACKFILL_SAVE_EVERY_BATCHES = 10
const VECTOR_BACKLOG_PAUSE_MS = 1000

async function embedBackfillJobs(
  jobs: VectorBackfillJob[],
  remainingAfter: number,
): Promise<{ ok: number; fail: number; skipped: number }> {
  const batchSize = getRebuildEmbedBatchSize()
  const initialVector = vectorIndex
  const initialProvider = currentEmbeddingProvider
  let ok = 0
  let fail = 0
  let skipped = 0
  let batchesSinceSave = 0
  setPendingVectorBackfillCount(remainingAfter + jobs.length)
  for (let offset = 0; offset < jobs.length; offset += batchSize) {
    if (vectorIndex !== initialVector || currentEmbeddingProvider !== initialProvider) break
    const result = await vectorIndexAddBatchGuarded(jobs.slice(offset, offset + batchSize))
    ok += result.ok
    fail += result.fail
    skipped += result.skipped
    setPendingVectorBackfillCount(remainingAfter + fail + jobs.length - Math.min(jobs.length, offset + batchSize))
    batchesSinceSave++
    if (batchesSinceSave >= BACKFILL_SAVE_EVERY_BATCHES) {
      await flushIndexSave()
      batchesSinceSave = 0
    }
  }
  if (ok > 0) await flushIndexSave()
  return { ok, fail, skipped }
}

export async function backfillVectors(jobs: VectorBackfillJob[]): Promise<number> {
  return (await embedBackfillJobs(jobs, 0)).ok
}

export type VectorBacklogResult = { added: number; failed: number; remaining: number; complete: boolean }

export async function backfillVectorBacklog(
  jobs: VectorBackfillJob[],
  options: { batchSize?: number; pauseMs?: number; remainingAfter?: number; remainingCount?: () => number } = {},
): Promise<VectorBacklogResult> {
  const batchSize = options.batchSize && options.batchSize > 0 ? options.batchSize : getVectorBackfillMax()
  const pauseMs = options.pauseMs ?? VECTOR_BACKLOG_PAUSE_MS
  const deferred = options.remainingAfter ?? 0
  const initialVector = vectorIndex
  const initialProvider = currentEmbeddingProvider
  const replaced = () => vectorIndex !== initialVector || currentEmbeddingProvider !== initialProvider
  const countRemaining = () => options.remainingCount?.() ?? deferred + jobs.filter((job) =>
    !vectorIndex?.has(job.id) && (!job.revision || getSearchIndex().has(job.id))).length
  const interrupted = (): VectorBacklogResult => {
    const remaining = countRemaining()
    setPendingVectorBackfillCount(remaining)
    return { added, failed, remaining, complete: false }
  }
  let added = 0
  let failed = 0
  for (let offset = 0; offset < jobs.length; offset += batchSize) {
    if (offset > 0 && pauseMs > 0) await delay(pauseMs)
    if (replaced()) return interrupted()
    const after = deferred + failed + Math.max(0, jobs.length - offset - batchSize)
    const batch = jobs.slice(offset, offset + batchSize).filter((job) => !vectorIndex?.has(job.id) && (!job.revision || job.revision.isCurrent()))
    if (batch.length === 0) {
      setPendingVectorBackfillCount(after)
      continue
    }
    const result = await embedBackfillJobs(batch, after)
    added += result.ok
    failed += result.fail
    if (replaced()) return interrupted()
    if (result.ok === 0 && (result.fail > 0 || result.skipped === 0)) {
      const remaining = countRemaining()
      setPendingVectorBackfillCount(remaining)
      return { added, failed, remaining, complete: false }
    }
  }
  const remaining = countRemaining()
  setPendingVectorBackfillCount(remaining)
  return { added, failed, remaining, complete: remaining === 0 }
}

export function vectorBacklogPauseReason(result: VectorBacklogResult, deferred: number): string {
  if (result.complete) return "The finished backfill could not be saved to the vector checkpoint."
  if (result.failed > 0) return `${result.failed} documents did not get a vector in the last run: the embedding provider returned none, or the vector could not be stored. Check the server log.`
  if (deferred > 0) {
    return `This start reached its limit of ${getVectorBackfillMax()} documents (AGENTMEMORY_VECTOR_BACKFILL_MAX) and ${result.remaining} documents are left. ` +
      "Run agentmemory stop, then start it again, to embed the next batch. Starting the CLI while the daemon is running does not restart the worker."
  }
  return `${result.remaining} documents changed or were skipped while the run was in progress.`
}

export function registerSearchFunction(sdk: IIIClient, kv: StateKV): void {
  sdk.registerFunction(
    'mem::search',
    async (data: {
      query: string
      limit?: number
      project?: string
      cwd?: string
      format?: string
      token_budget?: number
      targetLayer?: SearchLayer
      agentId?: string
      callerAgentId?: string
    }) => {
      const idx = getSearchIndex()

      // Input validation / normalization.
      if (typeof data?.query !== 'string' || !data.query.trim()) {
        throw new Error('mem::search: query must be a non-empty string')
      }
      const query = data.query.trim()
      if (data.targetLayer !== undefined && !isSearchLayer(data.targetLayer)) {
        throw new Error("mem::search: targetLayer must be one of 'all', 'memory', or 'observation'")
      }
      const targetLayer = data.targetLayer ?? 'all'
      const MAX_LIMIT = 100
      const MAX_CANDIDATES = 1000
      let effectiveLimit = 20
      if (data.limit !== undefined) {
        if (!Number.isInteger(data.limit) || data.limit < 1) {
          throw new Error('mem::search: limit must be a positive integer')
        }
        effectiveLimit = Math.min(data.limit, MAX_LIMIT)
      }
      const projectFilter = typeof data.project === 'string' && data.project.trim().length > 0 ? data.project.trim() : undefined
      const cwdFilter = typeof data.cwd === 'string' && data.cwd.trim().length > 0 ? data.cwd.trim() : undefined
      const isolated = isAgentScopeIsolated();
      const explicitAgentId =
        typeof data.agentId === "string" && data.agentId.trim().length > 0
          ? data.agentId.trim()
          : undefined;
      const wildcardAgent = explicitAgentId === "*";
      const envAgentId = isolated ? getAgentId() : undefined;
      const callerAgentId =
        !isolated && typeof data.callerAgentId === "string" && data.callerAgentId.trim().length > 0
          ? data.callerAgentId.trim().slice(0, 128)
          : undefined;
      const filterAgentId = wildcardAgent
        ? undefined
        : explicitAgentId ?? envAgentId ?? callerAgentId;
      if (
        isolated &&
        !wildcardAgent &&
        !explicitAgentId &&
        !envAgentId
      ) {
        throw new Error(
          "mem::search: AGENTMEMORY_AGENT_SCOPE=isolated is set but no " +
            "agent id is available (env AGENT_ID unset and no explicit " +
            "agentId in the call). Refusing to read cross-agent rows. " +
            'Pass agentId: "*" to opt in to a wildcard read.',
        );
      }
      const format = typeof data.format === 'string' ? data.format : 'full'
      if (!['full', 'compact', 'narrative'].includes(format)) {
        throw new Error("mem::search: format must be one of 'full', 'compact', or 'narrative'")
      }
      let tokenBudget: number | undefined
      if (data.token_budget !== undefined) {
        if (!Number.isInteger(data.token_budget) || data.token_budget < 1) {
          throw new Error('mem::search: token_budget must be a positive integer')
        }
        tokenBudget = data.token_budget
      }

      if (idx.size === 0) {
        // Share one rebuild across concurrent cold-start queries so they
        // don't each walk the whole corpus and saturate the pool.
        if (!rebuildPromise) {
          rebuildPromise = rebuildKeywordIndex(kv)
            .then((result) => {
              logger.info('Search index rebuilt', { entries: result.documents })
              return result.documents
            })
            .catch((err) => {
              logger.warn('Index rebuild failed', {
                error: err instanceof Error ? err.message : String(err),
              })
              return 0
            })
            .finally(() => {
              rebuildPromise = null
            })
        }
        await rebuildPromise
      }

      // When filtering by project/cwd, over-fetch from the index so the
      // post-filter still has a chance of returning `effectiveLimit` results.
      // Over-fetch whenever ANY post-index filter is active. agentId
      // is dropped after the observation/memory is loaded (BM25 index
      // doesn't carry it), so without the over-fetch isolated-mode
      // queries return underfilled pages when same-agent matches
      // rank lower than cross-agent ones in the hybrid score.
      const filtering = !!(projectFilter || cwdFilter || filterAgentId)
      let fetchLimit = filtering ? Math.max(effectiveLimit * 10, 100) : Math.max(effectiveLimit * 4, effectiveLimit + 20)
      let hybridLimit = filtering ? fetchLimit : effectiveLimit
      // Hybrid results carry the observation the ranker already loaded,
      // so the load pass below doesn't refetch every record it just
      // enriched.
      let results: Array<{
        obsId: string
        sessionId: string
        score: number
        observation?: CompressedObservation
        layer?: SearchResultLayer
      }>
      const authorizeGraph: GraphObservationAuthorization = async (record, sessionId, read) => {
        if (filterAgentId !== undefined && record.agentId !== filterAgentId) return false
        const memoryProject = "content" in record ? record.project : undefined
        if (projectFilter && memoryProject !== undefined && memoryProject !== projectFilter) return false
        if (cwdFilter || (projectFilter && memoryProject === undefined)) {
          const session = await read<Session>(KV.sessions, sessionId)
          if (!session) return false
          if (cwdFilter && session.cwd !== cwdFilter) return false
          if (projectFilter && memoryProject === undefined && session.project !== projectFilter) return false
        }
        return true
      }
      // Resolve session -> project/cwd once per sessionId we touch.
      const sessionCache = new Map<string, Promise<Session | null>>()
      const loadSession = async (sessionId: string): Promise<Session | null> => {
        if (sessionCache.has(sessionId)) return sessionCache.get(sessionId)!
        const pending = kv.get<Session>(KV.sessions, sessionId).then((session) => session ?? null)
        sessionCache.set(sessionId, pending)
        return pending
      }

      const memoryProjectCache = new Map<string, string | null>()
      const loadMemoryProject = async (obsId: string): Promise<string | null> => {
        if (memoryProjectCache.has(obsId)) return memoryProjectCache.get(obsId)!
        const mem = await kv.get<Memory>(KV.memories, obsId)
        const proj = mem?.project ?? null
        memoryProjectCache.set(obsId, proj)
        return proj
      }

      const observationCache = new Map<string, Promise<{
        observation: CompressedObservation
        layer: SearchResultLayer
      } | null>>()
      const hybridRequest: HybridSearchRequest = {}
      let enriched: SearchResult[] = []
      let useHybridRanker = hybridRanker !== null
      while (true) {
        hybridRequest.candidateCount = undefined
        if (useHybridRanker && hybridRanker) {
          try {
            const hybrid = await hybridRanker(query, hybridLimit, targetLayer, authorizeGraph, hybridRequest)
            results = hybrid.map((r) => ({
              obsId: r.observation.id,
              sessionId: r.sessionId,
              score: r.combinedScore,
              observation: r.observation,
              layer: r.layer,
            }))
          } catch (err) {
            hybridRequest.candidateCount = undefined
            logger.warn("hybrid ranking failed", {
              error: err instanceof Error ? err.message : String(err),
            })
            if (enriched.length > 0) break
            useHybridRanker = false
            results = idx.search(query, fetchLimit, targetLayer)
          }
        } else {
          results = idx.search(query, fetchLimit, targetLayer)
        }

        enriched = []
        let batchSize = Math.min(10, effectiveLimit)
        for (let offset = 0; offset < Math.min(results.length, fetchLimit) && enriched.length < effectiveLimit;) {
          const batch = results.slice(offset, Math.min(offset + batchSize, fetchLimit))
          offset += batch.length
          const obsResults = await Promise.all(
            batch.map(async (r) => {
              const layer = r.layer ?? idx.layerOf(r.obsId) ?? getSearchResultLayer(r.obsId, r.sessionId)
              if (!matchesSearchLayer(r.obsId, r.sessionId, targetLayer, layer)) return null
              if (filtering) {
                const memoryProject = projectFilter && layer === "memory"
                  ? await loadMemoryProject(r.obsId)
                  : null
                if (projectFilter && memoryProject !== null && memoryProject !== projectFilter) return null
                const session = cwdFilter || (projectFilter && memoryProject === null)
                  ? await loadSession(r.sessionId)
                  : null
                if (projectFilter && memoryProject === null && !session) return null
                if (cwdFilter && layer === "observation" && !session) return null
                if (session) {
                  if (projectFilter && memoryProject === null && session.project !== projectFilter) return null
                  if (cwdFilter && session.cwd !== cwdFilter) return null
                }
              }

              const key = JSON.stringify([r.obsId, r.sessionId])
              let pending = observationCache.get(key)
              if (!pending) {
                pending = (async () => {
                  if (r.observation) return { observation: r.observation, layer: r.layer ?? idx.layerOf(r.obsId) ?? getSearchResultLayer(r.obsId, r.sessionId) }
                  const obs = await kv
                    .get<CompressedObservation>(KV.observations(r.sessionId), r.obsId)
                    .catch(() => null)
                  if (obs) return { observation: obs, layer: "observation" as const }
                  const mem = await kv
                    .get<Memory>(KV.memories, r.obsId)
                    .catch(() => null)
                  return mem && mem.isLatest !== false ? { observation: memoryToObservation(mem), layer: "memory" as const } : null
                })()
                observationCache.set(key, pending)
              }
              return pending
            })
          )
          for (let i = 0; i < batch.length; i++) {
            const resolved = obsResults[i]
            if (!resolved) continue
            const obs = resolved.observation
            if (!matchesSearchLayer(obs.id, obs.sessionId, targetLayer, resolved.layer)) continue
            if (filterAgentId !== undefined && obs.agentId !== filterAgentId) continue
            if (enriched.length >= effectiveLimit) break
            enriched.push({
              observation: withoutObservationSource(obs),
              layer: resolved.layer,
              score: batch[i].score,
              sessionId: batch[i].sessionId,
            })
          }
          batchSize = Math.min(10, Math.max(effectiveLimit - enriched.length, batchSize * 2))
        }
        const candidateLimit = useHybridRanker ? hybridLimit : fetchLimit
        if (enriched.length >= effectiveLimit || (hybridRequest.candidateCount ?? results.length) < candidateLimit || fetchLimit >= MAX_CANDIDATES) break
        fetchLimit = Math.min(fetchLimit * 2, MAX_CANDIDATES)
        hybridLimit = fetchLimit
      }

      const response = buildRecallResponse(enriched, format as RecallFormat, tokenBudget)
      void recordAccessBatch(
        kv,
        enriched.slice(0, response.results.length).map((result) => result.observation.id),
      )

      if (hybridRequest.graphSkipped) response.graph_skipped = true

      logger.info('Search completed', {
        query,
        results: response.results.length,
        ...(hybridRequest.graphSkipped && { graphSkipped: true }),
        hasProjectFilter: !!projectFilter,
        hasCwdFilter: !!cwdFilter,
      })
      return response
    }
  )
}
