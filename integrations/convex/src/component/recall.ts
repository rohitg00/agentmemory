import { v } from "convex/values";
import { internal } from "./_generated/api.js";
import { action, type ActionCtx } from "./_generated/server.js";
import {
  DEFAULT_SEARCH_LIMIT,
  MAX_EXCLUDE,
  MAX_QUERY_LENGTH,
  MAX_SEARCH_LIMIT,
  MAX_SESSION_LENGTH,
  MAX_WINDOW,
  REFILL_ROUNDS,
} from "./limits.js";
import { UNREADABLE, Unanswered, explain, isRecord, workspace } from "./provider.js";
import { assertText, scopeArgs, scopeKey, target } from "./scope.js";
import { vCheck, vSearchResult, vWindow, type Passage, type SearchResult, type Window } from "./validators.js";

// The server's own answers for a record or passage it does not hold.
const ABSENT = new Set(["Record not found", "Passage not found"]);

async function ask(request: Record<string, unknown>): Promise<unknown> {
  const { status, body } = await workspace(request);
  if (status === 200) return body;
  if (status === 404 && isRecord(body) && typeof body.error === "string" && ABSENT.has(body.error)) {
    throw new Error("agentmemory does not hold that passage. Its memory may have been removed.");
  }
  throw new Error(explain(status));
}

type Remote<T> = Omit<T, "documentId">;

// The server's answer is copied field by field: a return validator refuses
// unknown fields, and a newer server may add some.
function passage(row: unknown): Remote<Passage> | null {
  if (!isRecord(row)) return null;
  const { id, sourceId, content, date, summary } = row;
  if (typeof id !== "string" || typeof sourceId !== "string" || typeof content !== "string") return null;
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
  return {
    id,
    sourceId,
    session: text(row.session),
    author: text(row.author),
    role: text(row.role),
    message: count(row.message),
    start: count(row.start),
    end: count(row.end),
    content,
    ...(typeof date === "string" && { date }),
    ...(typeof summary === "string" && { summary }),
  };
}

function searchResult(row: unknown): Remote<SearchResult> | null {
  const base = passage(row);
  if (!base || !isRecord(row)) return null;
  const { score, relation, via } = row;
  return {
    ...base,
    score: typeof score === "number" && Number.isFinite(score) ? score : 0,
    ...((relation === "reference" || relation === "neighbor") && { relation }),
    ...(typeof via === "string" && { via }),
  };
}

// A 200 counts only in the server's own shape. Anything else came from
// something between the component and the server, and says nothing about
// what the namespace holds.
function found(body: unknown): { results: unknown[]; indexedSessions: number } | null {
  if (!isRecord(body) || !Array.isArray(body.results)) return null;
  return { results: body.results, indexedSessions: typeof body.indexedSessions === "number" ? body.indexedSessions : 0 };
}

type Located = { remoteId: string; documentId: string | null; hidden: boolean };

// Links each passage to the component document that produced it, and drops
// passages of memories the app removed while the server still holds them.
// The return types here and on the handlers are written out because inferring
// them through `internal` would refer back to this module.
async function localize<T extends { sourceId: string }>(
  ctx: ActionCtx,
  scope: string,
  passages: T[],
): Promise<Array<T & { documentId: string | null }>> {
  if (passages.length === 0) return [];
  const remoteIds = [...new Set(passages.map((row) => row.sourceId))];
  const located: { records: Located[]; unresolved: boolean } = await ctx.runQuery(internal.memories.locate, {
    scope,
    remoteIds,
  });
  const local = new Map(located.records.map((row) => [row.remoteId, row]));
  return passages
    .filter((row) => {
      const record = local.get(row.sourceId);
      // A passage without a component document normally comes from another
      // client. While the record ID of a removed memory is unknown, it can be
      // that memory's text, so it is left out.
      return record ? !record.hidden : !located.unresolved;
    })
    .map((row) => ({ ...row, documentId: local.get(row.sourceId)?.documentId ?? null }));
}

// The page a caller asked for, out of passages from several answers: the
// highest scores first, one passage per conversation when grouped. Like the
// server, a conversation is the session of one author: two authors of a team
// can use the same session name.
function page<T extends { author: string; session: string; score: number }>(
  rows: T[],
  limit: number,
  grouped: boolean,
): T[] {
  const conversations = new Set<string>();
  return [...rows]
    .sort((a, b) => b.score - a.score)
    .filter((row) => {
      if (!grouped) return true;
      const conversation = JSON.stringify([row.author, row.session]);
      if (conversations.has(conversation)) return false;
      conversations.add(conversation);
      return true;
    })
    .slice(0, limit);
}

function bounded(label: string, value: number | undefined, min: number, max: number) {
  if (value !== undefined && (!Number.isInteger(value) || value < min || value > max)) {
    throw new Error(label + " must be a whole number from " + min + " to " + max + ".");
  }
}

