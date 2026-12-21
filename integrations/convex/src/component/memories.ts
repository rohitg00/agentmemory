import { v, type Infer } from "convex/values";
import { internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import {
  internalAction,
  internalMutation,
  internalQuery,
  mutation,
  query,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server.js";
import {
  LIST_BYTES,
  MAX_COUNT,
  MAX_FORGET_ATTEMPTS,
  MAX_LIST_LIMIT,
  MAX_SAVE_ATTEMPTS,
  RECEIPT_MS,
  STALL_AFTER_MS,
  SWEEP_BATCH,
  SWEEP_BYTES,
  TOMBSTONE_MS,
  backoffMs,
} from "./limits.js";
import { nextPage } from "./paging.js";
import { UNREADABLE, Unanswered, explain, gone, isRecord, retryable, workspace, type Reply } from "./provider.js";
import { assertMessages, assertOptions, scopeArgs, scopeKey, target } from "./scope.js";
import { vDeletionStatus, vDocument, vMessage, type Document } from "./validators.js";

type Memory = Doc<"memories">;

const VISIBLE = ["pending", "saved", "failed"] as const;
const HIDDEN = ["deleting", "deleteFailed"] as const;

function isVisible(doc: Memory): boolean {
  return doc.status === "pending" || doc.status === "saved" || doc.status === "failed";
}

async function toDocument(ctx: QueryCtx, doc: Memory): Promise<Document> {
  const payload = await ctx.db.get(doc.payload);
  return {
    documentId: doc._id,
    namespace: doc.namespace,
    status: doc.status as Document["status"],
    messages: payload?.messages ?? [],
    session: doc.session,
    summary: payload?.summary,
    remoteId: doc.remoteId,
    error: doc.error,
    attempts: doc.attempts,
    createdAt: doc._creationTime,
    savedAt: doc.savedAt,
  };
}

// A document is only ever read through its scope, so an ID from another
// namespace finds nothing. A namespace that is being emptied shows none of
// its documents, also those the sweep has not reached yet.
async function find(ctx: QueryCtx, scope: string, documentId: string): Promise<Memory | null> {
  if (await purgeOf(ctx, scope)) return null;
  const id = ctx.db.normalizeId("memories", documentId);
  const doc = id && (await ctx.db.get(id));
  return doc && doc.scope === scope ? doc : null;
}

type Created = { before?: number; at?: number };

// Lists, counts and sweeps read through one status. Documents that are being
// deleted are then never read by a list or a count, however many wait.
function byStatus(ctx: QueryCtx, scope: string, status: Memory["status"], session?: string, created: Created = {}) {
  if (session === undefined) {
    return ctx.db.query("memories").withIndex("by_scope_status", (q) => {
      const rows = q.eq("scope", scope).eq("status", status);
      if (created.at !== undefined) return rows.eq("_creationTime", created.at);
      return created.before === undefined ? rows : rows.lt("_creationTime", created.before);
    });
  }
  return ctx.db.query("memories").withIndex("by_scope_session_status", (q) => {
    const rows = q.eq("scope", scope).eq("session", session).eq("status", status);
    if (created.at !== undefined) return rows.eq("_creationTime", created.at);
    return created.before === undefined ? rows : rows.lt("_creationTime", created.before);
  });
}

// The newest documents of one status. The index orders equal creation times
// in its own way, so a full result takes the whole tie at its end. The page
// can then order that tie by document ID.
async function newest(
  ctx: QueryCtx,
  scope: string,
  status: Memory["status"],
  session: string | undefined,
  before: number | undefined,
  limit: number,
): Promise<Memory[]> {
  const rows = await byStatus(ctx, scope, status, session, { before }).order("desc").take(limit);
  const edge = rows.at(-1)?._creationTime;
  if (rows.length < limit || edge === undefined) return rows;
  const tied = await byStatus(ctx, scope, status, session, { at: edge }).collect();
  return [...rows.filter((row) => row._creationTime !== edge), ...tied];
}

function purgeOf(ctx: QueryCtx, scope: string) {
  return ctx.db
    .query("purges")
    .withIndex("by_scope", (q) => q.eq("scope", scope))
    .first();
}

function positive(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 1) throw new Error(label + " must be a positive whole number.");
  return value;
}

export const add = mutation({
  args: {
    ...scopeArgs,
    messages: v.array(vMessage),
    session: v.optional(v.string()),
    summary: v.optional(v.string()),
    requestId: v.optional(v.string()),
    replaces: v.optional(v.string()),
  },
  returns: v.object({ documentId: v.string(), deduplicated: v.boolean() }),
  handler: async (ctx, args) => {
    const scope = scopeKey(args);
    const bytes = assertMessages(args.messages);
    assertOptions(args);
    if (await purgeOf(ctx, scope)) {
      throw new Error("This namespace is being deleted. Add again once deletionStatus reports idle.");
    }
    if (args.requestId !== undefined) {
      const requestId = args.requestId;
      // The document of this request answers for it, also while it is being
      // deleted.
      const earlier = await ctx.db
        .query("memories")
        .withIndex("by_scope_request", (q) => q.eq("scope", scope).eq("requestId", requestId))
        .first();
      if (earlier) return { documentId: earlier._id, deduplicated: true };
      // So does a document that is gone. A replay of its request must not add
      // removed or replaced text again.
      const receipt = await ctx.db
        .query("receipts")
        .withIndex("by_scope_request", (q) => q.eq("scope", scope).eq("requestId", requestId))
        .first();
      if (receipt) return { documentId: receipt.documentId, deduplicated: true };
    }
    let replaced: Memory | null = null;
    if (args.replaces !== undefined) {
      replaced = await find(ctx, scope, args.replaces);
      if (replaced?.status !== "saved") throw new Error("Only a saved memory of this namespace can be replaced.");
      // One memory has one replacement at a time. Two that were both saved
      // would both stay in recall.
      const target = replaced._id;
      const rivals = await ctx.db
        .query("memories")
        .withIndex("by_replaces", (q) => q.eq("replaces", target))
        .collect();
      for (const rival of rivals) {
        if (rival.status === "pending") throw new Error("Another replacement of this memory is still being saved.");
        // A failed one gives way to this one. The server may hold its text
        // from a save without an answer, so it is removed there as well.
        if (rival.status === "failed") await discard(ctx, rival);
      }
    }
    const payload = await ctx.db.insert("payloads", { messages: args.messages, summary: args.summary });
    const documentId = await ctx.db.insert("memories", {
      scope,
      namespace: args.namespace,
      team: args.team,
      status: "pending",
      payload,
      bytes,
      session: args.session,
      requestId: args.requestId,
      replaces: replaced?._id,
      attempts: 1,
      queued: 1,
      answered: 0,
      uncertain: false,
    });
    await schedule(ctx, documentId, 1);
    return { documentId, deduplicated: false };
  },
});

export const get = query({
  args: { ...scopeArgs, documentId: v.string() },
  returns: v.union(vDocument, v.null()),
  handler: async (ctx, args) => {
    const doc = await find(ctx, scopeKey(args), args.documentId);
    return doc && isVisible(doc) ? await toDocument(ctx, doc) : null;
  },
});

export const list = query({
  args: {
    ...scopeArgs,
    session: v.optional(v.string()),
    limit: v.optional(v.number()),
    // The last document of the previous page.
    before: v.optional(v.object({ createdAt: v.number(), documentId: v.string() })),
  },
  returns: v.array(vDocument),
  handler: async (ctx, args) => {
    const scope = scopeKey(args);
    const { session, before } = args;
    const limit = Math.min(MAX_LIST_LIMIT, positive(args.limit ?? 50, "limit"));
    if (await purgeOf(ctx, scope)) return [];
    // The newest documents overall are among the newest of each status. With
    // a cursor, these are the older ones and those created in its instant.
    const candidates = await Promise.all(
      VISIBLE.map(async (status) => {
        const older = await newest(ctx, scope, status, session, before?.createdAt, limit);
        if (!before) return older;
        const tied = await byStatus(ctx, scope, status, session, { at: before.createdAt }).collect();
        return [...tied, ...older];
      }),
    );
    // Only the rows of the page have their text read, so one call stays far
    // below what a query may read.
    const page = nextPage(candidates.flat(), before, limit, LIST_BYTES);
    return await Promise.all(page.map((row) => toDocument(ctx, row)));
  },
});

export const count = query({
  args: { ...scopeArgs, max: v.optional(v.number()) },
  returns: v.number(),
  handler: async (ctx, args) => {
    const scope = scopeKey(args);
    let left = Math.min(MAX_COUNT, positive(args.max ?? MAX_COUNT, "max"));
    if (await purgeOf(ctx, scope)) return 0;
    let total = 0;
    for (const status of VISIBLE) {
      const found = (await byStatus(ctx, scope, status).take(left)).length;
      total += found;
      left -= found;
      if (left === 0) break;
    }
    return total;
  },
});

export const remove = mutation({
  args: { ...scopeArgs, documentId: v.string() },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const doc = await find(ctx, scopeKey(args), args.documentId);
    if (!doc || !isVisible(doc)) return false;
    await discard(ctx, doc);
    return true;
  },
});

