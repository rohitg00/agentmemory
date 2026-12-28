/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, describe, expect, test, vi } from "vitest";
import { fakeAgentMemory } from "../testing/fake.js";
import { api, internal } from "./_generated/api.js";
import type { Id } from "./_generated/dataModel.js";
import { LIST_BYTES, MAX_FORGET_ATTEMPTS, MAX_SAVE_ATTEMPTS } from "./limits.js";
import { orderKey } from "./paging.js";
import schema from "./schema.js";

const modules = import.meta.glob("./**/*.ts");
const namespace = "user_1";
const note = (content: string) => [{ role: "user", content }];

function setup({ principals, ...options }: { transactionLimits?: boolean; principals?: Record<string, string> } = {}) {
  vi.useFakeTimers();
  const server = fakeAgentMemory({ principals });
  vi.stubGlobal("fetch", server.fetch);
  vi.stubEnv("AGENTMEMORY_URL", server.url);
  vi.stubEnv("AGENTMEMORY_WORKSPACE_TOKEN", server.token);
  const t = convexTest({ schema, modules, ...options });
  const settle = () => t.finishAllScheduledFunctions(vi.runAllTimers);
  // Every row the component holds for its memories.
  const rows = () =>
    t.run(async (ctx) => [
      ...(await ctx.db.query("memories").collect()),
      ...(await ctx.db.query("payloads").collect()),
      ...(await ctx.db.query("forgotten").collect()),
      ...(await ctx.db.query("receipts").collect()),
    ]);
  // Runs what is due now, without skipping ahead to later timers.
  const step = async () => {
    vi.advanceTimersByTime(1);
    await t.finishInProgressScheduledFunctions();
  };
  const ops = () => server.requests.map((request) => request.op);
  return { t, server, settle, step, rows, ops };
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
    expect(await t.query(api.memories.get, { namespace, documentId })).toMatchObject({ status: "pending", attempts: 1 });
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
    const { t, server, settle, step } = setup();
    const args = { namespace, messages: note("Likes tea"), requestId: "signup-42" };
    const first = await t.mutation(api.memories.add, args);
    const second = await t.mutation(api.memories.add, args);
    expect(second).toEqual({ documentId: first.documentId, deduplicated: true });
    await settle();
    expect(server.requests).toHaveLength(1);

    // A removed document keeps answering for its request ID, while the server
    // forgets it and after that. A late replay must not add the text again.
    await t.mutation(api.memories.remove, { namespace, documentId: first.documentId });
    expect(await t.mutation(api.memories.add, args)).toEqual({ documentId: first.documentId, deduplicated: true });
    await step();
    expect(server.stored(namespace)).toEqual([]);
    expect(await t.mutation(api.memories.add, args)).toEqual({ documentId: first.documentId, deduplicated: true });
    expect(await t.query(api.memories.list, { namespace })).toEqual([]);

    // Days later the request ID is free again.
    await settle();
    const later = await t.mutation(api.memories.add, args);
    expect(later.deduplicated).toBe(false);
    expect(later.documentId).not.toBe(first.documentId);
    await settle();
  });

  test("an answer that breaks off while it is read counts as a network failure", async () => {
    const { t, server, settle } = setup();
    let broken = 1;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const answer = await server.fetch(input, init);
      if (broken-- <= 0) return answer;
      const body = new ReadableStream({ pull: (controller) => controller.error(new TypeError("terminated")) });
      return new Response(body, { status: answer.status });
    });
    const { documentId } = await t.mutation(api.memories.add, { namespace, messages: note("Reads on trains") });
    await settle();
    expect(await t.query(api.memories.get, { namespace, documentId })).toMatchObject({ status: "saved", attempts: 2 });
    expect(server.stored(namespace)).toHaveLength(1);

    broken = 1;
    expect(await t.action(api.recall.check, { namespace })).toEqual({
      ok: false,
      status: null,
      message: "Could not reach agentmemory.",
    });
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
    expect(await t.mutation(internal.memories.begin, { memoryId, queued: 1 })).toMatchObject({ kind: "save" });
    await t.mutation(internal.memories.stalled, { memoryId, queued: 1, confirm: true });
    expect((await t.query(api.memories.get, { namespace, documentId }))?.error).toContain("did not answer");
    await settle();
    expect(await t.query(api.memories.get, { namespace, documentId })).toMatchObject({ status: "saved", attempts: 2 });
    expect(server.requests).toHaveLength(1);
    expect(server.stored(namespace)).toHaveLength(1);
  });

  test("an action that never starts is queued again by its check", async () => {
    const { t, server, settle } = setup();
    const { documentId } = await t.mutation(api.memories.add, { namespace, messages: note("Drinks oat milk") });
    // The scheduler drops the action before any of its code runs.
    await t.run(async (ctx) => {
      for (const job of await ctx.db.system.query("_scheduled_functions").collect()) {
        if (job.name.includes("deliver")) await ctx.scheduler.cancel(job._id);
      }
    });
    await settle();
    expect(await t.query(api.memories.get, { namespace, documentId })).toMatchObject({ status: "saved", attempts: 2 });
    expect(server.requests).toHaveLength(1);
  });

  test("a save answered without a readable result is not taken for a refusal", async () => {
    const { t, server, settle, rows, ops } = setup();
    // The server stores the record, and every answer is lost on the way back.
    server.failNext(...Array.from({ length: MAX_SAVE_ATTEMPTS }, () => "unreadable" as const));
    const { documentId } = await t.mutation(api.memories.add, { namespace, messages: note("Has a peanut allergy") });
    await settle();
    const failed = await t.query(api.memories.get, { namespace, documentId });
    expect(failed).toMatchObject({ status: "failed", attempts: MAX_SAVE_ATTEMPTS });
    expect(failed?.error).toContain("without a readable result");
    expect(server.stored(namespace)).toHaveLength(1);

    await t.mutation(api.memories.remove, { namespace, documentId });
    await settle();
    expect(ops().slice(MAX_SAVE_ATTEMPTS)).toEqual(["save", "forget"]);
    expect(server.stored(namespace)).toEqual([]);
    expect(await rows()).toEqual([]);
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

  test("a 200 that is not the server's own answer does not count as deleted", async () => {
    const { t, server, settle } = setup();
    const { documentId } = await t.mutation(api.memories.add, { namespace, messages: note("Keeps chickens") });
    await settle();
    server.failNext(...Array.from({ length: MAX_FORGET_ATTEMPTS }, () => 200));
    await t.mutation(api.memories.remove, { namespace, documentId });
    await settle();
    expect(await t.query(api.memories.deletionStatus, { namespace })).toEqual({ state: "failed", pending: 0, failed: 1 });
    expect(server.stored(namespace)).toHaveLength(1);

    await t.mutation(api.memories.retryDeletes, { namespace });
    await settle();
    expect(server.stored(namespace)).toEqual([]);
  });

  test("a namespace stays closed until the server has confirmed every delete", async () => {
    const { t, server, settle, rows } = setup();
    for (const content of ["Likes jazz", "Owns a boat"]) {
      await t.mutation(api.memories.add, { namespace, messages: note(content) });
    }
    await settle();
    server.failNext(403);
    await t.mutation(api.memories.deleteNamespace, { namespace });
    await settle();
    expect(await t.query(api.memories.deletionStatus, { namespace })).toEqual({ state: "failed", pending: 0, failed: 1 });
    expect(server.stored(namespace)).toHaveLength(1);
    await expect(t.mutation(api.memories.add, { namespace, messages: note("Too early") })).rejects.toThrow(
      "being deleted",
    );

    expect(await t.mutation(api.memories.retryDeletes, { namespace })).toBe(1);
    await settle();
    expect(await t.query(api.memories.deletionStatus, { namespace })).toEqual({ state: "idle", pending: 0, failed: 0 });
    expect(server.stored(namespace)).toEqual([]);
    expect(await rows()).toEqual([]);
    await t.mutation(api.memories.add, { namespace, messages: note("Welcome back") });
  });

  test("an emptied namespace keeps no request IDs", async () => {
    const { t, settle, step, rows } = setup();
    const args = { namespace, messages: note("Likes tea"), requestId: "signup-42" };
    const first = await t.mutation(api.memories.add, args);
    await settle();
    await t.mutation(api.memories.remove, { namespace, documentId: first.documentId });
    await step();
    const receipts = async () => (await rows()).filter((row) => "requestId" in row && !("payload" in row));
    expect(await receipts()).toHaveLength(1);

    await t.mutation(api.memories.deleteNamespace, { namespace });
    await step();
    expect(await receipts()).toEqual([]);
    expect((await t.query(api.memories.deletionStatus, { namespace })).state).toBe("idle");
    expect((await t.mutation(api.memories.add, args)).deduplicated).toBe(false);
    await settle();
  });

  test("a namespace is emptied, and adds wait until it is done", async () => {
    const { t, server, settle, rows } = setup();
    for (const content of ["Likes jazz", "Hates mornings", "Owns a boat"]) {
      await t.mutation(api.memories.add, { namespace, messages: note(content) });
    }
    await t.mutation(api.memories.add, { namespace: "user_2", messages: note("Likes jazz too") });
    await settle();
    const [{ documentId }] = await t.query(api.memories.list, { namespace, limit: 1 });

    await t.mutation(api.memories.deleteNamespace, { namespace });
    // Nothing is deleted yet, and nothing of the namespace can be read any more.
    expect(server.stored(namespace)).toHaveLength(3);
    expect(await t.query(api.memories.list, { namespace })).toEqual([]);
    expect(await t.query(api.memories.count, { namespace })).toBe(0);
    expect(await t.query(api.memories.get, { namespace, documentId })).toBeNull();
    expect(await t.mutation(api.memories.remove, { namespace, documentId })).toBe(false);
    expect((await t.action(api.recall.search, { namespace, query: "jazz mornings boat" })).results).toEqual([]);
    expect((await t.action(api.recall.search, { namespace: "user_2", query: "jazz" })).results).toHaveLength(1);
    await expect(t.mutation(api.memories.add, { namespace, messages: note("Too early") })).rejects.toThrow(
      "being deleted",
    );
    expect((await t.query(api.memories.deletionStatus, { namespace })).state).toBe("deleting");
    await settle();

    expect(await t.query(api.memories.list, { namespace })).toEqual([]);
    expect(server.stored(namespace)).toEqual([]);
    expect(await t.query(api.memories.list, { namespace: "user_2" })).toHaveLength(1);
    expect(server.stored("user_2")).toHaveLength(1);
    expect((await rows()).filter((row) => "payload" in row)).toHaveLength(1);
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
    expect(server.requests[2].id).toBe("evt_convex:" + old.documentId);
    expect(server.stored(namespace).map((row) => row.messages[0].content)).toEqual(["Lives in Porto"]);
  });

  test("the old text leaves recall as soon as the new text is saved", async () => {
    const { t, server, settle } = setup();
    const old = await t.mutation(api.memories.add, { namespace, messages: note("Lives in Lisbon") });
    await settle();
    const next = await t.mutation(api.memories.add, {
      namespace,
      messages: note("Lives in Porto"),
      replaces: old.documentId,
    });
    // The new text is saved, then the server refuses to forget the old text.
    vi.advanceTimersByTime(1);
    await t.finishInProgressScheduledFunctions();
    server.failNext(403);
    await settle();
    expect(await t.query(api.memories.get, { namespace, documentId: next.documentId })).toMatchObject({ status: "saved" });
    expect(server.stored(namespace)).toHaveLength(2);
    const { results } = await t.action(api.recall.search, { namespace, query: "lives" });
    expect(results.map((row) => row.content)).toEqual(["Lives in Porto"]);
    expect(await t.query(api.memories.deletionStatus, { namespace })).toMatchObject({ state: "failed", failed: 1 });
  });

  test("removing a replacement whose save got no answer keeps the original", async () => {
    const { t, server, settle, ops } = setup();
    const old = await t.mutation(api.memories.add, { namespace, messages: note("Lives in Lisbon") });
    await settle();
    server.failNext(...Array.from({ length: MAX_SAVE_ATTEMPTS }, () => "network" as const));
    const next = await t.mutation(api.memories.add, {
      namespace,
      messages: note("Lives in Porto"),
      replaces: old.documentId,
    });
    await settle();
    expect(await t.query(api.memories.get, { namespace, documentId: next.documentId })).toMatchObject({ status: "failed" });

    await t.mutation(api.memories.remove, { namespace, documentId: next.documentId });
    await settle();
    // The replacement is sent once more to learn its ID, then it is forgotten.
    expect(ops().slice(-2)).toEqual(["save", "forget"]);
    expect(await t.query(api.memories.get, { namespace, documentId: old.documentId })).toMatchObject({ status: "saved" });
    expect(server.stored(namespace).map((row) => row.messages[0].content)).toEqual(["Lives in Lisbon"]);
    const { results } = await t.action(api.recall.search, { namespace, query: "Lisbon" });
    expect(results).toMatchObject([{ documentId: old.documentId, content: "Lives in Lisbon" }]);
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

  test("a second replacement waits until the first one is settled", async () => {
    const { t, server, settle } = setup();
    const old = await t.mutation(api.memories.add, { namespace, messages: note("Lives in Lisbon") });
    await settle();
    const replace = (content: string) =>
      t.mutation(api.memories.add, { namespace, messages: note(content), replaces: old.documentId });
    await replace("Lives in Porto");
    await expect(replace("Lives in Braga")).rejects.toThrow("still being saved");
    await settle();
    expect(server.stored(namespace).map((row) => row.messages[0].content)).toEqual(["Lives in Porto"]);
    // The original is gone now, so a new edit has to replace the current text.
    await expect(replace("Lives in Braga")).rejects.toThrow("Only a saved memory");
  });

  test("a failed replacement gives way to a newer one", async () => {
    const { t, server, settle } = setup();
    const old = await t.mutation(api.memories.add, { namespace, messages: note("Lives in Lisbon") });
    await settle();
    const replace = (content: string) =>
      t.mutation(api.memories.add, { namespace, messages: note(content), replaces: old.documentId });
    server.failNext(403);
    const porto = await replace("Lives in Porto");
    await settle();
    const braga = await replace("Lives in Braga");
    // The failed one is gone at once and cannot be sent again.
    expect(await t.query(api.memories.get, { namespace, documentId: porto.documentId })).toBeNull();
    expect(await t.mutation(api.memories.retry, { namespace, documentId: porto.documentId })).toBe(false);
    await settle();

    expect((await t.query(api.memories.list, { namespace })).map((doc) => doc.documentId)).toEqual([braga.documentId]);
    expect(server.stored(namespace).map((row) => row.messages[0].content)).toEqual(["Lives in Braga"]);
  });

  test("an older request replayed after a newer replacement does not override it", async () => {
    const { t, server, settle, step } = setup();
    const old = await t.mutation(api.memories.add, { namespace, messages: note("Lives in Lisbon") });
    await settle();
    const edit = (content: string, requestId: string) =>
      t.mutation(api.memories.add, { namespace, messages: note(content), replaces: old.documentId, requestId });
    // Both edits fail, the second one after the first gave way to it.
    server.failNext(403);
    const porto = await edit("Lives in Porto", "edit-1");
    await step();
    server.failNext(403);
    const braga = await edit("Lives in Braga", "edit-2");
    await step();
    expect(await t.query(api.memories.get, { namespace, documentId: braga.documentId })).toMatchObject({ status: "failed" });

    // The first request arrives once more. It adds nothing and removes nothing.
    expect(await edit("Lives in Porto", "edit-1")).toEqual({ documentId: porto.documentId, deduplicated: true });
    expect((await t.query(api.memories.list, { namespace })).map((doc) => doc.documentId)).toEqual([
      braga.documentId,
      old.documentId,
    ]);
    expect(await t.mutation(api.memories.retry, { namespace, documentId: braga.documentId })).toBe(true);
    await step();
    await step();
    expect(server.stored(namespace).map((row) => row.messages[0].content)).toEqual(["Lives in Braga"]);
    await settle();
  });

  test("a failed replacement whose text reached the server is forgotten there", async () => {
    const { t, server, settle, rows } = setup();
    const old = await t.mutation(api.memories.add, { namespace, messages: note("Lives in Lisbon") });
    await settle();
    const replace = (content: string) =>
      t.mutation(api.memories.add, { namespace, messages: note(content), replaces: old.documentId });
    // The server stores this replacement, and every answer is lost.
    server.failNext(...Array.from({ length: MAX_SAVE_ATTEMPTS }, () => "unreadable" as const));
    const porto = await replace("Lives in Porto");
    await settle();
    expect(server.stored(namespace).map((row) => row.messages[0].content).sort()).toEqual([
      "Lives in Lisbon",
      "Lives in Porto",
    ]);
    const memoryId = (await rows()).find((row) => row._id === porto.documentId)!._id as Id<"memories">;

    const braga = await replace("Lives in Braga");
    // Until the server record of the failed one is found, recall holds back
    // every passage that is not linked to a document.
    const recalled = await t.action(api.recall.search, { namespace, query: "lives" });
    expect(recalled.results.map((row) => row.content)).toEqual(["Lives in Lisbon"]);
    await settle();
    expect((await t.query(api.memories.list, { namespace })).map((doc) => doc.documentId)).toEqual([braga.documentId]);
    expect(server.stored(namespace).map((row) => row.messages[0].content)).toEqual(["Lives in Braga"]);

    // One of the lost answers arrives after all, and changes nothing.
    await t.mutation(internal.memories.finish, {
      memoryId,
      kind: "save",
      queued: MAX_SAVE_ATTEMPTS,
      uncertainBefore: true,
      result: "ok",
      remoteId: "evt_convex:" + porto.documentId,
    });
    await settle();
    expect((await t.query(api.memories.list, { namespace })).map((doc) => doc.documentId)).toEqual([braga.documentId]);
    expect(await rows()).toHaveLength(2);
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
    const [newest] = await t.query(api.memories.list, { namespace, limit: 1 });
    expect(contents([newest])).toEqual(["Third"]);
    const after = ({ createdAt, documentId }: { createdAt: number; documentId: string }) => ({ createdAt, documentId });
    const older = await t.query(api.memories.list, { namespace, before: after(newest) });
    expect(contents(older)).toEqual(["Second", "First"]);
    expect(await t.query(api.memories.list, { namespace, before: after(older[1]) })).toEqual([]);
    // A page that is full in every status still pages through all documents.
    const one = await t.query(api.memories.list, { namespace, limit: 1, before: after(newest) });
    expect(contents(one)).toEqual(["Second"]);
    expect(contents(await t.query(api.memories.list, { namespace, limit: 1, before: after(one[0]) }))).toEqual(["First"]);
  });

  test("list orders documents of every status together", async () => {
    const { t, server, settle } = setup();
    await t.mutation(api.memories.add, { namespace, messages: note("Saved") });
    await settle();
    server.failNext(401);
    await t.mutation(api.memories.add, { namespace, messages: note("Failed") });
    await settle();
    await t.mutation(api.memories.add, { namespace, messages: note("Pending") });
    const docs = await t.query(api.memories.list, { namespace });
    expect(docs.map((doc) => [doc.messages[0].content, doc.status])).toEqual([
      ["Pending", "pending"],
      ["Failed", "failed"],
      ["Saved", "saved"],
    ]);
    await settle();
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

  test("a removed memory whose server record is not identified yet stays out of recall", async () => {
    const { t, server, settle } = setup();
    await t.mutation(api.memories.add, { namespace, messages: note("The offsite is in Porto.") });
    await settle();
    await server.fetch(server.url + "/agentmemory/workspace", {
      method: "POST",
      headers: { Authorization: "Bearer " + server.token },
      body: JSON.stringify({ op: "save", project: namespace, messages: note("The offsite budget is 5,000 euros.") }),
    });
    // The server stores this memory, and the component never learns its ID.
    server.failNext(...Array.from({ length: MAX_SAVE_ATTEMPTS }, () => "unreadable" as const));
    const lost = await t.mutation(api.memories.add, { namespace, messages: note("The offsite door code is 4821.") });
    await settle();
    const contents = async () =>
      (await t.action(api.recall.search, { namespace, query: "offsite" })).results.map((row) => row.content).sort();
    expect(await contents()).toHaveLength(3);

    await t.mutation(api.memories.remove, { namespace, documentId: lost.documentId });
    // Only passages of this component's documents are safe to return now.
    expect(await contents()).toEqual(["The offsite is in Porto."]);
    await settle();
    expect(await contents()).toEqual(["The offsite budget is 5,000 euros.", "The offsite is in Porto."]);
  });

  test("a search answered before a forget does not bring the text back", async () => {
    const { t, server, settle, rows } = setup();
    const { documentId } = await t.mutation(api.memories.add, { namespace, messages: note("Plays the cello") });
    await settle();
    // The server answers the search. Before the action reads that answer, the
    // memory is removed and the server forgets it.
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const answer = await server.fetch(input, init);
      if (JSON.parse(String(init?.body)).op === "search") {
        await t.mutation(api.memories.remove, { namespace, documentId });
        vi.advanceTimersByTime(1);
        await t.finishInProgressScheduledFunctions();
      }
      return answer;
    });
    expect((await t.action(api.recall.search, { namespace, query: "cello" })).results).toEqual([]);
    expect(server.stored(namespace)).toEqual([]);
    expect((await rows()).map((row) => ("remoteId" in row ? row.remoteId : null))).toEqual(["evt_convex:" + documentId]);
    await settle();
    expect(await rows()).toEqual([]);
  });

  test("a memory whose ID only the delete learned is marked as forgotten too", async () => {
    const { t, server, settle } = setup();
    server.failNext(...Array.from({ length: MAX_SAVE_ATTEMPTS }, () => "unreadable" as const));
    const { documentId } = await t.mutation(api.memories.add, { namespace, messages: note("Plays the cello") });
    await settle();
    expect(await t.query(api.memories.get, { namespace, documentId })).toMatchObject({ status: "failed" });
    expect(server.stored(namespace)).toHaveLength(1);
    // The server answers the search. Before the action reads that answer, the
    // memory is removed: the delete learns the record's ID and forgets it.
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const answer = await server.fetch(input, init);
      if (JSON.parse(String(init?.body)).op === "search") {
        await t.mutation(api.memories.remove, { namespace, documentId });
        vi.advanceTimersByTime(1);
        await t.finishInProgressScheduledFunctions();
      }
      return answer;
    });
    expect((await t.action(api.recall.search, { namespace, query: "cello" })).results).toEqual([]);
    expect(server.stored(namespace)).toEqual([]);
    await settle();
  });

  test("a delete that never learns the ID still keeps a late passage out", async () => {
    const { t, server, settle, step } = setup();
    await t.mutation(api.memories.add, { namespace, messages: note("Owns a cello shop") });
    await settle();
    server.failNext(...Array.from({ length: MAX_SAVE_ATTEMPTS }, () => "unreadable" as const));
    const { documentId } = await t.mutation(api.memories.add, { namespace, messages: note("Plays the cello") });
    await settle();
    // The server answers the search. Before the action reads that answer,
    // another client forgets the record, and the memory is removed here. The
    // delete sends the save again and only hears that the record is forgotten.
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const answer = await server.fetch(input, init);
      if (JSON.parse(String(init?.body)).op === "search") {
        await server.fetch(server.url + "/agentmemory/workspace", {
          method: "POST",
          headers: { Authorization: "Bearer " + server.token },
          body: JSON.stringify({ op: "forget", project: namespace, id: "evt_convex:" + documentId }),
        });
        await t.mutation(api.memories.remove, { namespace, documentId });
        await step();
        expect(await t.query(api.memories.deletionStatus, { namespace })).toMatchObject({ state: "idle" });
      }
      return answer;
    });
    const { results } = await t.action(api.recall.search, { namespace, query: "cello" });
    expect(results.map((row) => row.content)).toEqual(["Owns a cello shop"]);
    await settle();
  });

  test("a removed memory does not crowd a visible one out of the results", async () => {
    const { t, server, settle } = setup();
    const add = (content: string) =>
      t.mutation(api.memories.add, { namespace, session: "standup", messages: note(content) });
    const gone = await add("Standup is at nine");
    await add("Standup notes are in the wiki");
    await settle();
    // The server refuses to forget, so the removed record stays there and
    // still ranks first.
    server.failNext(403);
    await t.mutation(api.memories.remove, { namespace, documentId: gone.documentId });
    await settle();
    expect(server.stored(namespace)).toHaveLength(2);
    const found = async (options: { limit?: number; groupBy?: "session" }) =>
      (await t.action(api.recall.search, { namespace, query: "standup", ...options })).results.map((row) => row.content);

    expect(await found({ groupBy: "session" })).toEqual(["Standup notes are in the wiki"]);
    expect(await found({ limit: 1 })).toEqual(["Standup notes are in the wiki"]);
    // The second request names the dropped passage.
    expect(server.requests.at(-1)).toEqual({
      op: "search",
      project: namespace,
      query: "standup",
      limit: 1,
      exclude: ["evt_convex:" + gone.documentId + ".0.0"],
    });
  });

  test("a visible passage found through a removed one is kept", async () => {
    const { t, server, settle } = setup();
    const add = (content: string) =>
      t.mutation(api.memories.add, { namespace, session: "shipping", messages: note(content) });
    const gone = await add("Marzipan shipment");
    const kept = await add("It arrives Friday.");
    await settle();
    server.failNext(403);
    await t.mutation(api.memories.remove, { namespace, documentId: gone.documentId });
    await settle();

    // The server finds the visible note only next to the removed one. Asked
    // again without the removed passage, it finds nothing.
    const { results } = await t.action(api.recall.search, { namespace, query: "Marzipan" });
    expect(results).toMatchObject([
      { documentId: kept.documentId, content: "It arrives Friday.", relation: "neighbor" },
    ]);
    expect(server.requests.at(-1)).toMatchObject({ op: "search", exclude: ["evt_convex:" + gone.documentId + ".0.0"] });
  });

  test("answers of several rounds keep the limit and the grouping", async () => {
    const { t, server, settle } = setup();
    const add = (session: string, content: string) => t.mutation(api.memories.add, { namespace, session, messages: note(content) });
    const gone = await add("monday", "Standup standup at nine");
    await add("monday", "Bring the laptop.");
    await add("tuesday", "Standup is cancelled");
    await add("tuesday", "Standup notes are in the wiki");
    await settle();
    server.failNext(403);
    await t.mutation(api.memories.remove, { namespace, documentId: gone.documentId });
    await settle();
    const found = async (options: { limit?: number; groupBy?: "session" }) =>
      (await t.action(api.recall.search, { namespace, query: "standup", ...options })).results.map((row) => row.content);

    // Without a limit the first answer holds the neighbor of the removed
    // passage, and it stays.
    expect(await found({})).toEqual(["Standup is cancelled", "Standup notes are in the wiki", "Bring the laptop."]);
    expect(await found({ limit: 2 })).toEqual(["Standup is cancelled", "Standup notes are in the wiki"]);
    // One passage per session. The removed passage stood for Monday in the
    // first answer, and no other Monday passage matches without it.
    expect(await found({ groupBy: "session" })).toEqual(["Standup is cancelled"]);
  });

  test("grouped recall keeps two authors with the same session name apart", async () => {
    const bob = "bob-workspace-token-0123456789abcdef0123";
    const { t, server, settle } = setup({ principals: { [bob]: "bob" } });
    const team = "atlas";
    const add = (session: string, content: string) =>
      t.mutation(api.memories.add, { namespace, team, session, messages: note(content) });
    const gone = await add("standup", "Review of the standup");
    const mine = await add("review", "Review of the launch plan");
    await settle();
    // Another member of the team uses the same session name.
    await server.fetch(server.url + "/agentmemory/workspace", {
      method: "POST",
      headers: { Authorization: "Bearer " + bob },
      body: JSON.stringify({ op: "save", project: namespace, team, session: "review", messages: note("Review notes from Bob") }),
    });
    server.failNext(403);
    await t.mutation(api.memories.remove, { namespace, team, documentId: gone.documentId });
    await settle();

    // The removed passage ranks first, so the search is asked again.
    const { results } = await t.action(api.recall.search, { namespace, team, query: "review", groupBy: "session" });
    expect(results.map((row) => [row.author, row.content, row.documentId])).toEqual([
      ["convex-app", "Review of the launch plan", mine.documentId],
      ["bob", "Review notes from Bob", null],
    ]);
  });

  test("a grouped refill ranks by the last answer", async () => {
    const { t, server, settle } = setup();
    const add = (session: string, content: string) =>
      t.mutation(api.memories.add, { namespace, session, messages: note(content) });
    const first = await add("one", "alpha beta gamma one");
    const second = await add("two", "alpha beta gamma two");
    await add("three", "alpha beta");
    await add("four", "alpha");
    await settle();
    server.failNext(403, 403);
    await t.mutation(api.memories.remove, { namespace, documentId: first.documentId });
    await t.mutation(api.memories.remove, { namespace, documentId: second.documentId });
    await settle();

    // The first answer holds the two removed conversations and "alpha beta"
    // in third place. The second answer ranks "alpha beta" first.
    const { results } = await t.action(api.recall.search, {
      namespace,
      query: "alpha beta gamma",
      groupBy: "session",
      limit: 3,
      expand: false,
    });
    expect(results.map((row) => row.content)).toEqual(["alpha beta", "alpha"]);
  });

  test("a memory removed between two answers takes no place in the page", async () => {
    const { t, server, settle } = setup();
    const add = (content: string) => t.mutation(api.memories.add, { namespace, messages: note(content) });
    const gone = await add("alpha beta gamma delta");
    const early = await add("alpha beta gamma");
    await add("alpha beta");
    await add("alpha");
    await settle();
    server.failNext(403);
    await t.mutation(api.memories.remove, { namespace, documentId: gone.documentId });
    await settle();

    // The first answer holds the removed memory and the best visible one.
    // That one is removed while the search asks again.
    let searches = 0;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (JSON.parse(String(init?.body)).op === "search" && ++searches === 2) {
        await t.mutation(api.memories.remove, { namespace, documentId: early.documentId });
      }
      return await server.fetch(input, init);
    });
    const { results } = await t.action(api.recall.search, { namespace, query: "alpha beta gamma delta", limit: 2 });
    expect(results.map((row) => row.content)).toEqual(["alpha beta", "alpha"]);
    await settle();
  });

  test("a search is asked again a few times at most", async () => {
    const { t, server, settle, ops } = setup();
    const { documentId } = await t.mutation(api.memories.add, {
      namespace,
      messages: ["one", "two", "three", "four"].map((word) => ({ role: "user", content: "Standup " + word })),
    });
    await t.mutation(api.memories.add, { namespace, messages: note("Standup notes are in the wiki") });
    await settle();
    server.failNext(403);
    await t.mutation(api.memories.remove, { namespace, documentId });
    await settle();
    const before = ops().length;
    const { results } = await t.action(api.recall.search, { namespace, query: "standup", limit: 1 });
    // Four passages of the removed memory rank first. Three requests drop three of them.
    expect(results).toEqual([]);
    expect(ops().slice(before)).toEqual(["search", "search", "search"]);
    expect((await t.action(api.recall.search, { namespace, query: "standup" })).results.map((row) => row.content)).toEqual([
      "Standup notes are in the wiki",
    ]);
  });

  test("search follows the time bounds and the grouping of the request", async () => {
    const { t, settle } = setup();
    const turn = (content: string, timestamp?: number) => ({ role: "user", content, timestamp });
    await t.mutation(api.memories.add, {
      namespace,
      session: "monday",
      messages: [turn("Standup at nine", 1_000), turn("Standup moved to ten", 2_000)],
    });
    await t.mutation(api.memories.add, { namespace, session: "tuesday", messages: [turn("Standup is cancelled", 3_000)] });
    await t.mutation(api.memories.add, { namespace, session: "undated", messages: [turn("Standup notes")] });
    await settle();
    const found = async (options: { from?: number; until?: number; groupBy?: "session" }) =>
      (await t.action(api.recall.search, { namespace, query: "standup", ...options })).results.map((row) => row.content);
    expect(await found({})).toHaveLength(4);
    expect(await found({ from: 2_000, until: 3_000 })).toEqual(["Standup moved to ten"]);
    expect(await found({ from: 2_000 })).toEqual(["Standup moved to ten", "Standup is cancelled"]);
    expect(await found({ groupBy: "session" })).toHaveLength(3);
  });

  test("window names a passage the server no longer holds", async () => {
    const { t, settle } = setup();
    const { documentId } = await t.mutation(api.memories.add, { namespace, messages: note("Plays the cello") });
    await settle();
    await t.mutation(api.memories.remove, { namespace, documentId });
    await settle();
    await expect(
      t.action(api.recall.window, { namespace, sourceId: "evt_convex:" + documentId, message: 0 }),
    ).rejects.toThrow("does not hold that passage");
  });

  test("search reports a refusal by its status and never by its body", async () => {
    const { t, server } = setup();
    server.failNext(401);
    await expect(t.action(api.recall.search, { namespace, query: "anything" })).rejects.toThrow("401");
    // A page from something in between is not an empty result.
    server.failNext(200);
    await expect(t.action(api.recall.search, { namespace, query: "anything" })).rejects.toThrow("readable result");
    await expect(t.action(api.recall.search, { namespace, query: " " })).rejects.toThrow("is empty");
    await expect(t.action(api.recall.search, { namespace, query: "x", limit: 0 })).rejects.toThrow("limit");
    await expect(t.action(api.recall.search, { namespace, query: "x", from: 2, until: 1 })).rejects.toThrow("earlier");
  });

  test("check describes the connection without throwing", async () => {
    const { t, server } = setup();
    expect(await t.action(api.recall.check, { namespace })).toMatchObject({ ok: true, status: 200 });
    server.failNext(503);
    expect(await t.action(api.recall.check, { namespace })).toMatchObject({ ok: false, status: 503 });
    server.failNext(200);
    expect(await t.action(api.recall.check, { namespace })).toMatchObject({ ok: false, status: 200 });
    vi.stubEnv("AGENTMEMORY_WORKSPACE_TOKEN", "short");
    const short = await t.action(api.recall.check, { namespace });
    expect(short).toMatchObject({ ok: false, status: null });
    expect(short.message).toContain("32 to 512");
    vi.stubEnv("AGENTMEMORY_URL", server.url + "/agentmemory");
    expect((await t.action(api.recall.check, { namespace })).message).toContain("server origin");
  });
});

