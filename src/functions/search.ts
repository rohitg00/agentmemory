import { stableStringify } from "../capture/event-id.js";
import type { IIIClient } from 'iii-sdk'
import { readTurnText } from "./observation-source.js";
import type { GraphObservationAuthorization } from "./graph-retrieval.js";
import type { HybridSearchRequest } from "../state/hybrid-search.js";
import type { IndexPersistenceStatus } from "../state/index-persistence.js";
import type { CompressedObservation, Memory, SearchResult, Session } from '../types.js'
import { KV } from '../state/schema.js'
import { inTimeRange, parseIso } from '../state/list-query.js'
import { indexObservationSession } from '../state/obs-index.js'
import { StateKV, collectAll } from '../state/kv.js'
import { getSearchResultLayer, isSearchLayer, matchesSearchLayer, type SearchLayer, type SearchResultLayer } from "../state/search-layer.js";
import { SearchIndex, type SearchIndexRevision } from '../state/search-index.js'
import { VectorIndex } from '../state/vector-index.js'
import type { EmbeddingProvider } from '../types.js'
import { embedIndexBatch } from '../providers/embedding/index.js'
import { memoryToObservation, observationEmbedText, supersededAt, supersededButLatest } from '../state/memory-utils.js'
import { LINK_WINDOW, memoryQuestion, rankLinkedMemories } from "./linked-memories.js";
import { buildRecallResponse, MAX_RECALL_LIMIT, type RecallFormat } from "./recall-response.js";
import { buildEvidenceResponse, EVIDENCE_BUDGET_ERROR, invalidEvidenceBudget } from "./recall-evidence.js";
import { recordAccessBatch } from './access-tracker.js'
import { logger } from "../logger.js";
import { capAgentId, safeAgentId, sliceUtf16Safe } from "../utils/utf16.js";
import { withoutObservationSource } from "./observation-source.js";
import { afterKeyedLock, withKeyedLocks, withReentrantKeyedLock } from "../state/keyed-mutex.js";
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
let vectorsOffReason: string | null = null
export function getVectorsOffReason(): string | null {
  return vectorsOffReason
}
// Runs like a server without an embedding provider: search uses keywords and the
// saved vectors stay untouched. Deletions are journaled for when they return.
export function turnVectorsOff(reason: string): void {
  vectorsOffReason = reason
  setVectorIndex(null)
  setEmbeddingProvider(null)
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

export function describeEmbeddingProvider(): string {
  const active = getEmbeddingProvider()
  return active ? `${active.name} (${active.dimensions} dims)` : "none"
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
  if (!vectorIndex?.has(id)) indexPersistence?.removeWhileDisabled?.(id);
  vectorIndex?.remove(id);
}

// Persistence sync hook. Without this, index removals only live in
// memory; a crash/SIGKILL before graceful shutdown reloads a stale
// snapshot at boot and the deleted entry resurrects in the index.
// Wired by src/index.ts after IndexPersistence is constructed; no-op
// until then so unit tests that exercise the delete paths in
// isolation don't need to wire persistence.
type IndexPersistenceHook = {
  removeWhileDisabled?: (id: string) => void;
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
  return sliceUtf16Safe(text, EMBED_MAX_CHARS)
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
      getSearchIndex().add(memoryToObservation(current), "memory", current.project)
      scheduleIndexSave()
    } catch (err) {
      logger.warn("Failed to index memory into BM25", {
        memId: memory.id,
        error: err instanceof Error ? err.message : String(err),
      })
    }
    return current
  })
  if (!snapshot) return
  const sessionId = snapshot.sessionIds?.[0] ?? "memory"
  await vectorIndexAddGuarded(
    memory.id,
    sessionId,
    observationEmbedText({ title: snapshot.title, narrative: snapshot.content, concepts: snapshot.concepts }),
    { kind: "memory", logId: memory.id },
    (embedding, isCurrent) => withKeyedLocks(locks, async () => {
      const current = await kv.get<Memory>(KV.memories, memory.id).catch(() => null)
      if (!isCurrent() || !current || current.isLatest === false || current.updatedAt !== snapshot.updatedAt) return false
      vectorIndex?.add(memory.id, sessionId, embedding)
      scheduleIndexSave()
      return true
    }),
  )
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
  const vectorIsCurrent = vi.watchEntry(id)
  const isCurrent = () => vectorIndex === vi && currentEmbeddingProvider === ep &&
    revision.isCurrent() && vectorIsCurrent()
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