export const retry = mutation({
  args: { ...scopeArgs, documentId: v.string() },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const doc = await find(ctx, scopeKey(args), args.documentId);
    if (!doc || doc.status !== "failed") return false;
    await requeue(ctx, doc, { status: "pending", attempts: 0, error: undefined });
    return true;
  },
});

export const deleteNamespace = mutation({
  args: scopeArgs,
  returns: v.null(),
  handler: async (ctx, args) => {
    const scope = scopeKey(args);
    if (await purgeOf(ctx, scope)) return null;
    await ctx.db.insert("purges", { scope, swept: false });
    await ctx.scheduler.runAfter(0, internal.memories.sweep, { scope });
    return null;
  },
});

export const deletionStatus = query({
  args: scopeArgs,
  returns: vDeletionStatus,
  handler: async (ctx, args) => {
    const scope = scopeKey(args);
    const pending = (await byStatus(ctx, scope, "deleting").take(MAX_COUNT)).length;
    const failed = (await byStatus(ctx, scope, "deleteFailed").take(MAX_COUNT)).length;
    if (failed > 0) return { state: "failed" as const, pending, failed };
    const busy = pending > 0 || (await purgeOf(ctx, scope)) !== null;
    return { state: busy ? ("deleting" as const) : ("idle" as const), pending, failed };
  },
});

