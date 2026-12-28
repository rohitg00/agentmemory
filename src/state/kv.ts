import type { IIIClient } from 'iii-sdk'
import { isDeepStrictEqual } from 'node:util'
import { isKeyedLockHeld, withKeyedLock } from './keyed-mutex.js'
import { KV, type SingleFrameScope } from './schema.js'
import { decodeCursor, encodeCursor } from './list-query.js'
import { resolveGraphScope, notifyGraphGenerationChange } from './graph-generation.js'
import { ensureGraphConsistency, noteGraphSnapshotWrite } from './graph-consistency.js'
import { withGraphIndexMutation, withGraphSnapshotIndexBarrier, withGraphSnapshotUnknownMutation } from './graph-retrieval-index.js'

export type StateBackend = 'file' | 'redis'

export interface StateKVOptions {
  backend?: StateBackend
}

type UpdateOp = { type: string; path: string; value?: unknown }

type UpdateResult = { old_value: unknown; new_value: unknown; errors: unknown[] }

const LOCAL_UPDATE_OPS = new Set(['set', 'remove', 'merge'])
const UNSAFE_PATHS = new Set(['__proto__', 'constructor', 'prototype'])
const ORDER_FIELDS = ['createdAt', 'timestamp', 'startedAt', 'updatedAt'] as const

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function canApplyLocally(ops: UpdateOp[]): boolean {
  return ops.every(
    (op) =>
      LOCAL_UPDATE_OPS.has(op.type) &&
      typeof (op.path ?? '') === 'string' &&
      !UNSAFE_PATHS.has(op.path ?? '') &&
      (op.type !== 'merge' || isPlainObject(op.value)),
  )
}

export function applyUpdateOps(oldValue: unknown, ops: UpdateOp[]): unknown {
  let current: unknown =
    oldValue === null || oldValue === undefined ? {} : structuredClone(oldValue)
  for (const op of ops) {
    const path = op.path ?? ''
    if (op.type === 'set') {
      if (path === '') current = op.value ?? null
      else if (isPlainObject(current)) current[path] = op.value ?? null
    } else if (op.type === 'remove') {
      if (path === '') current = null
      else if (isPlainObject(current)) delete current[path]
    } else if (op.type === 'merge' && isPlainObject(op.value)) {
      if (path === '') {
        if (isPlainObject(current)) Object.assign(current, op.value)
      } else {
        const root: Record<string, unknown> = isPlainObject(current) ? current : {}
        const existing = root[path]
        const target = isPlainObject(existing) ? existing : {}
        Object.assign(target, op.value)
        root[path] = target
        current = root
      }
    }
  }
  return current
}

const MIN_ID_TIME = Date.UTC(2020, 0, 1)
const MAX_ID_TIME = Date.UTC(2100, 0, 1)

export function generatedIdTime(id: unknown): number | null {
  if (typeof id !== 'string') return null
  const parts = id.split('_')
  if (parts.length < 3) return null
  const segment = parts[parts.length - 2]!
  if (!/^[0-9a-z]{6,10}$/.test(segment)) return null
  const ms = parseInt(segment, 36)
  return ms >= MIN_ID_TIME && ms < MAX_ID_TIME ? ms : null
}

function orderKey(value: unknown): number {
  if (!isPlainObject(value)) return Number.POSITIVE_INFINITY
  const fromId = generatedIdTime(value.id)
  if (fromId !== null) return fromId
  for (const field of ORDER_FIELDS) {
    const raw = value[field]
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw
    if (typeof raw === 'string') {
      const parsed = Date.parse(raw)
      if (!Number.isNaN(parsed)) return parsed
    }
  }
  return Number.POSITIVE_INFINITY
}

function idKey(value: unknown): string {
  if (!isPlainObject(value)) return ''
  const id = value.id ?? value.key
  return typeof id === 'string' ? id : typeof id === 'number' ? String(id) : ''
}

export function insertionOrderKey(value: unknown): { at: number; id: string } {
  return { at: orderKey(value), id: idKey(value) }
}

export function compareInsertionOrder(
  a: ReturnType<typeof insertionOrderKey>,
  b: ReturnType<typeof insertionOrderKey>,
): number {
  if (a.at !== b.at) return a.at < b.at ? -1 : 1
  if (a.id === b.id) return 0
  return a.id < b.id ? -1 : 1
}

export function orderLikeInsertion<T>(values: T[]): T[] {
  return values
    .map((value) => ({ value, ...insertionOrderKey(value) }))
    .sort(compareInsertionOrder)
    .map((entry) => entry.value)
}

// In-memory adapters predate paging and do not cross the engine transport.
type ListOnlyStore = { iterate?: never; list<T>(scope: string): Promise<T[]> }

