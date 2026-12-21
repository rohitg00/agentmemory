import { v } from "convex/values";
import { internal } from "./_generated/api.js";
import type { Doc } from "./_generated/dataModel.js";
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
  MAX_COUNT,
  MAX_FORGET_ATTEMPTS,
  MAX_LIST_LIMIT,
  MAX_SAVE_ATTEMPTS,
  STALL_AFTER_MS,
  SWEEP_BATCH,
  backoffMs,
} from "./limits.js";
import { Unanswered, explain, gone, isRecord, retryable, workspace, type Reply } from "./provider.js";
import { assertMessages, assertOptions, scopeArgs, scopeKey, target } from "./scope.js";
import { vDeletionStatus, vDocument, vMessage, type Document } from "./validators.js";

type Memory = Doc<"memories">;

const VISIBLE = ["pending", "saved", "failed"] as const;

function isVisible(doc: Memory): boolean {
  return doc.status === "pending" || doc.status === "saved" || doc.status === "failed";
}

function toDocument(doc: Memory): Document {
  return {
    documentId: doc._id,
    namespace: doc.namespace,
    status: doc.status as Document["status"],
    messages: doc.messages,
    session: doc.session,
    summary: doc.summary,
    remoteId: doc.remoteId,
    error: doc.error,
    attempts: doc.attempts,
    createdAt: doc._creationTime,
    savedAt: doc.savedAt,
  };
}

// A document is only ever read through its scope, so an ID from another
// namespace finds nothing.
async function find(ctx: QueryCtx, scope: string, documentId: string): Promise<Memory | null> {
  const id = ctx.db.normalizeId("memories", documentId);
  const doc = id && (await ctx.db.get(id));
  return doc && doc.scope === scope ? doc : null;
}

function byStatus(ctx: QueryCtx, scope: string, status: Memory["status"]) {
  return ctx.db.query("memories").withIndex("by_scope_status", (q) => q.eq("scope", scope).eq("status", status));
}

function sweepOf(ctx: QueryCtx, scope: string) {
  return ctx.db
    .query("sweeps")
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
    assertMessages(args.messages);
    assertOptions(args);
    if (await sweepOf(ctx, scope)) {
      throw new Error("This namespace is being deleted. Add again once deletionStatus reports idle.");
    }
    if (args.requestId !== undefined) {
      const earlier = await ctx.db
        .query("memories")
        .withIndex("by_scope_request", (q) => q.eq("scope", scope).eq("requestId", args.requestId))
        .collect();
      const live = earlier.find(isVisible);
      if (live) return { documentId: live._id, deduplicated: true };
    }
    let replaced: Memory | null = null;
    if (args.replaces !== undefined) {
      replaced = await find(ctx, scope, args.replaces);
      if (!replaced || replaced.status !== "saved" || replaced.remoteId === undefined) {
        throw new Error("Only a saved memory of this namespace can be replaced.");
      }
    }
    const documentId = await ctx.db.insert("memories", {
      scope,
      namespace: args.namespace,
      team: args.team,
      status: "pending",
      messages: args.messages,
      session: args.session,
      summary: args.summary,
      requestId: args.requestId,
      replaces: replaced?._id,
      replacesRemoteId: replaced?.remoteId,
      attempts: 0,
      send: 0,
      answered: 0,
      uncertain: false,
    });
    await ctx.scheduler.runAfter(0, internal.memories.deliver, { memoryId: documentId });
    return { documentId, deduplicated: false };
  },
});

export const get = query({
  args: { ...scopeArgs, documentId: v.string() },
  returns: v.union(vDocument, v.null()),
  handler: async (ctx, args) => {
    const doc = await find(ctx, scopeKey(args), args.documentId);
    return doc && isVisible(doc) ? toDocument(doc) : null;
  },
});

export const list = query({
  args: { ...scopeArgs, session: v.optional(v.string()), limit: v.optional(v.number()) },
  returns: v.array(vDocument),
  handler: async (ctx, args) => {
    const scope = scopeKey(args);
    const limit = Math.min(MAX_LIST_LIMIT, positive(args.limit ?? 50, "limit"));
    const { session } = args;
    const rows =
      session === undefined
        ? ctx.db.query("memories").withIndex("by_scope", (q) => q.eq("scope", scope))
        : ctx.db.query("memories").withIndex("by_scope_session", (q) => q.eq("scope", scope).eq("session", session));
    const docs = [];
    // Rows waiting for the server to forget them are few and short-lived, so
    // skipping them here costs less than a second index.
    for await (const doc of rows.order("desc")) {
      if (isVisible(doc)) docs.push(toDocument(doc));
      if (docs.length === limit) break;
    }
    return docs;
  },
});