export const retryDeletes = mutation({
  args: scopeArgs,
  returns: v.number(),
  handler: async (ctx, args) => {
    const docs = await byStatus(ctx, scopeKey(args), "deleteFailed").take(MAX_LIST_LIMIT);
    for (const doc of docs) await requeue(ctx, doc, { status: "deleting", attempts: 0, error: undefined });
    return docs.length;
  },
});

// Maps server records back to component documents for the recall actions.
export const locate = internalQuery({
  args: { scope: v.string(), remoteIds: v.array(v.string()) },
  returns: v.object({
    records: v.array(
      v.object({ remoteId: v.string(), documentId: v.union(v.string(), v.null()), hidden: v.boolean() }),
    ),
    unresolved: v.boolean(),
  }),
  handler: async (ctx, { scope, remoteIds }) => {
    const purge = await purgeOf(ctx, scope);
    const records = [];
    for (const remoteId of remoteIds) {
      const doc = await ctx.db
        .query("memories")
        .withIndex("by_scope_remote", (q) => q.eq("scope", scope).eq("remoteId", remoteId))
        .first();
      if (doc) {
        records.push({ remoteId, documentId: doc._id as string, hidden: purge !== null || !isVisible(doc) });
        continue;
      }
      const forgotten = await ctx.db
        .query("forgotten")
        .withIndex("by_scope_remote", (q) => q.eq("scope", scope).eq("remoteId", remoteId))
        .first();
      if (forgotten) records.push({ remoteId, documentId: null, hidden: true });
    }
    // A removed memory whose save may have landed has a record on the server
    // under an ID the component has not learned yet. So can any document of a
    // namespace that the sweep has not passed.
    let unresolved = purge !== null && !purge.swept;
    for (const status of HIDDEN) {
      const unknown = await ctx.db
        .query("memories")
        .withIndex("by_scope_remote", (q) => q.eq("scope", scope).eq("remoteId", undefined).eq("status", status))
        .first();
      if (unknown) unresolved = true;
    }
    return { records, unresolved };
  },
});