export async function* readPages<T>(
  kv: StateKV | ListOnlyStore, scope: string, options?: Parameters<StateKV['iterate']>[1],
): AsyncGenerator<T[]> {
  if (kv.iterate) yield* kv.iterate<T>(scope, options)
  else yield await kv.list<T>(scope)
}

export async function collectAll<T = unknown>(kv: StateKV, scope: string): Promise<T[]> {
  const out: T[] = []
  for await (const page of readPages<T>(kv, scope)) out.push(...page)
  if (kv.backend === 'redis') return orderLikeInsertion(out)
  return out
}

type SlotChangeListener = (scope: string, label: string, change: 'write' | 'delete', started: number) => void
type PendingSlot = { scope: string; value: unknown; visibleAt?: number }
const slotChangeListeners = new WeakMap<StateKV, { listener: SlotChangeListener; since: number }>()

export function observeSlotChanges(kv: StateKV, listener: SlotChangeListener): () => void {
  const observer = { listener, since: kv.slotWriteSequence }
  slotChangeListeners.set(kv, observer)
  return () => {
    if (slotChangeListeners.get(kv) === observer) slotChangeListeners.delete(kv)
  }
}

export class StateKV {
  readonly backend: StateBackend
  private memoryVersion = 0
  private memoryWrites = 0
  private inboxVersion = 0
  private inboxWrites = 0
  private graphVersion = 0
  private graphWrites = 0
  private slotSequence = 0
  private readonly pendingSlots = new Map<string, PendingSlot>()

  get slotWriteSequence(): number {
    return this.slotSequence
  }

  // A read can confirm a write before its RPC returns. Only the first such
  // observation counts, so undo capture cannot move it across a restore.
  private noteSlotRead(edit: PendingSlot, value: unknown): void {
    if (edit.visibleAt === undefined && isDeepStrictEqual(edit.value, value)) {
      edit.visibleAt = ++this.slotSequence
    }
  }

  private pendingSlotReads(scope: string) {
    if ((scope !== KV.slots && scope !== KV.globalSlots) || !this.pendingSlots.size) return
    return [...this.pendingSlots].filter(([, edit]) => edit.scope === scope && edit.visibleAt === undefined)
  }

  // An in-flight write can already be visible in the engine before its RPC returns.
  get memoryRevision(): number | undefined {
    return this.memoryWrites === 0 ? this.memoryVersion : undefined
  }

  // Only the file backend has a single writer. Even a lost acknowledgement
  // must invalidate the controller's view of all three capture queues.
  get captureInboxRevision(): number | undefined {
    return this.backend === 'file' && this.inboxWrites === 0 ? this.inboxVersion : undefined
  }

  // A missing or paused retrieval index has no revision that tracks graph writes.
  get graphRevision(): number | null {
    return this.graphWrites === 0 ? this.graphVersion : null
  }

  noteMemoryChange(): void {
    this.memoryVersion++
  }

  constructor(
    private sdk: IIIClient,
    options: StateKVOptions = {},
  ) {
    this.backend = options.backend ?? 'file'
  }

  async get<T = unknown>(scope: string, key: string): Promise<T | null> {
    scope = await resolveGraphScope(this, scope)
    await ensureGraphConsistency(this, scope)
    return this.rawGet<T>(scope, key)
  }

  private rawGet<T>(scope: string, key: string): Promise<T | null> {
    const edit = scope === KV.slots || scope === KV.globalSlots ? this.pendingSlots.get(key) : undefined
    const read = this.sdk.trigger<{ scope: string; key: string }, T | null>({
      function_id: 'state::get',
      payload: { scope, key },
    })
    if (edit?.scope !== scope) return read
    return read.then(value => {
      this.noteSlotRead(edit, value)
      return value
    })
  }