export const count = query({
  args: { ...scopeArgs, max: v.optional(v.number()) },
  returns: v.number(),
  handler: async (ctx, args) => {
    const scope = scopeKey(args);
    let left = Math.min(MAX_COUNT, positive(args.max ?? MAX_COUNT, "max"));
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
    await ctx.db.patch(doc._id, { status: "pending", attempts: 0, error: undefined });
    await ctx.scheduler.runAfter(0, internal.memories.deliver, { memoryId: doc._id });
    return true;
  },
});

export const deleteNamespace = mutation({
  args: scopeArgs,
  returns: v.null(),
  handler: async (ctx, args) => {
    const scope = scopeKey(args);
    if (await sweepOf(ctx, scope)) return null;
    await ctx.db.insert("sweeps", { scope });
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
    const busy = pending > 0 || (await sweepOf(ctx, scope)) !== null;
    return { state: busy ? ("deleting" as const) : ("idle" as const), pending, failed };
  },
});

export const retryDeletes = mutation({
  args: scopeArgs,
  returns: v.number(),
  handler: async (ctx, args) => {
    const docs = await byStatus(ctx, scopeKey(args), "deleteFailed").take(MAX_LIST_LIMIT);
    for (const doc of docs) {
      await ctx.db.patch(doc._id, { status: "deleting", attempts: 0, error: undefined });
      await ctx.scheduler.runAfter(0, internal.memories.deliver, { memoryId: doc._id });
    }
    return docs.length;
  },
});

// Maps server records back to component documents for the recall actions.
export const locate = internalQuery({
  args: { scope: v.string(), remoteIds: v.array(v.string()) },
  returns: v.array(v.object({ remoteId: v.string(), documentId: v.string(), hidden: v.boolean() })),
  handler: async (ctx, { scope, remoteIds }) => {
    const found = [];
    for (const remoteId of remoteIds) {
      const doc = await ctx.db
        .query("memories")
        .withIndex("by_scope_remote", (q) => q.eq("scope", scope).eq("remoteId", remoteId))
        .first();
      if (doc) found.push({ remoteId, documentId: doc._id as string, hidden: !isVisible(doc) });
    }
    return found;
  },
});

export const sweep = internalMutation({
  args: { scope: v.string() },
  returns: v.null(),
  handler: async (ctx, { scope }) => {
    let left = SWEEP_BATCH;
    for (const status of VISIBLE) {
      const docs = await byStatus(ctx, scope, status).take(left);
      for (const doc of docs) await discard(ctx, doc);
      left -= docs.length;
      if (left === 0) break;
    }
    if (left === 0) {
      // A full batch means more may remain. The pause spreads the deletes out.
      await ctx.scheduler.runAfter(1000, internal.memories.sweep, { scope });
      return null;
    }
    const lock = await sweepOf(ctx, scope);
    if (lock) await ctx.db.delete(lock._id);
    return null;
  },
});

async function discard(ctx: MutationCtx, doc: Memory) {
  if (doc.remoteId === undefined && !doc.uncertain) {
    // Nothing can be on the server: no send started, or the server refused it.
    await ctx.db.delete(doc._id);
    return;
  }
  await ctx.db.patch(doc._id, { status: "deleting", attempts: 0, error: undefined });
  await ctx.scheduler.runAfter(0, internal.memories.deliver, { memoryId: doc._id });
}

const vKind = v.union(v.literal("save"), v.literal("forget"));

const vSave = v.object({
  op: v.literal("save"),
  project: v.string(),
  team: v.optional(v.string()),
  eventId: v.string(),
  messages: v.array(vMessage),
  session: v.optional(v.string()),
  summary: v.optional(v.string()),
  supersedes: v.optional(v.string()),
});

const vJob = v.object({
  kind: vKind,
  send: v.number(),
  uncertainBefore: v.boolean(),
  save: vSave,
  remoteId: v.optional(v.string()),
});

export const begin = internalMutation({
  args: { memoryId: v.id("memories") },
  returns: v.union(vJob, v.null()),
  handler: async (ctx, { memoryId }) => {
    const doc = await ctx.db.get(memoryId);
    if (!doc || (doc.status !== "pending" && doc.status !== "deleting")) return null;
    const kind = doc.status === "pending" ? ("save" as const) : ("forget" as const);
    const send = doc.send + 1;
    await ctx.db.patch(memoryId, {
      attempts: doc.attempts + 1,
      send,
      // Until the answer is recorded, the save may or may not have landed.
      ...(kind === "save" && { uncertain: true }),
    });
    await ctx.scheduler.runAfter(STALL_AFTER_MS, internal.memories.stalled, { memoryId, send });
    return {
      kind,
      send,
      uncertainBefore: doc.uncertain,
      save: {
        op: "save" as const,
        ...target(doc),
        // The server keeps one record per event ID, so a resend cannot duplicate it.
        eventId: "convex:" + doc._id,
        messages: doc.messages,
        session: doc.session,
        summary: doc.summary,
        supersedes: doc.replacesRemoteId,
      },
      remoteId: doc.remoteId,
    };
  },
});