export const sweep = internalMutation({
  args: { scope: v.string() },
  returns: v.null(),
  handler: async (ctx, { scope }) => {
    let left = SWEEP_BATCH;
    let bytes = 0;
    for (const status of VISIBLE) {
      for (const doc of await byStatus(ctx, scope, status).take(left)) {
        if (bytes >= SWEEP_BYTES) break;
        await discard(ctx, doc);
        bytes += doc.bytes;
        left--;
      }
      if (left === 0 || bytes >= SWEEP_BYTES) {
        // A full step means more may remain. The pause spreads the deletes out.
        await ctx.scheduler.runAfter(1000, internal.memories.sweep, { scope });
        return null;
      }
    }
    // An emptied namespace keeps no request IDs either.
    const receipts = await ctx.db
      .query("receipts")
      .withIndex("by_scope_request", (q) => q.eq("scope", scope))
      .take(left);
    for (const receipt of receipts) await ctx.db.delete(receipt._id);
    if (receipts.length === left) {
      await ctx.scheduler.runAfter(0, internal.memories.sweep, { scope });
      return null;
    }
    const purge = await purgeOf(ctx, scope);
    if (purge) await ctx.db.patch(purge._id, { swept: true });
    await release(ctx, scope);
    return null;
  },
});

// Ends a purge once the sweep has passed every document and the server has
// confirmed every delete. Until then the namespace takes no new memories.
async function release(ctx: MutationCtx, scope: string) {
  const purge = await purgeOf(ctx, scope);
  if (!purge?.swept) return;
  for (const status of HIDDEN) {
    if (await byStatus(ctx, scope, status).first()) return;
  }
  await ctx.db.delete(purge._id);
}

async function erase(ctx: MutationCtx, doc: Memory) {
  await ctx.db.delete(doc.payload);
  await ctx.db.delete(doc._id);
  if (doc.remoteId !== undefined) {
    // A search that was under way when the server forgot the record can still
    // carry its text. The record ID stays marked for a while, so recall drops
    // such a late passage.
    const rowId = await ctx.db.insert("forgotten", { scope: doc.scope, remoteId: doc.remoteId });
    await ctx.scheduler.runAfter(TOMBSTONE_MS, internal.memories.expire, { rowId });
  }
  // The request ID stays taken for a while, so a late replay of the request
  // finds this document's ID and adds nothing. A namespace that is being
  // emptied keeps nothing.
  if (doc.requestId !== undefined && !(await purgeOf(ctx, doc.scope))) {
    const rowId = await ctx.db.insert("receipts", { scope: doc.scope, requestId: doc.requestId, documentId: doc._id });
    await ctx.scheduler.runAfter(RECEIPT_MS, internal.memories.expire, { rowId });
  }
}

export const expire = internalMutation({
  args: { rowId: v.union(v.id("forgotten"), v.id("receipts")) },
  returns: v.null(),
  handler: async (ctx, { rowId }) => {
    if (await ctx.db.get(rowId)) await ctx.db.delete(rowId);
    return null;
  },
});

async function discard(ctx: MutationCtx, doc: Memory) {
  if (doc.remoteId === undefined && !doc.uncertain) {
    // Nothing can be on the server: no send started, or the server refused it.
    await erase(ctx, doc);
    return;
  }
  await requeue(ctx, doc, { status: "deleting", attempts: 0, error: undefined });
}

// A scheduled action runs at most once, so a delivery can be lost before it
// starts as well as in flight. Each one is queued together with a check that
// it reported back.
async function schedule(ctx: MutationCtx, memoryId: Id<"memories">, queued: number, delayMs = 0) {
  await ctx.scheduler.runAfter(delayMs, internal.memories.deliver, { memoryId, queued });
  await ctx.scheduler.runAfter(delayMs + STALL_AFTER_MS, internal.memories.stalled, {
    memoryId,
    queued,
    confirm: false,
  });
}

async function requeue(
  ctx: MutationCtx,
  doc: Memory,
  changes: Partial<Pick<Memory, "status" | "attempts" | "error">>,
  delayMs = 0,
) {
  const queued = doc.queued + 1;
  await ctx.db.patch(doc._id, { ...changes, attempts: (changes.attempts ?? doc.attempts) + 1, queued });
  await schedule(ctx, doc._id, queued, delayMs);
}

const vKind = v.union(v.literal("save"), v.literal("forget"));