  private async mutate<T>(
    scope: string,
    key: string,
    operation: (resolvedScope: string) => Promise<T>,
    knownValue?: { value: unknown },
    change: 'write' | 'delete' = 'write',
  ): Promise<T> {
    scope = await resolveGraphScope(this, scope)
    await ensureGraphConsistency(this, scope)
    const write = async () => {
      noteGraphSnapshotWrite(this, scope, key)
      if (scope === KV.memories) this.memoryWrites++
      const inbox = scope === KV.captureInbox || scope === KV.captureCodexInbox || scope === KV.captureRecoveryInbox
      if (inbox) this.inboxWrites++
      const graphWrite = scope.startsWith('mem:graph:')
      if (graphWrite) this.graphWrites++
      // Undo can read a slot before the engine acknowledges its mutation.
      const edit: PendingSlot | undefined = (scope === KV.slots || scope === KV.globalSlots) && isKeyedLockHeld(`slot:${key}`)
        ? { scope, value: change === 'delete' ? null : knownValue?.value } : undefined
      const started = edit ? ++this.slotSequence : 0
      if (edit) this.pendingSlots.set(key, edit)
      try {
        const result = await operation(scope)
        if (edit) {
          const observer = slotChangeListeners.get(this)
          if (observer && (edit.visibleAt === undefined || edit.visibleAt > observer.since)) {
            observer.listener(scope, key, change, started)
          }
        }
        return result
      } finally {
        if (inbox) {
          this.inboxWrites--
          this.inboxVersion++
        }
        if (edit) this.pendingSlots.delete(key)
        if (scope === KV.memories) {
          this.memoryWrites--
          this.noteMemoryChange()
        }
        if (graphWrite) {
          this.graphWrites--
          this.graphVersion++
        }
        noteGraphSnapshotWrite(this, scope, key)
      }
    }
    const orderedWrite = () => this.backend === 'redis'
      ? withKeyedLock(`state-update:${scope}\u0000${key}`, write)
      : write()
    const result = await withGraphIndexMutation(this, scope, key, () =>
      knownValue
        ? withGraphSnapshotIndexBarrier(this, scope, key, knownValue.value, orderedWrite)
        : withGraphSnapshotUnknownMutation(this, scope, key, orderedWrite),
    )
    await notifyGraphGenerationChange(this, scope, key)
    return result
  }

  async set<T = unknown>(scope: string, key: string, value: T): Promise<T> {
    return this.mutate(scope, key, (resolvedScope) =>
      this.sdk.trigger<{ scope: string; key: string; value: T }, T>({
        function_id: 'state::set',
        payload: { scope: resolvedScope, key, value },
      }),
      { value },
    )
  }

  async update<T = unknown>(scope: string, key: string, ops: UpdateOp[]): Promise<T> {
    return this.mutate(scope, key, async (resolvedScope) => {
      if (this.backend === 'redis' && canApplyLocally(ops)) {
        const oldValue = await this.sdk.trigger<{ scope: string; key: string }, unknown>({
          function_id: 'state::get', payload: { scope: resolvedScope, key },
        })
        const newValue = applyUpdateOps(oldValue, ops)
        await this.sdk.trigger({ function_id: 'state::set', payload: { scope: resolvedScope, key, value: newValue } })
        const result: UpdateResult = { old_value: oldValue, new_value: newValue, errors: [] }
        return result as T
      }
      return this.sdk.trigger<{ scope: string; key: string; ops: UpdateOp[] }, T>({
        function_id: 'state::update',
        payload: { scope: resolvedScope, key, ops },
      })
    })
  }

  async delete(scope: string, key: string): Promise<void> {
    await this.mutate(scope, key, async (resolvedScope) => {
      await this.sdk.trigger<{ scope: string; key: string }, void>({
        function_id: 'state::delete',
        payload: { scope: resolvedScope, key },
      })
    }, undefined, 'delete')
  }

  list<T = unknown>(scope: SingleFrameScope): Promise<T[]> {
    return this.listFrame<T>(scope)
  }

  private async listFrame<T>(scope: string): Promise<T[]> {
    scope = await resolveGraphScope(this, scope)
    await ensureGraphConsistency(this, scope)
    const pending = this.pendingSlotReads(scope)
    const values = await this.sdk.trigger<{ scope: string }, T[]>({
      function_id: 'state::list',
      payload: { scope },
    })
    if (pending?.length && Array.isArray(values)) {
      const byLabel = new Map(values.map(value => [(value as { label?: string })?.label, value]))
      for (const [label, edit] of pending) this.noteSlotRead(edit, byLabel.get(label) ?? null)
    }
    if (this.backend !== 'redis' || !Array.isArray(values)) return values
    return orderLikeInsertion(values)
  }

  async listKeys(scope: string): Promise<string[]> {
    scope = await resolveGraphScope(this, scope)
    await ensureGraphConsistency(this, scope)
    return this.rawListKeys(scope)
  }

  async count(scope: string): Promise<number> {
    try {
      return (await this.listKeys(scope)).length
    } catch (error) {
      // Legacy engines without key listing still support value counts. A timeout
      // or oversized frame must not fan out into a larger request.
      const unsupported = error instanceof Error && (
        /\bFunction state::list_keys not found\b/i.test(error.message) ||
        /^(?:state::list_keys|key listing) (?:is )?(?:unsupported|unavailable)$/i.test(error.message)
      )
      if (!unsupported) throw error
      return (await this.listFrame(scope)).length
    }
  }