// The private CUDA worker joins after the daemon starts. Share one bounded
// wait budget across the background backlog, never query or live-write calls.
const CUDA_BACKFILL_WAITS_MS = [1000, 2000, 4000, 8000, 15000, 30000, 30000, 30000]
type CudaBackfillRetry = { attempts: number; exhausted: boolean }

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
  cudaRetry?: CudaBackfillRetry,
): Promise<{ ok: number; fail: number; skipped: number }> {
  const vi = vectorIndex
  const ep = currentEmbeddingProvider
  if (!vi || !ep || items.length === 0) return { ok: 0, fail: 0, skipped: 0 }
  const keyword = getSearchIndex()
  const guarded = items.map((item) => ({
    item, revision: item.revision ?? keyword.watchRevision(item.id), vectorIsCurrent: vi.watchEntry(item.id),
  }))
  const isCurrent = (job: typeof guarded[number]) => vectorIndex === vi && currentEmbeddingProvider === ep &&
    job.revision.isCurrent() && job.vectorIsCurrent()
  try {
    let active = guarded.filter(isCurrent)
    const failedBatch = () => {
      const fail = active.filter(isCurrent).length
      return { ok: 0, fail, skipped: items.length - fail }
    }

    let batch
    for (;;) {
      if (!active.length) return { ok: 0, fail: 0, skipped: items.length }
      try {
        batch = await embedIndexBatch(vi, ep, active.map(({ item }) => clipEmbedInput(item.text)))
        break
      } catch (err) {
        if (cudaRetry && isWorkerNotReadyError(err)) {
          const wait = CUDA_BACKFILL_WAITS_MS[cudaRetry.attempts++]
          if (wait !== undefined) {
            if (cudaRetry.attempts === 1) logger.info("Waiting for CUDA worker registration before resuming vector backfill")
            await new Promise<void>(resolve => setTimeout(resolve, wait).unref?.())
            active = active.filter(isCurrent)
            continue
          }
          cudaRetry.exhausted = true
        }
        logger.warn("vector-index add batch: embed failed — skipping batch", {
          batchSize: active.length,
          provider: ep.name,
          error: err instanceof Error ? err.message : String(err),
        })
        return failedBatch()
      }
    }
    let skipped = items.length - active.length
    const { embeddings, add } = batch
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
        add(item.id, item.sessionId, embedding)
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

// Called only for a live generation whose publication could not be verified.
export async function repairRetainedIndex(kv: StateKV, obs: CompressedObservation, lock = `obs:${obs.sessionId}`) {
  const idx = getSearchIndex()
  idx.remove(obs.id)
  vectorIndexRemove(obs.id)
  await indexObservationSession(kv, obs.id, obs.sessionId)
  if (!await indexRetained(idx, kv, obs)) throw new Error("Retained turn changed during recovery")
  scheduleIndexSave()

  if (!vectorIndex || !currentEmbeddingProvider) return
  const revision = idx.watchRevision(obs.id)
  const embed = async () => {
    try {
      if (!revision.isCurrent()) return
      await vectorIndexAddGuarded(obs.id, obs.sessionId, observationEmbedText(obs), { kind: "observation", logId: obs.id })
    } finally {
      revision.release()
    }
  }
  if (!afterKeyedLock(lock, embed)) await embed()
}

async function indexRetained(idx: SearchIndex, kv: StateKV, obs: CompressedObservation) {
  // Check storage after the page reads. Deletion can precede both the
  // revision lease and removal from the in-memory index.
  const lease = idx.watchRevision(obs.id)
  try {
    const result = await readTurnText(kv, obs).then(text => ({ text }), error => ({ error }))
    const live = await kv.get<CompressedObservation>(KV.observations(obs.sessionId), obs.id)
    if (!lease.isCurrent() || !live?.turnText || stableStringify(live) !== stableStringify(obs)) return false
    if ("error" in result) throw result.error
    idx.add(obs, "observation", undefined, result.text)
    return true
  } finally {
    lease.release()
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
  observations: CompressedObservation[],
  memories: Memory[],
  kv?: StateKV,
): Promise<number> {
  const idx = getSearchIndex()
  const vectorEnabled = Boolean(vectorIndex && currentEmbeddingProvider)
  const batchSize = getRebuildEmbedBatchSize()
  const revisions = new Map<Memory | CompressedObservation, SearchIndexRevision>()
  let count = 0
  let retainedFailure: { error: unknown } | undefined
  for (const memory of memories) {
    if (memory.isLatest === false || !memory.title || !memory.content) continue
    idx.add(memoryToObservation(memory), "memory", memory.project)
    if (vectorEnabled) revisions.set(memory, idx.watchRevision(memory.id))
    count++
  }
  for (const obs of observations) {
    if (!obs.title || !obs.narrative) continue
    if (obs.turnText && !kv) continue
    if (obs.turnText && kv) {
      try {
        if (!await indexRetained(idx, kv, obs)) continue
      } catch (error) {
        // Finish healthy rows and their vectors before reporting a broken page.
        retainedFailure ??= { error }
        continue
      }
    } else idx.add(obs)
    if (vectorEnabled) revisions.set(obs, idx.watchRevision(obs.id))
    count++
  }
  if (count > 0) scheduleIndexSave()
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
    for (const memory of memories) {
      const revision = revisions.get(memory)
      if (!revision?.isCurrent()) continue
      await enqueue({
        id: memory.id, revision,
        sessionId: memory.sessionIds?.[0] ?? 'memory',
        text: observationEmbedText({ title: memory.title, narrative: memory.content, concepts: memory.concepts }),
        context: { kind: "memory", logId: memory.id },
      })
    }
    for (const obs of observations) {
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
  if (retainedFailure) throw retainedFailure.error
  return count
}

export async function findUnindexedObservations(
  kv: StateKV,
): Promise<{ sessions: number; missing: CompressedObservation[] }> {
  const idx = getSearchIndex()
  const sessions = await kv.list<Session>(KV.sessions)
  const indexed = idx.observationCountsBySession()
  const missing: CompressedObservation[] = []
  for (const session of sessions) {
    const known = session.observationCount ?? 0
    if (known > 0 && known <= (indexed.get(session.id) ?? 0)) continue
    const observations = await kv.list<CompressedObservation>(KV.observations(session.id))
    for (const obs of observations) {
      if (!obs.title || !obs.narrative || idx.has(obs.id)) continue
      missing.push(obs)
    }
  }
  return { sessions: sessions.length, missing }
}

export async function reconcileIndex(kv: StateKV): Promise<number> {
  const idx = getSearchIndex()
  const { missing } = await findUnindexedObservations(kv)
  const stillMissing = missing.filter((obs) => !idx.has(obs.id))
  if (stillMissing.length === 0) return 0
  return indexRecords(stillMissing, [], kv)
}

export async function rebuildIndex(kv: StateKV): Promise<number> {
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

  const sessions = await kv.list<Session>(KV.sessions)
  const failedSessions = new Set<string>()
  // Index each session chunk as it loads instead of accumulating every
  // observation first, so peak memory stays bounded to one chunk.
  let indexed = 0
  for (let batch = 0; batch < sessions.length; batch += 10) {
    const chunk = sessions.slice(batch, batch + 10)
    const results = await Promise.all(
      chunk.map(async (s) => {
        try {
          return await kv.list<CompressedObservation>(KV.observations(s.id))
        } catch {
          failedSessions.add(s.id)
          return [] as CompressedObservation[]
        }
      })
    )
    const chunkObs = results.flat()
    if (chunkObs.length > 0) {
      indexed += await indexRecords(chunkObs, [], kv)
    }
  }
  if (failedSessions.size > 0) {
    logger.warn('rebuildIndex: failed to load observations for sessions', { failedSessions: [...failedSessions] })
  }

  indexed += await indexRecords([], memories)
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

function isWorkerNotReadyError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code
  if (code === "function_not_found" || code === "invocation_timeout" || code === "timeout" || code === "ECONNRESET" || code === "ECONNREFUSED" || code === "EPIPE") return true
  const message = err instanceof Error ? err.message : String(err)
  return /function_not_found|Function (?:state::\w+|mem::embed::cuda) not found|timed out|timeout|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EPIPE|socket hang up|connection (?:closed|reset)/i.test(message)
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
      if (!isWorkerNotReadyError(err)) break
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
    return await runKeywordRebuild(kv, vectorBackfillSince)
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

function setAsideInterruptedSupersedes(kv: StateKV, memories: Memory[]): Set<string> {
  const interrupted = supersededButLatest(memories)
  const ids = new Set(interrupted.map((pair) => pair.id))
  for (const id of ids) unindexMemory(id)
  if (interrupted.length > 0) void demoteInterruptedSupersedes(kv, interrupted)
  return ids
}

async function runKeywordRebuild(
  kv: StateKV,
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
  const sessions = await listWithRetry<Session>(kv, KV.sessions, 'rebuildKeywordIndex: sessions', listDeadline)
  if (memories === null) {
    bm25RebuildIncomplete = true
    keywordRetry.memories = true
  } else {
    memoriesLoaded = true
    const interruptedIds = setAsideInterruptedSupersedes(kv, memories)
    for (const memory of memories) {
      if (memory.isLatest === false || interruptedIds.has(memory.id)) continue
      if (!memory.title || !memory.content) continue
      idx.add(memoryToObservation(memory), "memory", memory.project)
      consider(memory.id, memory.sessionIds?.[0] ?? 'memory', observationEmbedText({ title: memory.title, narrative: memory.content, concepts: memory.concepts }), memory.createdAt, "memory")
      documents++
    }
  }

  if (sessions === null) {
    bm25RebuildIncomplete = true
    keywordRetry.sessionList = true
    if (memoriesLoaded) memoryIndexReady = true
    scheduleKeywordRetry(kv)
    return { documents, vectorJobs, fullBackfillPending, historicalVectorGaps }
  }
  const failedSessions = new Set<string>()
  for (let batch = 0; batch < sessions.length; batch += 10) {
    const chunk = sessions.slice(batch, batch + 10)
    const results = await Promise.all(
      chunk.map(async (s) => {
        try {
          return await kv.list<CompressedObservation>(KV.observations(s.id))
        } catch {
          failedSessions.add(s.id)
          return [] as CompressedObservation[]
        }
      })
    )
    for (const obs of results.flat()) {
      if (!obs.title || !obs.narrative || idx.has(obs.id)) continue
      if (obs.turnText) {
        try {
          if (!await indexRetained(idx, kv, obs)) continue
        } catch {
          failedSessions.add(obs.sessionId)
          continue
        }
      } else {
        idx.add(obs)
      }
      if (backfillEligible && vi?.captureVectors?.restore(vi, obs, currentEmbeddingProvider)) scheduleIndexSave()
      consider(obs.id, obs.sessionId, observationEmbedText(obs), obs.timestamp, "observation")
      documents++
    }
  }
  if (failedSessions.size > 0) {
    bm25RebuildIncomplete = true
    for (const id of failedSessions) keywordRetry.sessions.add(id)
    logger.warn('rebuildKeywordIndex: failed to load observations for sessions', { failedSessions: [...failedSessions] })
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
    void retryKeywordRebuild(kv, generation)
  }, wait)
  keywordRetry.timer.unref?.()
}

async function listSessionObservations(kv: StateKV, scope: ReturnType<typeof KV.observations>, pageSize: number): Promise<CompressedObservation[]> {
  if (typeof kv.iterate !== 'function') return kv.list<CompressedObservation>(scope)
  const out: CompressedObservation[] = []
  for await (const page of kv.iterate<CompressedObservation>(scope, { pageSize })) out.push(...page)
  return out
}

async function retryKeywordRebuild(kv: StateKV, generation: number): Promise<void> {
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
        const interruptedIds = setAsideInterruptedSupersedes(kv, memories)
        for (const memory of memories) {
          if (memory.isLatest === false || interruptedIds.has(memory.id)) continue
          if (!memory.title || !memory.content || idx.has(memory.id)) continue
          idx.add(memoryToObservation(memory), "memory", memory.project)
          added++
        }
        keywordRetry.memories = false
        memoryIndexReady = true
      }
    }
    if (keywordRetry.sessionList) {
      const sessions = await collectAll<Session>(kv, KV.sessions).catch(() => null)
      if (!current()) return
      if (sessions) {
        for (const session of sessions) keywordRetry.sessions.add(session.id)
        keywordRetry.sessionList = false
      }
    }
    const pending = [...keywordRetry.sessions]
    for (let batch = 0; batch < pending.length; batch += KEYWORD_RETRY_CONCURRENCY) {
      const chunk = pending.slice(batch, batch + KEYWORD_RETRY_CONCURRENCY)
      const results = await Promise.all(chunk.map((id) =>
        listSessionObservations(kv, KV.observations(id), pageSize).catch(() => null)))
      if (!current()) return
      for (let i = 0; i < chunk.length; i++) {
        const observations = results[i]
        if (!observations) continue
        let failed = false
        for (const obs of observations) {
          if (!obs.title || !obs.narrative || idx.has(obs.id)) continue
          if (obs.turnText) {
            try {
              const indexed = await indexRetained(idx, kv, obs)
              if (!current()) return
              if (!indexed) continue
            } catch {
              if (!current()) return
              failed = true
              continue
            }
          } else idx.add(obs)
          added++
        }
        if (!current()) return
        if (!failed) keywordRetry.sessions.delete(chunk[i])
      }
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
  cudaRetry?: CudaBackfillRetry,
): Promise<{ ok: number; fail: number; skipped: number }> {
  // Keep each retry within one worker request, even with larger rebuild batches.
  const batchSize = cudaRetry ? Math.min(32, getRebuildEmbedBatchSize()) : getRebuildEmbedBatchSize()
  const initialVector = vectorIndex
  const initialProvider = currentEmbeddingProvider
  let ok = 0
  let fail = 0
  let skipped = 0
  let batchesSinceSave = 0
  setPendingVectorBackfillCount(remainingAfter + jobs.length)
  for (let offset = 0; offset < jobs.length; offset += batchSize) {
    if (vectorIndex !== initialVector || currentEmbeddingProvider !== initialProvider) break
    const result = await vectorIndexAddBatchGuarded(jobs.slice(offset, offset + batchSize), cudaRetry)
    ok += result.ok
    fail += result.fail
    skipped += result.skipped
    setPendingVectorBackfillCount(remainingAfter + fail + jobs.length - Math.min(jobs.length, offset + batchSize))
    if (cudaRetry?.exhausted) break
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
  const cudaRetry = initialProvider?.name === "cuda" ? { attempts: 0, exhausted: false } : undefined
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
    const result = await embedBackfillJobs(batch, after, cudaRetry)
    added += result.ok
    failed += result.fail
    if (replaced() || cudaRetry?.exhausted) return interrupted()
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

export function parseExcludeObservationIds(value: unknown): { ids?: string[] } | { error: string } {
  if (value === undefined) return {}
  if (!Array.isArray(value)) {
    return { error: "excludeObservationIds must be an array of non-empty strings" }
  }
  const seen = new Set<string>()
  const ids: string[] = []
  for (const entry of value) {
    if (typeof entry !== "string" || !entry.trim()) {
      return { error: "excludeObservationIds must be an array of non-empty strings" }
    }
    const trimmed = entry.trim()
    if (!seen.has(trimmed)) {
      seen.add(trimmed)
      ids.push(trimmed)
    }
  }
  return { ids }
}

export function parseCreatedBefore(value: unknown): { iso?: string; ms?: number } | { error: string } {
  if (value === undefined) return {}
  if (typeof value !== "string") {
    return { error: "createdBefore must be an ISO 8601 timestamp" }
  }
  const trimmed = value.trim()
  const ms = parseIso(trimmed)
  if (Number.isNaN(ms)) {
    return { error: "createdBefore must be an ISO 8601 timestamp" }
  }
  return { iso: trimmed, ms }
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
      excludeObservationIds?: string[]
      createdBefore?: string
      rerankDeadline?: number
      rerankDeadlineIsHard?: boolean
      suppressAccessTracking?: boolean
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
      const MAX_CANDIDATES = 1000
      let effectiveLimit = 20
      if (data.limit !== undefined) {
        if (!Number.isInteger(data.limit) || data.limit < 1) {
          throw new Error('mem::search: limit must be a positive integer')
        }
        effectiveLimit = Math.min(data.limit, MAX_RECALL_LIMIT)
      }
      const projectFilter = typeof data.project === 'string' && data.project.trim().length > 0 ? data.project.trim() : undefined
      const cwdFilter = typeof data.cwd === 'string' && data.cwd.trim().length > 0 ? data.cwd.trim() : undefined
      const isolated = isAgentScopeIsolated();
      const explicitAgentId =
        typeof data.agentId === "string" && data.agentId.trim().length > 0
          ? safeAgentId(data.agentId.trim())
          : undefined;
      const wildcardAgent = explicitAgentId === "*";
      const envAgentId = isolated ? getAgentId() : undefined;
      const callerAgentId =
        !isolated && typeof data.callerAgentId === "string" && data.callerAgentId.trim().length > 0
          ? capAgentId(data.callerAgentId)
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
      if (!['full', 'compact', 'narrative', 'evidence'].includes(format)) {
        throw new Error("mem::search: format must be one of 'full', 'compact', 'narrative', or 'evidence'")
      }
      let tokenBudget: number | undefined
      if (data.token_budget !== undefined) {
        if (!Number.isInteger(data.token_budget) || data.token_budget < 1) {
          throw new Error('mem::search: token_budget must be a positive integer')
        }
        tokenBudget = data.token_budget
      }
      if (format === "evidence" && invalidEvidenceBudget(tokenBudget)) throw new Error(EVIDENCE_BUDGET_ERROR)
      const parsedExclude = parseExcludeObservationIds(data.excludeObservationIds)
      if ("error" in parsedExclude) throw new Error(`mem::search: ${parsedExclude.error}`)
      const excludeSet = parsedExclude.ids && parsedExclude.ids.length > 0 ? new Set(parsedExclude.ids) : undefined
      const parsedCutoff = parseCreatedBefore(data.createdBefore)
      if ("error" in parsedCutoff) throw new Error(`mem::search: ${parsedCutoff.error}`)
      const createdBeforeMs = parsedCutoff.ms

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

      // Legacy entries and session-derived scopes still need post-ranking checks.
      const scopeAccepts = idx.scopeFilter(projectFilter, filterAgentId)
      const accepts =
        scopeAccepts || excludeSet || createdBeforeMs !== undefined
          ? (id: string): boolean => {
              if (excludeSet?.has(id)) return false
              if (scopeAccepts && !scopeAccepts(id)) return false
              if (createdBeforeMs !== undefined) {
                const ts = idx.timestampOf(id)
                if (ts !== undefined && !inTimeRange(ts, undefined, createdBeforeMs)) return false
              }
              return true
            }
          : undefined
      const filtering = !!(projectFilter || cwdFilter || filterAgentId || excludeSet || createdBeforeMs !== undefined)
      let fetchLimit = filtering ? Math.max(effectiveLimit * 10, 100) : Math.max(effectiveLimit * 4, effectiveLimit + 20)
      const question = targetLayer === "memory" && effectiveLimit > 1 && !currentEmbeddingProvider && process.env.RERANK_ENABLED !== "true"
        ? memoryQuestion(query)
        : undefined
      const window = question ? Math.max(effectiveLimit, LINK_WINDOW) : effectiveLimit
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
        if (excludeSet?.has(record.id)) return false
        if (createdBeforeMs !== undefined) {
          const ts = "timestamp" in record ? record.timestamp : record.createdAt
          if (!inTimeRange(ts, undefined, createdBeforeMs)) return false
        }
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
      const hybridRequest: HybridSearchRequest = {
        accepts,
        ...(projectFilter ? { project: projectFilter } : {}),
        ...(typeof data.rerankDeadline === "number" && Number.isFinite(data.rerankDeadline)
          ? { rerankDeadline: data.rerankDeadline, rerankDeadlineIsHard: data.rerankDeadlineIsHard === true }
          : {}),
      }
      if (window > hybridLimit) hybridRequest.candidateWindow = window
      let enriched: SearchResult[] = []
      let useHybridRanker = hybridRanker !== null
      const searchKeyword = () => hybridRequest.literalFallback
        ? idx.searchLiteralFallback(query, fetchLimit, targetLayer, accepts)
        : idx.search(query, fetchLimit, targetLayer, accepts)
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
            results = searchKeyword()
          }
        } else {
          results = searchKeyword()
        }

        enriched = []
        let batchSize = Math.min(10, window)
        for (let offset = 0; offset < Math.min(results.length, fetchLimit) && enriched.length < window;) {
          const batch = results.slice(offset, Math.min(offset + batchSize, fetchLimit))
          offset += batch.length
          const obsResults = await Promise.all(
            batch.map(async (r) => {
              if (excludeSet?.has(r.obsId)) return null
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
            if (excludeSet?.has(obs.id)) continue
            if (createdBeforeMs !== undefined && !inTimeRange(obs.timestamp, undefined, createdBeforeMs)) continue
            if (filterAgentId !== undefined && obs.agentId !== filterAgentId) continue
            if (enriched.length >= window) break
            enriched.push({
              observation: withoutObservationSource(obs),
              layer: resolved.layer,
              score: batch[i].score,
              sessionId: batch[i].sessionId,
            })
          }
          batchSize = Math.min(10, Math.max(window - enriched.length, batchSize * 2))
        }
        const candidateLimit = useHybridRanker ? hybridLimit : fetchLimit
        if (enriched.length >= effectiveLimit || (hybridRequest.candidateCount ?? results.length) < candidateLimit || fetchLimit >= MAX_CANDIDATES) {
          if (!filtering || enriched.length > 0 || !idx.canSearchLiteralFallback(query)) break
          if (!hybridRequest.literalFallback) {
            hybridRequest.literalFallback = true
          } else if (useHybridRanker && (hybridRequest.candidateCount ?? results.length) >= candidateLimit) {
            // Vector-only matches can displace a local literal result before scope checks.
            useHybridRanker = false
          } else break
          continue
        }
        fetchLimit = Math.min(fetchLimit * 2, MAX_CANDIDATES)
        hybridLimit = fetchLimit
      }

      if (question) enriched = rankLinkedMemories(question, enriched).slice(0, effectiveLimit)
      if (format === "evidence") {
        const packet = await buildEvidenceResponse(enriched, query, tokenBudget, hybridRequest.graphSkipped, undefined, data.limit)
        if (!data.suppressAccessTracking) void recordAccessBatch(kv, packet.evidence.map(([source]) => typeof source === "string" ? source : source.obsId))
        return packet
      }
      const response = buildRecallResponse(enriched, format as RecallFormat, tokenBudget, query, data.limit)
      if (!data.suppressAccessTracking) void recordAccessBatch(
        kv,
        enriched.slice(0, response.results.length).map((result) => result.observation.id),
      )

      if (hybridRequest.graphSkipped) response.graph_skipped = true

      logger.info('Search completed', {
        queryLength: query.length,
        results: response.results.length,
        ...(hybridRequest.graphSkipped && { graphSkipped: true }),
        hasProjectFilter: !!projectFilter,
        hasCwdFilter: !!cwdFilter,
      })
      return response
    }
  )
}