const vJob = v.object({
  kind: vKind,
  uncertainBefore: v.boolean(),
  project: v.string(),
  team: v.optional(v.string()),
  remoteId: v.optional(v.string()),
  // The save request. A delete that knows the record's ID goes without it.
  text: v.optional(
    v.object({
      eventId: v.string(),
      messages: v.array(vMessage),
      session: v.optional(v.string()),
      summary: v.optional(v.string()),
    }),
  ),
});
type Job = Infer<typeof vJob>;

export const begin = internalMutation({
  args: { memoryId: v.id("memories"), queued: v.number() },
  returns: v.union(vJob, v.null()),
  handler: async (ctx, { memoryId, queued }) => {
    const doc = await ctx.db.get(memoryId);
    // A newer delivery replaces this one, for example after its check fired.
    if (!doc || doc.queued !== queued || (doc.status !== "pending" && doc.status !== "deleting")) return null;
    const kind = doc.status === "pending" ? ("save" as const) : ("forget" as const);
    // Until the answer is recorded, the save may or may not have landed.
    if (kind === "save" && !doc.uncertain) await ctx.db.patch(memoryId, { uncertain: true });
    const payload = kind === "save" || doc.remoteId === undefined ? await ctx.db.get(doc.payload) : null;
    return {
      kind,
      uncertainBefore: doc.uncertain,
      ...target(doc),
      remoteId: doc.remoteId,
      ...(payload && {
        text: {
          // The server keeps one record per event ID, so a resend cannot duplicate it.
          eventId: "convex:" + doc._id,
          messages: payload.messages,
          session: doc.session,
          summary: payload.summary,
        },
      }),
    };
  },
});

type Outcome = { result: "ok" | "retry" | "reject"; remoteId?: string; error?: string };

async function ask(request: Record<string, unknown>): Promise<Reply | Outcome> {
  try {
    return await workspace(request);
  } catch (cause) {
    if (!(cause instanceof Unanswered)) throw cause;
    // Wrong settings send nothing, so there is nothing to wait for.
    return { result: cause.reason === "config" ? "reject" : "retry", error: cause.message };
  }
}

function resend({ project, team, text }: Job) {
  return ask({ op: "save", project, team, ...text });
}

function refusal({ status }: Reply): Outcome {
  return { result: retryable(status) ? "retry" : "reject", error: explain(status) };
}

function recordId(body: unknown): string | undefined {
  return isRecord(body) && typeof body.id === "string" ? body.id : undefined;
}

async function save(job: Job): Promise<Outcome> {
  const reply = await resend(job);
  if ("result" in reply) return reply;
  if (reply.status !== 200 && reply.status !== 201) return refusal(reply);
  const remoteId = recordId(reply.body);
  // A success without a readable record ID proves nothing either way: the
  // server may have stored the record. Asking again returns the ID.
  return remoteId === undefined ? { result: "retry", error: UNREADABLE } : { result: "ok", remoteId };
}

async function forget(job: Job): Promise<Outcome> {
  let remoteId = job.remoteId;
  if (remoteId === undefined) {
    // The save may have landed without its answer. Sending it again is safe
    // and is the only way to learn the record's ID.
    const reply = await resend(job);
    if ("result" in reply) return reply;
    if (gone(reply)) return { result: "ok" };
    if (reply.status !== 200 && reply.status !== 201) return refusal(reply);
    remoteId = recordId(reply.body);
    if (remoteId === undefined) return { result: "retry", error: UNREADABLE };
  }
  const { project, team } = job;
  const reply = await ask({ op: "forget", project, team, id: remoteId });
  // Every outcome carries the ID. A failed delete then skips the resend next
  // time, and a finished one can mark the record as forgotten.
  if ("result" in reply) return { ...reply, remoteId };
  if (gone(reply)) return { result: "ok", remoteId };
  if (reply.status !== 200) return { ...refusal(reply), remoteId };
  // Only the server's own confirmation ends a delete. Any other 200 came from
  // something between the component and the server.
  return recordId(reply.body) === remoteId
    ? { result: "ok", remoteId }
    : { result: "retry", error: UNREADABLE, remoteId };
}