export const search = action({
  args: {
    ...scopeArgs,
    query: v.string(),
    limit: v.optional(v.number()),
    ranking: v.optional(v.union(v.literal("lexical"), v.literal("hybrid"))),
    session: v.optional(v.string()),
    from: v.optional(v.number()),
    until: v.optional(v.number()),
    exclude: v.optional(v.array(v.string())),
    groupBy: v.optional(v.literal("session")),
    expand: v.optional(v.boolean()),
  },
  returns: v.object({ results: v.array(vSearchResult), indexedSessions: v.number() }),
  handler: async (ctx, args): Promise<{ results: SearchResult[]; indexedSessions: number }> => {
    const scope = scopeKey(args);
    assertText("The query", args.query, MAX_QUERY_LENGTH);
    bounded("limit", args.limit, 1, MAX_SEARCH_LIMIT);
    if (args.session !== undefined) assertText("The session", args.session, MAX_SESSION_LENGTH);
    if (args.exclude !== undefined && args.exclude.length > MAX_EXCLUDE) {
      throw new Error("exclude holds at most " + MAX_EXCLUDE + " passage IDs.");
    }
    if (args.from !== undefined && args.until !== undefined && args.from >= args.until) {
      throw new Error("from must be earlier than until.");
    }
    const { namespace: _namespace, team: _team, exclude: given = [], ...options } = args;
    // A passage that is dropped here took a place in the server's answer. With
    // a limit, or with one passage per session, it can keep a visible passage
    // out. So the server is asked again without the dropped ones, a few times
    // at most.
    let exclude = given;
    // The visible passages of every answer. A later answer fills gaps and does
    // not replace an earlier one: the server reaches some passages only
    // through a match, and that match is gone once it is excluded.
    const visible = new Map<string, Remote<SearchResult>>();
    for (let round = 0; ; round++) {
      const request = { op: "search", ...target(args), ...options, ...(exclude.length > 0 && { exclude }) };
      const answer = found(await ask(request));
      if (!answer) throw new Error(UNREADABLE);
      const passages = answer.results.flatMap((row) => searchResult(row) ?? []);
      const results = await localize(ctx, scope, passages);
      const kept = new Set(results.map((row) => row.id));
      const next = [...exclude, ...passages.filter((row) => !kept.has(row.id)).map((row) => row.id)];
      const done = next.length === exclude.length || round === REFILL_ROUNDS || next.length > MAX_EXCLUDE;
      // The usual case: nothing was dropped from the first answer.
      if (done && round === 0) return { results, indexedSessions: answer.indexedSessions };
      // A later answer scores a passage against the passages it ranks, so its
      // score replaces the earlier one.
      for (const row of passages) if (kept.has(row.id)) visible.set(row.id, row);
      if (done) {
        // An earlier answer was checked a moment ago. A memory removed since
        // then must not come back through it, and must not take a place in
        // the page either, so all of them are checked before the page is cut.
        const current = await localize(ctx, scope, [...visible.values()]);
        const results = page(current, args.limit ?? DEFAULT_SEARCH_LIMIT, args.groupBy === "session");
        return { results, indexedSessions: answer.indexedSessions };
      }
      exclude = next;
    }
  },
});

export const window = action({
  args: {
    ...scopeArgs,
    sourceId: v.string(),
    message: v.number(),
    start: v.optional(v.number()),
    before: v.optional(v.number()),
    after: v.optional(v.number()),
  },
  returns: vWindow,
  handler: async (ctx, args): Promise<Window> => {
    const scope = scopeKey(args);
    bounded("message", args.message, 0, 511);
    bounded("start", args.start, 0, Number.MAX_SAFE_INTEGER);
    bounded("before", args.before, 0, MAX_WINDOW);
    bounded("after", args.after, 0, MAX_WINDOW);
    const { sourceId, message, start, before, after } = args;
    const body = await ask({ op: "get", ...target(args), id: sourceId, window: { message, start, before, after } });
    const around = isRecord(body) && isRecord(body.window) ? body.window : {};
    if (!Array.isArray(around.passages)) throw new Error(UNREADABLE);
    const passages = around.passages.flatMap((row) => passage(row) ?? []);
    return {
      anchor: typeof around.anchor === "string" ? around.anchor : "",
      passages: await localize(ctx, scope, passages),
      hasBefore: around.hasBefore === true,
      hasAfter: around.hasAfter === true,
    };
  },
});

// Reports a wrong setting as data, so a setup script can print it.
export const check = action({
  args: scopeArgs,
  returns: vCheck,
  handler: async (_ctx, args) => {
    scopeKey(args);
    try {
      const { status, body } = await workspace({ op: "search", ...target(args), query: "connection check", limit: 1 });
      if (status !== 200) return { ok: false, status, message: explain(status) };
      return found(body)
        ? { ok: true, status, message: "agentmemory answered and the token can read this namespace." }
        : { ok: false, status, message: UNREADABLE };
    } catch (cause) {
      if (cause instanceof Unanswered) return { ok: false, status: null, message: cause.message };
      throw cause;
    }
  },
});