// These run with the limits of a real deployment: a function reads and writes
// at most 16 MiB.
describe("large namespaces", () => {
  // Close to the largest memory the component accepts.
  const large = (label: string) => [
    { role: "user", content: label },
    ...Array.from({ length: 4 }, () => ({ role: "assistant", content: "x".repeat(124_000) })),
  ];
  const total = 40;

  test("list, count and deletion stay inside the limits of one function", async () => {
    const { t, server, settle, rows } = setup({ transactionLimits: true });
    for (let index = 0; index < total; index++) {
      await t.mutation(api.memories.add, { namespace, messages: large("Memory " + index) });
    }
    await settle();
    expect(await t.query(api.memories.count, { namespace })).toBe(total);

    const seen: string[] = [];
    let before: { createdAt: number; documentId: string } | undefined;
    for (;;) {
      const page = await t.query(api.memories.list, { namespace, limit: 100, before });
      if (page.length === 0) break;
      const bytes = page.reduce((sum, doc) => sum + JSON.stringify(doc.messages).length, 0);
      expect(bytes).toBeLessThanOrEqual(LIST_BYTES);
      seen.push(...page.map((doc) => doc.messages[0].content));
      before = { createdAt: page.at(-1)!.createdAt, documentId: page.at(-1)!.documentId };
    }
    expect(seen).toEqual(Array.from({ length: total }, (_, index) => "Memory " + (total - 1 - index)));

    await t.mutation(api.memories.deleteNamespace, { namespace });
    await settle();
    expect(await t.query(api.memories.deletionStatus, { namespace })).toEqual({ state: "idle", pending: 0, failed: 0 });
    expect(server.stored(namespace)).toEqual([]);
    expect(await rows()).toEqual([]);
  });

  test("large documents created in the same instant are listed in bounded pages", async () => {
    const { t } = setup({ transactionLimits: true });
    // `add` cannot create two documents with one creation time, so the rows
    // are written here, all with the same time in their list key.
    const instant = 1_000;
    const written: string[] = [];
    for (let index = 0; index < total; index++) {
      written.push(
        await t.run(async (ctx) => {
          const messages = large("Memory " + index);
          const payload = await ctx.db.insert("payloads", { messages });
          const id = await ctx.db.insert("memories", {
            scope: "p:" + namespace,
            namespace,
            status: index % 3 === 0 ? "failed" : "saved",
            payload,
            bytes: JSON.stringify(messages).length,
            attempts: 1,
            queued: 1,
            answered: 1,
            uncertain: false,
            order: "",
          });
          await ctx.db.patch(id, { order: orderKey(instant, id) });
          return id as string;
        }),
      );
    }

    const pages: string[][] = [];
    let before: { createdAt: number; documentId: string } | undefined;
    for (;;) {
      const page = await t.query(api.memories.list, { namespace, limit: 100, before });
      if (page.length === 0) break;
      expect(page.reduce((sum, doc) => sum + JSON.stringify(doc.messages).length, 0)).toBeLessThanOrEqual(LIST_BYTES);
      pages.push(page.map((doc) => doc.documentId));
      before = { createdAt: instant, documentId: page.at(-1)!.documentId };
    }
    expect(pages.map((page) => page.length)).toEqual([8, 8, 8, 8, 8]);
    expect(pages.flat()).toEqual([...written].sort().reverse());

    // A small limit inside the tie loses and repeats nothing either.
    const small: string[] = [];
    let last: string | undefined;
    for (;;) {
      const cursor = last === undefined ? undefined : { createdAt: instant, documentId: last };
      const page: Array<{ documentId: string }> = await t.query(api.memories.list, { namespace, limit: 3, before: cursor });
      if (page.length === 0) break;
      small.push(...page.map((doc) => doc.documentId));
      last = page.at(-1)!.documentId;
    }
    expect(small).toEqual([...written].sort().reverse());
  });

  test("failed deletes of large memories do not block the namespace's functions", async () => {
    const { t, server, settle } = setup({ transactionLimits: true });
    for (let index = 0; index < total; index++) {
      await t.mutation(api.memories.add, { namespace, messages: large("Memory " + index) });
    }
    await settle();
    server.failNext(...Array.from({ length: total }, () => 403));
    await t.mutation(api.memories.deleteNamespace, { namespace });
    await settle();
    expect(await t.query(api.memories.deletionStatus, { namespace })).toEqual({ state: "failed", pending: 0, failed: total });
    expect(await t.query(api.memories.list, { namespace })).toEqual([]);
    expect(await t.query(api.memories.count, { namespace })).toBe(0);

    expect(await t.mutation(api.memories.retryDeletes, { namespace })).toBe(total);
    await settle();
    expect(await t.query(api.memories.deletionStatus, { namespace })).toEqual({ state: "idle", pending: 0, failed: 0 });
    expect(server.stored(namespace)).toEqual([]);
  });
});