export const deliver = internalAction({
  args: { memoryId: v.id("memories"), queued: v.number() },
  returns: v.null(),
  handler: async (ctx, { memoryId, queued }) => {
    const job: Job | null = await ctx.runMutation(internal.memories.begin, { memoryId, queued });
    if (!job) return null;
    const outcome = job.kind === "save" ? await save(job) : await forget(job);
    await ctx.runMutation(internal.memories.finish, {
      memoryId,
      kind: job.kind,
      queued,
      uncertainBefore: job.uncertainBefore,
      ...outcome,
    });
    return null;
  },
});

export const finish = internalMutation({
  args: {
    memoryId: v.id("memories"),
    kind: vKind,
    queued: v.number(),
    uncertainBefore: v.boolean(),
    result: v.union(v.literal("ok"), v.literal("retry"), v.literal("reject")),
    remoteId: v.optional(v.string()),
    error: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    let doc = await ctx.db.get(args.memoryId);
    if (!doc) return null;
    const learned = {
      answered: Math.max(doc.answered, args.queued),
      ...(args.remoteId !== undefined && doc.remoteId === undefined && { remoteId: args.remoteId }),
    };
    await ctx.db.patch(doc._id, learned);
    doc = { ...doc, ...learned };
    const error = args.error ?? "agentmemory did not accept the request.";
    if (args.kind === "save") await settleSave(ctx, doc, { ...args, error });
    else await settleForget(ctx, doc, { ...args, error });
    return null;
  },
});

type Settled = { queued: number; result: Outcome["result"]; error: string; uncertainBefore: boolean };

async function settleSave(ctx: MutationCtx, doc: Memory, { queued, result, error, uncertainBefore }: Settled) {
  if (result === "ok") {
    // A late success still counts, also after the attempts ran out. A memory
    // that is being deleted keeps that state: its ID is recorded above.
    if (doc.status !== "pending" && doc.status !== "failed") return;
    await ctx.db.patch(doc._id, { status: "saved", savedAt: Date.now(), error: undefined });
    const replaced = doc.replaces && (await ctx.db.get(doc.replaces));
    // The new text is saved, so the text it replaces leaves recall and is forgotten.
    if (replaced && isVisible(replaced)) await discard(ctx, replaced);
    return;
  }
  // Only the latest delivery of a memory that still waits decides what comes next.
  if (doc.status !== "pending" || doc.queued !== queued) return;
  if (result === "reject") {
    // A refusal is certain for this send. Earlier sends keep their doubt.
    await ctx.db.patch(doc._id, { status: "failed", error, uncertain: uncertainBefore });
    return;
  }
  await retryLater(ctx, doc, error);
}

async function settleForget(ctx: MutationCtx, doc: Memory, { queued, result, error }: Settled) {
  if (result === "ok") {
    if (doc.status !== "deleting" && doc.status !== "deleteFailed") return;
    await erase(ctx, doc);
    await release(ctx, doc.scope);
    return;
  }
  if (doc.status !== "deleting" || doc.queued !== queued) return;
  if (result === "reject") {
    await ctx.db.patch(doc._id, { status: "deleteFailed", error });
    return;
  }
  await retryLater(ctx, doc, error);
}

async function retryLater(ctx: MutationCtx, doc: Memory, error: string) {
  const saving = doc.status === "pending";
  if (doc.attempts >= (saving ? MAX_SAVE_ATTEMPTS : MAX_FORGET_ATTEMPTS)) {
    await ctx.db.patch(doc._id, { status: saving ? "failed" : "deleteFailed", error });
    return;
  }
  await requeue(ctx, doc, { error }, backoffMs(doc.attempts));
}

export const stalled = internalMutation({
  args: { memoryId: v.id("memories"), queued: v.number(), confirm: v.boolean() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const doc = await ctx.db.get(args.memoryId);
    if (!doc || doc.queued !== args.queued || doc.answered >= args.queued) return null;
    if (doc.status !== "pending" && doc.status !== "deleting") return null;
    if (!args.confirm) {
      // The check looks twice before it acts. Where timers are skipped ahead,
      // as in a test with fake timers, a delivery and its check come due at the
      // same moment, and the first look can run before the delivery reports.
      await ctx.scheduler.runAfter(STALL_AFTER_MS, internal.memories.stalled, { ...args, confirm: true });
      return null;
    }
    // The latest delivery recorded no result this long after it was due: its
    // action never started or never reported back.
    await retryLater(ctx, doc, "agentmemory did not answer in time.");
    return null;
  },
});