  private async rawListKeys(scope: string): Promise<string[]> {
    const pending = this.pendingSlotReads(scope)
    const result = await this.sdk.trigger<{ scope: string }, unknown>({
      function_id: 'state::list_keys',
      payload: { scope },
    })
    const keys = Array.isArray(result) ? result : (result as { keys?: unknown })?.keys
    if (!Array.isArray(keys) || !keys.every(key => typeof key === 'string')) {
      throw new Error('state::list_keys returned an unexpected shape')
    }
    // A key listing proves a deletion. Writes need the actual value from rawGet.
    if (pending?.length) {
      const present = new Set(keys)
      for (const [label, edit] of pending) {
        if (!present.has(label)) this.noteSlotRead(edit, null)
      }
    }
    return keys
  }

  async getMany<T = unknown>(
    scope: string,
    keys: string[],
    opts: { concurrency?: number } = {},
  ): Promise<Array<T | null>> {
    scope = await resolveGraphScope(this, scope)
    await ensureGraphConsistency(this, scope)
    const concurrency = Math.min(64, Math.max(1, Math.floor(opts.concurrency ?? 16)))
    return this.rawGetMany<T>(scope, keys, concurrency)
  }

  private async rawGetMany<T = unknown>(
    scope: string,
    keys: string[],
    concurrency: number,
  ): Promise<Array<T | null>> {
    const out: Array<T | null> = new Array(keys.length).fill(null)
    for (let start = 0; start < keys.length; start += concurrency) {
      const slice = keys.slice(start, start + concurrency)
      const values = await Promise.all(slice.map(key => this.rawGet<T>(scope, key)))
      for (let i = 0; i < slice.length; i++) out[start + i] = values[i] ?? null
    }
    return out
  }

  async *iterate<T = unknown>(
    scope: string,
    opts: { pageSize?: number; concurrency?: number } = {},
  ): AsyncGenerator<T[]> {
    const concurrency = Math.min(64, Math.max(1, Math.floor(opts.concurrency ?? 16)))
    const pageSize = Math.min(1000, Math.max(1, Math.floor(opts.pageSize ?? 200)))
    scope = await resolveGraphScope(this, scope)
    await ensureGraphConsistency(this, scope)
    const keys = await this.rawListKeys(scope)
    for (let start = 0; start < keys.length; start += pageSize) {
      const values = await this.rawGetMany<T>(scope, keys.slice(start, start + pageSize), concurrency)
      let page = values.filter((value): value is T => value !== null && value !== undefined)
      if (this.backend === 'redis') page = orderLikeInsertion(page)
      if (page.length) yield page
    }
  }

  async listPage<T = unknown>(
    scope: string,
    opts: { limit: number; cursor?: string; order?: 'desc' | 'asc' },
  ): Promise<{ items: T[]; nextCursor?: string; total: number }> {
    const limit = Math.max(1, Math.floor(opts.limit))
    const direction = opts.order === 'asc' ? 1 : -1
    scope = await resolveGraphScope(this, scope)
    await ensureGraphConsistency(this, scope)
    const keys = await this.rawListKeys(scope)
    const ranked = keys.map((key) => ({ key, at: generatedIdTime(key) }))
    const rank = (entry: { key: string; at: number | null }) =>
      entry.at === null ? Number.NEGATIVE_INFINITY : entry.at
    const compare = (a: { key: string; at: number | null }, b: { key: string; at: number | null }) => {
      if (rank(a) !== rank(b)) return (rank(a) - rank(b)) * direction
      return (a.key < b.key ? -1 : a.key > b.key ? 1 : 0) * direction
    }
    ranked.sort(compare)
    const position = decodeCursor(opts.cursor)
    let start = 0
    if (position?.key) {
      const at = generatedIdTime(position.key)
      start = ranked.findIndex((entry) => compare(entry, { key: position.key!, at }) > 0)
      if (start < 0) start = ranked.length
    }
    const pageKeys = ranked.slice(start, start + limit).map((entry) => entry.key)
    const values = await this.rawGetMany<T>(scope, pageKeys, 16)
    const items = values.filter((value): value is T => value !== null && value !== undefined)
    const hasMore = start + pageKeys.length < ranked.length
    return {
      items,
      total: ranked.length,
      ...(hasMore && pageKeys.length
        ? { nextCursor: encodeCursor({ key: pageKeys[pageKeys.length - 1]! }) }
        : {}),
    }
  }

  async listGroups(): Promise<string[]> {
    const result = await this.sdk.trigger<Record<string, never>, { groups?: unknown } | null>({
      function_id: 'state::list_groups',
      payload: {},
    })
    const groups = result?.groups
    if (!Array.isArray(groups) || !groups.every((group) => typeof group === 'string')) {
      throw new Error('state::list_groups returned an unexpected shape')
    }
    return groups
  }
}