describe("the fake endpoint", () => {
  const post = async (server: ReturnType<typeof fakeAgentMemory>, token: string, request: Record<string, unknown>) =>
    (
      await server.fetch(server.url + "/agentmemory/workspace", {
        method: "POST",
        headers: { Authorization: "Bearer " + token },
        body: JSON.stringify({ project: "docs", team: "atlas", ...request }),
      })
    ).json();

  test("two authors never share a record ID", async () => {
    const bob = "bob-workspace-token-0123456789abcdef0123";
    const server = fakeAgentMemory({ principals: { [bob]: "bob" } });
    const save = (token: string, eventId: string) => post(server, token, { op: "save", eventId, messages: note(eventId) });
    const his = await save(bob, "x");
    expect(his.replay).toBe(false);
    // Event IDs of the first author that look like his.
    for (const eventId of ["bob:x", JSON.stringify(["bob", "x"])]) {
      const mine = await save(server.token, eventId);
      expect(mine).toMatchObject({ replay: false });
      expect(mine.id).not.toBe(his.id);
    }
    expect(await save(bob, "x")).toEqual({ id: his.id, replay: true });
    expect(server.stored("docs", "atlas")).toHaveLength(3);
  });

  test("a neighbor is the next passage of the whole conversation", async () => {
    const server = fakeAgentMemory();
    const { id } = await post(server, server.token, {
      op: "save",
      session: "order",
      messages: ["Marzipan order", "Paid by card", "Ships Friday"].map((content, index) => ({
        role: "user",
        content,
        timestamp: 1_000 * (index + 1),
      })),
    });
    const found = async (options: Record<string, unknown>) =>
      (await post(server, server.token, { op: "search", query: "Marzipan", ...options })).results.map(
        (row: { content: string }) => row.content,
      );
    expect(await found({})).toEqual(["Marzipan order", "Paid by card"]);
    // With the neighbor left out, the passage after it does not take its place.
    expect(await found({ exclude: [id + ".1.0"] })).toEqual(["Marzipan order"]);
    expect(await found({ until: 2_000 })).toEqual(["Marzipan order"]);
    expect(await found({ expand: false })).toEqual(["Marzipan order"]);
  });
});
