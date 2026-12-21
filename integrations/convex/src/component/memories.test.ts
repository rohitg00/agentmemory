/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, describe, expect, test, vi } from "vitest";
import { fakeAgentMemory } from "../testing/fake.js";
import { api, internal } from "./_generated/api.js";
import { MAX_SAVE_ATTEMPTS } from "./limits.js";
import schema from "./schema.js";

const modules = import.meta.glob("./**/*.ts");
const namespace = "user_1";
const note = (content: string) => [{ role: "user", content }];

function setup() {
  vi.useFakeTimers();
  const server = fakeAgentMemory();
  vi.stubGlobal("fetch", server.fetch);
  vi.stubEnv("AGENTMEMORY_URL", server.url);
  vi.stubEnv("AGENTMEMORY_WORKSPACE_TOKEN", server.token);
  const t = convexTest(schema, modules);
  const settle = () => t.finishAllScheduledFunctions(vi.runAllTimers);
  const rows = () => t.run(async (ctx) => await ctx.db.query("memories").collect());
  const ops = () => server.requests.map((request) => request.op);
  return { t, server, settle, rows, ops };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("saving", () => {
  test("a memory commits at once and reaches the server in the background", async () => {
    const { t, server, settle } = setup();
    const { documentId, deduplicated } = await t.mutation(api.memories.add, {
      namespace,
      messages: note("Prefers short meetings before 10am"),
      session: "onboarding",
    });
    expect(deduplicated).toBe(false);
    expect(await t.query(api.memories.get, { namespace, documentId })).toMatchObject({ status: "pending", attempts: 0 });
    expect(server.requests).toEqual([]);

    await settle();

    const saved = await t.query(api.memories.get, { namespace, documentId });
    expect(saved).toMatchObject({ status: "saved", attempts: 1, session: "onboarding" });
    expect(saved?.remoteId).toBe("evt_convex:" + documentId);
    expect(saved?.savedAt).toBeTypeOf("number");
    expect(server.requests).toEqual([
      {
        op: "save",
        project: namespace,
        eventId: "convex:" + documentId,
        messages: note("Prefers short meetings before 10am"),
        session: "onboarding",
      },
    ]);
    expect(await t.query(api.memories.count, { namespace })).toBe(1);
  });

  test("a repeated request ID returns the first document", async () => {
    const { t, server, settle } = setup();
    const args = { namespace, messages: note("Likes tea"), requestId: "signup-42" };
    const first = await t.mutation(api.memories.add, args);
    const second = await t.mutation(api.memories.add, args);
    expect(second).toEqual({ documentId: first.documentId, deduplicated: true });
    await settle();
    expect(server.requests).toHaveLength(1);
  });

  test("a failed send is repeated and leaves one record", async () => {
    const { t, server, settle, ops } = setup();
    server.failNext(503, "network");
    const { documentId } = await t.mutation(api.memories.add, { namespace, messages: note("Lives in Lisbon") });
    await settle();
    expect(await t.query(api.memories.get, { namespace, documentId })).toMatchObject({ status: "saved", attempts: 3 });
    expect(ops()).toEqual(["save", "save", "save"]);
    expect(new Set(server.requests.map((request) => request.eventId)).size).toBe(1);
    expect(server.stored(namespace)).toHaveLength(1);
  });

  test("a memory fails when the attempts run out, and retry sends it again", async () => {
    const { t, server, settle } = setup();
    server.failNext(...Array.from({ length: MAX_SAVE_ATTEMPTS }, () => 503));
    const { documentId } = await t.mutation(api.memories.add, { namespace, messages: note("Has two cats") });
    await settle();
    const failed = await t.query(api.memories.get, { namespace, documentId });
    expect(failed).toMatchObject({ status: "failed", attempts: MAX_SAVE_ATTEMPTS });
    expect(failed?.error).toContain("503");

    expect(await t.mutation(api.memories.retry, { namespace, documentId })).toBe(true);
    await settle();
    expect(await t.query(api.memories.get, { namespace, documentId })).toMatchObject({ status: "saved", attempts: 1 });
    expect(server.stored(namespace)).toHaveLength(1);
  });

  test("a refusal fails at once, and removing that memory sends nothing", async () => {
    const { t, server, settle, rows } = setup();
    server.failNext(401);
    const { documentId } = await t.mutation(api.memories.add, { namespace, messages: note("Allergic to nuts") });
    await settle();
    const failed = await t.query(api.memories.get, { namespace, documentId });
    expect(failed).toMatchObject({ status: "failed", attempts: 1 });
    expect(failed?.error).toContain("AGENTMEMORY_WORKSPACE_TOKEN");

    expect(await t.mutation(api.memories.remove, { namespace, documentId })).toBe(true);
    await settle();
    expect(server.requests).toHaveLength(1);
    expect(await rows()).toEqual([]);
  });

  test("an action that never reports back is treated as an unanswered send", async () => {
    const { t, server, settle } = setup();
    const { documentId } = await t.mutation(api.memories.add, { namespace, messages: note("Works night shifts") });
    const memoryId = (await t.run(async (ctx) => await ctx.db.query("memories").first()))!._id;
    // The mutation that starts a send ran, and its action was lost.
    expect(await t.mutation(internal.memories.begin, { memoryId })).toMatchObject({ kind: "save", send: 1 });
    await t.mutation(internal.memories.stalled, { memoryId, send: 1 });
    expect((await t.query(api.memories.get, { namespace, documentId }))?.error).toContain("did not answer");
    await settle();
    expect(await t.query(api.memories.get, { namespace, documentId })).toMatchObject({ status: "saved" });
    expect(server.stored(namespace)).toHaveLength(1);
  });

  test("missing settings fail the memory with the variable to set", async () => {
    const { t, server, settle } = setup();
    vi.stubEnv("AGENTMEMORY_URL", "");
    const { documentId } = await t.mutation(api.memories.add, { namespace, messages: note("Speaks Dutch") });
    await settle();
    const failed = await t.query(api.memories.get, { namespace, documentId });
    expect(failed).toMatchObject({ status: "failed", attempts: 1 });
    expect(failed?.error).toContain("AGENTMEMORY_URL is not set");
    expect(server.requests).toEqual([]);
  });

  test("a remote URL without TLS never receives the token", async () => {
    const { t, server, settle } = setup();
    vi.stubEnv("AGENTMEMORY_URL", "http://memory.example.com");
    const { documentId } = await t.mutation(api.memories.add, { namespace, messages: note("Rides a bike") });
    await settle();
    expect((await t.query(api.memories.get, { namespace, documentId }))?.error).toContain("https");
    expect(server.requests).toEqual([]);
  });
});

describe("removing", () => {
  test("a saved memory leaves the app at once and the server in the background", async () => {
    const { t, server, settle, rows, ops } = setup();
    const { documentId } = await t.mutation(api.memories.add, { namespace, messages: note("Plays the cello") });
    await settle();

    expect(await t.mutation(api.memories.remove, { namespace, documentId })).toBe(true);
    expect(await t.query(api.memories.get, { namespace, documentId })).toBeNull();
    expect(await t.query(api.memories.list, { namespace })).toEqual([]);
    expect(await t.query(api.memories.count, { namespace })).toBe(0);
    expect(await t.mutation(api.memories.remove, { namespace, documentId })).toBe(false);
    expect(server.stored(namespace)).toHaveLength(1);
    expect(await t.query(api.memories.deletionStatus, { namespace })).toEqual({ state: "deleting", pending: 1, failed: 0 });

    await settle();
    expect(ops()).toEqual(["save", "forget"]);
    expect(server.stored(namespace)).toEqual([]);
    expect(await rows()).toEqual([]);
    expect(await t.query(api.memories.deletionStatus, { namespace })).toEqual({ state: "idle", pending: 0, failed: 0 });
  });

  test("a removed memory stays out of recall while the server still holds it", async () => {
    const { t, server, settle } = setup();
    const { documentId } = await t.mutation(api.memories.add, { namespace, messages: note("Plays the cello") });
    await settle();
    expect((await t.action(api.recall.search, { namespace, query: "cello" })).results).toHaveLength(1);

    await t.mutation(api.memories.remove, { namespace, documentId });
    expect(server.stored(namespace)).toHaveLength(1);
    expect((await t.action(api.recall.search, { namespace, query: "cello" })).results).toEqual([]);
    await settle();
  });

  test("a memory whose save got no answer is found again and forgotten", async () => {
    const { t, server, settle, rows, ops } = setup();
    server.failNext(...Array.from({ length: MAX_SAVE_ATTEMPTS }, () => "network" as const));
    const { documentId } = await t.mutation(api.memories.add, { namespace, messages: note("Runs marathons") });
    await settle();
    expect(await t.query(api.memories.get, { namespace, documentId })).toMatchObject({ status: "failed" });

    await t.mutation(api.memories.remove, { namespace, documentId });
    await settle();
    // The save is sent once more to learn the record's ID, then it is forgotten.
    expect(ops().slice(MAX_SAVE_ATTEMPTS)).toEqual(["save", "forget"]);
    expect(server.stored(namespace)).toEqual([]);
    expect(await rows()).toEqual([]);
  });

  test("a delete the server refuses stays listed until it is retried", async () => {
    const { t, server, settle, rows } = setup();
    const { documentId } = await t.mutation(api.memories.add, { namespace, messages: note("Collects stamps") });
    await settle();
    server.failNext(403);
    await t.mutation(api.memories.remove, { namespace, documentId });
    await settle();
    expect(await t.query(api.memories.deletionStatus, { namespace })).toEqual({ state: "failed", pending: 0, failed: 1 });
    expect(server.stored(namespace)).toHaveLength(1);

    expect(await t.mutation(api.memories.retryDeletes, { namespace })).toBe(1);
    await settle();
    expect(await t.query(api.memories.deletionStatus, { namespace })).toEqual({ state: "idle", pending: 0, failed: 0 });
    expect(server.stored(namespace)).toEqual([]);
    expect(await rows()).toEqual([]);
  });

  test("a 404 that is not the server's own answer does not count as deleted", async () => {
    const { t, server, settle } = setup();
    const { documentId } = await t.mutation(api.memories.add, { namespace, messages: note("Keeps bees") });
    await settle();
    server.failNext(404);
    await t.mutation(api.memories.remove, { namespace, documentId });
    await settle();
    expect(await t.query(api.memories.deletionStatus, { namespace })).toMatchObject({ state: "failed", failed: 1 });
    expect(server.stored(namespace)).toHaveLength(1);
  });

  test("a namespace is emptied, and adds wait until it is done", async () => {
    const { t, server, settle, rows } = setup();
    for (const content of ["Likes jazz", "Hates mornings", "Owns a boat"]) {
      await t.mutation(api.memories.add, { namespace, messages: note(content) });
    }
    await t.mutation(api.memories.add, { namespace: "user_2", messages: note("Likes jazz too") });
    await settle();

    await t.mutation(api.memories.deleteNamespace, { namespace });
    await expect(t.mutation(api.memories.add, { namespace, messages: note("Too early") })).rejects.toThrow(
      "being deleted",
    );
    expect((await t.query(api.memories.deletionStatus, { namespace })).state).toBe("deleting");
    await settle();

    expect(await t.query(api.memories.list, { namespace })).toEqual([]);
    expect(server.stored(namespace)).toEqual([]);
    expect(await t.query(api.memories.list, { namespace: "user_2" })).toHaveLength(1);
    expect(server.stored("user_2")).toHaveLength(1);
    expect(await rows()).toHaveLength(1);
    expect((await t.query(api.memories.deletionStatus, { namespace })).state).toBe("idle");
    await t.mutation(api.memories.add, { namespace, messages: note("Welcome back") });
  });
});

describe("replacing", () => {
  test("the new text takes over and the old text is forgotten", async () => {
    const { t, server, settle, ops } = setup();
    const old = await t.mutation(api.memories.add, { namespace, messages: note("Lives in Lisbon") });
    await settle();
    const next = await t.mutation(api.memories.add, {
      namespace,
      messages: note("Lives in Porto"),
      replaces: old.documentId,
    });
    expect(await t.query(api.memories.list, { namespace })).toHaveLength(2);
    await settle();

    const docs = await t.query(api.memories.list, { namespace });
    expect(docs.map((doc) => doc.documentId)).toEqual([next.documentId]);
    expect(ops()).toEqual(["save", "save", "forget"]);
    expect(server.requests[1].supersedes).toBe("evt_convex:" + old.documentId);
    expect(server.requests[2].id).toBe("evt_convex:" + old.documentId);
    expect(server.stored(namespace).map((row) => row.messages[0].content)).toEqual(["Lives in Porto"]);
  });

  test("a replacement that fails leaves the old memory in place", async () => {
    const { t, server, settle } = setup();
    const old = await t.mutation(api.memories.add, { namespace, messages: note("Lives in Lisbon") });
    await settle();
    server.failNext(403);
    const next = await t.mutation(api.memories.add, {
      namespace,
      messages: note("Lives in Porto"),
      replaces: old.documentId,
    });
    await settle();
    expect(await t.query(api.memories.get, { namespace, documentId: next.documentId })).toMatchObject({ status: "failed" });
    expect(await t.query(api.memories.get, { namespace, documentId: old.documentId })).toMatchObject({ status: "saved" });
    expect(server.stored(namespace).map((row) => row.messages[0].content)).toEqual(["Lives in Lisbon"]);
  });

  test("only a saved memory of the same namespace can be replaced", async () => {
    const { t, settle } = setup();
    const pending = await t.mutation(api.memories.add, { namespace, messages: note("Lives in Lisbon") });
    const replace = (target: string, where = namespace) =>
      t.mutation(api.memories.add, { namespace: where, messages: note("Lives in Porto"), replaces: target });
    await expect(replace(pending.documentId)).rejects.toThrow("Only a saved memory");
    await settle();
    await expect(replace(pending.documentId, "user_2")).rejects.toThrow("Only a saved memory");
    await expect(replace("not-an-id")).rejects.toThrow("Only a saved memory");
  });
});

describe("scopes", () => {
  test("a namespace cannot read or remove another namespace's document", async () => {
    const { t, settle } = setup();
    const { documentId } = await t.mutation(api.memories.add, { namespace, messages: note("Secret of user 1") });
    await settle();
    const other = { namespace: "user_2", documentId };
    expect(await t.query(api.memories.get, other)).toBeNull();
    expect(await t.mutation(api.memories.remove, other)).toBe(false);
    expect(await t.mutation(api.memories.retry, other)).toBe(false);
    expect(await t.query(api.memories.list, { namespace: "user_2" })).toEqual([]);
    expect((await t.action(api.recall.search, { namespace: "user_2", query: "secret" })).results).toEqual([]);
    expect(await t.query(api.memories.get, { namespace, documentId })).toMatchObject({ status: "saved" });
  });

  test("a team is a separate scope and travels with every request", async () => {
    const { t, server, settle } = setup();
    const team = "atlas";
    const { documentId } = await t.mutation(api.memories.add, { namespace, team, messages: note("Ship on Friday") });
    await settle();
    expect(server.requests[0]).toMatchObject({ op: "save", project: namespace, team });
    expect(await t.query(api.memories.list, { namespace })).toEqual([]);
    expect(await t.query(api.memories.list, { namespace, team })).toHaveLength(1);
    expect((await t.action(api.recall.search, { namespace, query: "Friday" })).results).toEqual([]);
    expect((await t.action(api.recall.search, { namespace, team, query: "Friday" })).results).toHaveLength(1);

    await t.mutation(api.memories.remove, { namespace, team, documentId });
    await settle();
    expect(server.requests.at(-1)).toMatchObject({ op: "forget", project: namespace, team });
  });

  test("list filters by session and returns the newest first", async () => {
    const { t, settle } = setup();
    for (const [content, session] of [
      ["First", "a"],
      ["Second", "b"],
      ["Third", "a"],
    ]) {
      await t.mutation(api.memories.add, { namespace, messages: note(content), session });
    }
    await settle();
    const contents = (docs: Array<{ messages: Array<{ content: string }> }>) => docs.map((doc) => doc.messages[0].content);
    expect(contents(await t.query(api.memories.list, { namespace }))).toEqual(["Third", "Second", "First"]);
    expect(contents(await t.query(api.memories.list, { namespace, session: "a" }))).toEqual(["Third", "First"]);
    expect(contents(await t.query(api.memories.list, { namespace, limit: 1 }))).toEqual(["Third"]);
  });

  test("invalid input is refused before anything is stored", async () => {
    const { t, rows } = setup();
    const add = (args: Partial<{ namespace: string; team: string; messages: Array<{ role: string; content: string }> }>) =>
      t.mutation(api.memories.add, { namespace, messages: note("Fine"), ...args });
    await expect(add({ namespace: "has space" })).rejects.toThrow("Invalid namespace");
    await expect(add({ namespace: "" })).rejects.toThrow("Invalid namespace");
    await expect(add({ team: "no:colon" })).rejects.toThrow("Invalid team");
    await expect(add({ messages: [] })).rejects.toThrow("at least one message");
    await expect(add({ messages: note("   ") })).rejects.toThrow("is empty");
    await expect(add({ messages: [{ role: "", content: "x" }] })).rejects.toThrow("is empty");
    expect(await rows()).toEqual([]);
  });
});

describe("recall", () => {
  test("search links each passage to its document, and to none for foreign records", async () => {
    const { t, server, settle } = setup();
    const { documentId } = await t.mutation(api.memories.add, {
      namespace,
      messages: [
        { role: "user", content: "Where should the offsite be?", timestamp: 1_000 },
        { role: "assistant", content: "The offsite is booked in Porto.", timestamp: 2_000 },
      ],
      session: "planning",
      summary: "Offsite location",
    });
    await settle();
    // Another client of the same agentmemory project, such as a coding agent.
    await server.fetch(server.url + "/agentmemory/workspace", {
      method: "POST",
      headers: { Authorization: "Bearer " + server.token },
      body: JSON.stringify({ op: "save", project: namespace, messages: note("The offsite budget is 5,000 euros.") }),
    });

    const { results, indexedSessions } = await t.action(api.recall.search, { namespace, query: "offsite Porto" });
    expect(indexedSessions).toBe(2);
    expect(results[0]).toMatchObject({
      documentId,
      sourceId: "evt_convex:" + documentId,
      role: "assistant",
      content: "The offsite is booked in Porto.",
      session: "planning",
      message: 1,
      date: new Date(2_000).toISOString(),
    });
    expect(results.find((row) => row.content.includes("budget"))?.documentId).toBeNull();
    expect(results.find((row) => row.message === 0 && row.documentId === documentId)?.summary).toBe("Offsite location");

    const limited = await t.action(api.recall.search, { namespace, query: "offsite", limit: 1, session: "planning" });
    expect(limited.results).toHaveLength(1);
    expect(server.requests.at(-1)).toEqual({ op: "search", project: namespace, query: "offsite", limit: 1, session: "planning" });
  });

  test("window returns the passages around a result", async () => {
    const { t, settle } = setup();
    const { documentId } = await t.mutation(api.memories.add, {
      namespace,
      messages: ["One", "Two", "Three", "Four"].map((content) => ({ role: "user", content })),
    });
    await settle();
    const window = await t.action(api.recall.window, {
      namespace,
      sourceId: "evt_convex:" + documentId,
      message: 2,
      before: 1,
      after: 0,
    });
    expect(window.passages.map((row) => row.content)).toEqual(["Two", "Three"]);
    expect(window).toMatchObject({ hasBefore: true, hasAfter: true });
    expect(window.passages[0].documentId).toBe(documentId);
  });

  test("search reports a refusal by its status and never by its body", async () => {
    const { t, server } = setup();
    server.failNext(401);
    await expect(t.action(api.recall.search, { namespace, query: "anything" })).rejects.toThrow("401");
    await expect(t.action(api.recall.search, { namespace, query: " " })).rejects.toThrow("is empty");
    await expect(t.action(api.recall.search, { namespace, query: "x", limit: 0 })).rejects.toThrow("limit");
    await expect(t.action(api.recall.search, { namespace, query: "x", from: 2, until: 1 })).rejects.toThrow("earlier");
  });

  test("check describes the connection without throwing", async () => {
    const { t, server } = setup();
    expect(await t.action(api.recall.check, { namespace })).toMatchObject({ ok: true, status: 200 });
    server.failNext(503);
    expect(await t.action(api.recall.check, { namespace })).toMatchObject({ ok: false, status: 503 });
    vi.stubEnv("AGENTMEMORY_WORKSPACE_TOKEN", "short");
    const short = await t.action(api.recall.check, { namespace });
    expect(short).toMatchObject({ ok: false, status: null });
    expect(short.message).toContain("32 to 512");
    vi.stubEnv("AGENTMEMORY_URL", server.url + "/agentmemory");
    expect((await t.action(api.recall.check, { namespace })).message).toContain("server origin");
  });
});