type Outcome = { result: "ok" | "retry" | "reject"; remoteId?: string; error?: string };

const UNREADABLE = "agentmemory sent an unreadable answer. Check AGENTMEMORY_URL.";

async function ask(request: Record<string, unknown>): Promise<Reply | Outcome> {
  try {
    return await workspace(request);
  } catch (cause) {
    if (!(cause instanceof Unanswered)) throw cause;
    // Wrong settings send nothing, so there is nothing to wait for.
    return { result: cause.reason === "config" ? "reject" : "retry", error: cause.message };
  }
}

function refusal({ status }: Reply): Outcome {
  return { result: retryable(status) ? "retry" : "reject", error: explain(status) };
}

function recordId(body: unknown): string | undefined {
  return isRecord(body) && typeof body.id === "string" ? body.id : undefined;
}

async function save(request: SaveRequest): Promise<Outcome> {
  const reply = await ask(request);
  if ("result" in reply) return reply;
  if (reply.status !== 200 && reply.status !== 201) return refusal(reply);
  const remoteId = recordId(reply.body);
  return remoteId === undefined ? { result: "reject", error: UNREADABLE } : { result: "ok", remoteId };
}

type SaveRequest = Record<string, unknown> & { project: string; team?: string };

async function forget(job: { save: SaveRequest; remoteId?: string }): Promise<Outcome> {
  let remoteId = job.remoteId;
  if (remoteId === undefined) {
    // The save may have landed without its answer. Sending it again is safe
    // and is the only way to learn the record's ID.
    const reply = await ask(job.save);
    if ("result" in reply) return reply;
    if (gone(reply)) return { result: "ok" };
    if (reply.status !== 200 && reply.status !== 201) return refusal(reply);
    remoteId = recordId(reply.body);
    if (remoteId === undefined) return { result: "reject", error: UNREADABLE };
  }
  const { project, team } = job.save;
  const reply = await ask({ op: "forget", project, team, id: remoteId });
  // A failed delete keeps the ID it learned, so the next attempt skips the resend.
  if ("result" in reply) return { ...reply, remoteId };
  if (reply.status === 200 || gone(reply)) return { result: "ok" };
  return { ...refusal(reply), remoteId };
}

export const deliver = internalAction({
  args: { memoryId: v.id("memories") },
  returns: v.null(),
  handler: async (ctx, { memoryId }) => {
    const job = await ctx.runMutation(internal.memories.begin, { memoryId });
    if (!job) return null;
    const outcome: Outcome = job.kind === "save" ? await save(job.save) : await forget(job);
    await ctx.runMutation(internal.memories.finish, {
      memoryId,
      kind: job.kind,
      send: job.send,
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
    send: v.number(),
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
      answered: Math.max(doc.answered, args.send),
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

type Settled = { send: number; result: Outcome["result"]; error: string; uncertainBefore: boolean };

async function settleSave(ctx: MutationCtx, doc: Memory, { send, result, error, uncertainBefore }: Settled) {
  if (result === "ok") {
    // A late success still counts, also after the attempts ran out. A memory
    // that is being deleted keeps that state: its ID is recorded above.
    if (doc.status !== "pending" && doc.status !== "failed") return;
    await ctx.db.patch(doc._id, { status: "saved", savedAt: Date.now(), error: undefined });
    const replaced = doc.replaces && (await ctx.db.get(doc.replaces));
    // The server serves the replacement from now on, so the earlier text goes.
    if (replaced && isVisible(replaced)) await discard(ctx, replaced);
    return;
  }
  // Only the latest send of a memory that still waits decides what comes next.
  if (doc.status !== "pending" || doc.send !== send) return;
  if (result === "reject") {
    // A refusal is certain for this send. Earlier sends keep their doubt.
    await ctx.db.patch(doc._id, { status: "failed", error, uncertain: uncertainBefore });
    return;
  }
  await retryLater(ctx, doc, error);
}

async function settleForget(ctx: MutationCtx, doc: Memory, { send, result, error }: Settled) {
  if (result === "ok") {
    if (doc.status === "deleting" || doc.status === "deleteFailed") await ctx.db.delete(doc._id);
    return;
  }
  if (doc.status !== "deleting" || doc.send !== send) return;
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
  await ctx.db.patch(doc._id, { error });
  await ctx.scheduler.runAfter(backoffMs(doc.attempts), internal.memories.deliver, { memoryId: doc._id });
}

export const stalled = internalMutation({
  args: { memoryId: v.id("memories"), send: v.number() },
  returns: v.null(),
  handler: async (ctx, { memoryId, send }) => {
    const doc = await ctx.db.get(memoryId);
    // The latest send has no recorded result this long after it started, so
    // its action was lost.
    if (doc && doc.send === send && doc.answered < send && (doc.status === "pending" || doc.status === "deleting")) {
      await retryLater(ctx, doc, "agentmemory did not answer in time.");
    }
    return null;
  },
});
