/// <reference types="vite/client" />
// Runs the component against a real agentmemory server, with real requests.
// Set AGENTMEMORY_URL and AGENTMEMORY_WORKSPACE_TOKEN to a server whose
// workspaces.json holds that token, then run `npm run test:live`. Each run
// uses its own namespace and forgets what it saved.
import { convexTest } from "convex-test";
import { afterAll, describe, expect, test } from "vitest";
import { api } from "./_generated/api.js";
import schema from "./schema.js";

const modules = import.meta.glob("./**/*.ts");
const url = process.env.AGENTMEMORY_URL;
const token = process.env.AGENTMEMORY_WORKSPACE_TOKEN;
const namespace = "convex-live-" + Date.now().toString(36);
const note = (content: string) => [{ role: "user", content }];

const t = convexTest({ schema, modules, transactionLimits: true });

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  for (let attempt = 0; attempt < 300; attempt++) {
    const value = await read();
    if (done(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("The expected state was not reached in 15 seconds.");
}

const document = (documentId: string) => t.query(api.memories.get, { namespace, documentId });
const saved = (documentId: string) => until(() => document(documentId), (doc) => doc?.status !== "pending");
const idle = () =>
  until(
    () => t.query(api.memories.deletionStatus, { namespace }),
    (status) => status.state !== "deleting",
  );
const search = (query: string) => t.action(api.recall.search, { namespace, query });
const rows = () => t.run(async (ctx) => await ctx.db.query("memories").collect());

async function raw(request: Record<string, unknown>) {
  const response = await fetch(url + "/agentmemory/workspace", {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ project: namespace, ...request }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

describe.skipIf(!url || !token)("against a real agentmemory server", () => {
  afterAll(async () => {
    await t.mutation(api.memories.deleteNamespace, { namespace });
    await idle();
  });

  test("the connection check passes", async () => {
    expect(await t.action(api.recall.check, { namespace })).toMatchObject({ ok: true, status: 200 });
  });

  test("a memory is saved, found with its document, and read with its neighbors", async () => {
    const { documentId } = await t.mutation(api.memories.add, {
      namespace,
      session: "planning",
      summary: "Offsite location",
      messages: [
        { role: "user", content: "Where should the offsite be this year?", timestamp: 1_700_000_000_000 },
        { role: "assistant", content: "The offsite is booked in Porto for the first week of June.", timestamp: 1_700_000_060_000 },
      ],
    });
    const doc = await saved(documentId);
    expect(doc).toMatchObject({ status: "saved", attempts: 1 });
    expect(doc?.remoteId).toMatch(/^evt_[0-9a-f]{64}$/);

    const { results } = await search("offsite Porto June");
    const hit = results.find((row) => row.content.includes("Porto"));
    expect(hit).toMatchObject({ documentId, sourceId: doc?.remoteId, session: "planning", role: "assistant", message: 1 });
    expect(hit?.date).toBe(new Date(1_700_000_060_000).toISOString());
    expect(hit?.score).toBeGreaterThan(0);

    const window = await t.action(api.recall.window, {
      namespace,
      sourceId: hit!.sourceId,
      message: hit!.message,
      start: hit!.start,
      before: 1,
      after: 0,
    });
    expect(window.passages.map((row) => row.role)).toEqual(["user", "assistant"]);
    expect(window.passages[0]).toMatchObject({ documentId, summary: "Offsite location" });
  });

  test("a resend of the same memory keeps one record on the server", async () => {
    const { documentId } = await t.mutation(api.memories.add, { namespace, messages: note("The standup moved to 9:30.") });
    const doc = await saved(documentId);
    const replay = await raw({ op: "save", eventId: "convex:" + documentId, messages: note("The standup moved to 9:30.") });
    expect(replay).toEqual({ status: 200, body: { id: doc?.remoteId, replay: true } });
  });

  test("a removed memory is forgotten by the server", async () => {
    const { documentId } = await t.mutation(api.memories.add, { namespace, messages: note("The launch codename is Zephyr.") });
    const doc = await saved(documentId);
    expect((await search("Zephyr")).results).toHaveLength(1);

    expect(await t.mutation(api.memories.remove, { namespace, documentId })).toBe(true);
    expect(await idle()).toEqual({ state: "idle", pending: 0, failed: 0 });
    expect((await search("Zephyr")).results).toEqual([]);
    expect((await raw({ op: "get", id: doc?.remoteId })).status).toBe(404);
    expect(await document(documentId)).toBeNull();
  });

  test("a memory whose save answer was lost is found again and forgotten", async () => {
    const { documentId } = await t.mutation(api.memories.add, { namespace, messages: note("The staging password rotates on Mondays.") });
    const doc = await saved(documentId);
    // The state after a save that landed while its answer never arrived.
    await t.run(async (ctx) => {
      const row = (await ctx.db.query("memories").collect()).find((entry) => entry._id === documentId)!;
      await ctx.db.patch(row._id, { remoteId: undefined, status: "failed", uncertain: true });
    });
    await t.mutation(api.memories.remove, { namespace, documentId });
    expect(await idle()).toMatchObject({ state: "idle" });
    expect((await raw({ op: "get", id: doc?.remoteId })).status).toBe(404);
    expect((await search("staging password")).results).toEqual([]);
  });

  test("the server's own answers for an absent record count as deleted", async () => {
    const first = await t.mutation(api.memories.add, { namespace, messages: note("Record that the server forgets first.") });
    const second = await t.mutation(api.memories.add, { namespace, messages: note("Record whose ID the component lost.") });
    const [one, two] = [await saved(first.documentId), await saved(second.documentId)];
    // Another client forgets both before the component does.
    expect(await raw({ op: "forget", id: one?.remoteId })).toMatchObject({ status: 200 });
    expect(await raw({ op: "forget", id: two?.remoteId })).toMatchObject({ status: 200 });
    expect(await raw({ op: "forget", id: one?.remoteId })).toEqual({ status: 404, body: { error: "Record not found" } });
    await t.run(async (ctx) => {
      const row = (await ctx.db.query("memories").collect()).find((entry) => entry._id === second.documentId)!;
      await ctx.db.patch(row._id, { remoteId: undefined, uncertain: true });
    });

    await t.mutation(api.memories.remove, { namespace, documentId: first.documentId });
    await t.mutation(api.memories.remove, { namespace, documentId: second.documentId });
    // The first delete gets 404 "Record not found", the second 410 "Record forgotten".
    expect(await idle()).toEqual({ state: "idle", pending: 0, failed: 0 });
  });

  test("a replacement takes over in search and the old text is forgotten", async () => {
    const old = await t.mutation(api.memories.add, { namespace, messages: note("The billing provider is Quartzpay.") });
    const before = await saved(old.documentId);
    const next = await t.mutation(api.memories.add, {
      namespace,
      messages: note("The billing provider is Topazpay."),
      replaces: old.documentId,
    });
    expect(await saved(next.documentId)).toMatchObject({ status: "saved" });
    await until(() => document(old.documentId), (doc) => doc === null);
    await idle();

    expect((await search("billing provider Topazpay")).results[0]).toMatchObject({ documentId: next.documentId });
    expect((await search("Quartzpay")).results).toEqual([]);
    expect((await raw({ op: "get", id: before?.remoteId })).status).toBe(404);
  });

  test("a removed memory that the server still holds does not crowd out a visible one", async () => {
    const add = (content: string) =>
      t.mutation(api.memories.add, { namespace, session: "refill", messages: note(content) });
    const hidden = await add("The refill keyword Marzipan belongs to the first note.");
    const kept = await add("The refill keyword Marzipan belongs to the second note.");
    await saved(hidden.documentId);
    await saved(kept.documentId);
    // The state after a delete that the server refused.
    await t.run(async (ctx) => {
      const row = (await ctx.db.query("memories").collect()).find((entry) => entry._id === hidden.documentId)!;
      await ctx.db.patch(row._id, { status: "deleteFailed" });
    });
    const found = async (options: { limit?: number; groupBy?: "session" }) =>
      (await t.action(api.recall.search, { namespace, query: "Marzipan refill keyword", ...options })).results.map(
        (row) => row.documentId,
      );
    expect(await found({ groupBy: "session" })).toEqual([kept.documentId]);
    expect(await found({ limit: 1 })).toEqual([kept.documentId]);

    expect(await t.mutation(api.memories.retryDeletes, { namespace })).toBe(1);
    expect(await idle()).toEqual({ state: "idle", pending: 0, failed: 0 });
  });

  test("a visible note found next to a removed one stays in the results", async () => {
    const add = (content: string) =>
      t.mutation(api.memories.add, { namespace, session: "shipping", messages: note(content) });
    const hidden = await add("The Quillfeather shipment left the warehouse.");
    const kept = await add("It arrives on Friday.");
    await saved(hidden.documentId);
    await saved(kept.documentId);
    // The state after a delete that the server refused.
    await t.run(async (ctx) => {
      const row = (await ctx.db.query("memories").collect()).find((entry) => entry._id === hidden.documentId)!;
      await ctx.db.patch(row._id, { status: "deleteFailed" });
    });
    // The second note does not hold the word. The server finds it next to the
    // first one, and no longer when that one is excluded.
    const { results } = await search("Quillfeather");
    expect(results.map((row) => row.documentId)).toEqual([kept.documentId]);
    expect(results[0]).toMatchObject({ content: "It arrives on Friday.", relation: "neighbor" });

    expect(await t.mutation(api.memories.retryDeletes, { namespace })).toBe(1);
    expect(await idle()).toEqual({ state: "idle", pending: 0, failed: 0 });
  });

  test("namespaces are separate projects on the server", async () => {
    const { documentId } = await t.mutation(api.memories.add, { namespace, messages: note("Only this namespace knows about Obsidian Gate.") });
    await saved(documentId);
    expect((await search("Obsidian Gate")).results).toHaveLength(1);
    const other = await t.action(api.recall.search, { namespace: namespace + "-other", query: "Obsidian Gate" });
    expect(other.results).toEqual([]);
  });

  test("a team the token cannot write to fails with the permission hint", async () => {
    const { documentId } = await t.mutation(api.memories.add, { namespace, team: "not-granted", messages: note("No grant.") });
    const doc = await until(
      () => t.query(api.memories.get, { namespace, team: "not-granted", documentId }),
      (entry) => entry?.status !== "pending",
    );
    expect(doc).toMatchObject({ status: "failed", attempts: 1 });
    expect(doc?.error).toContain("403");
    expect(await t.mutation(api.memories.remove, { namespace, team: "not-granted", documentId })).toBe(true);
  });

  test("memories close to the size limit are saved, listed in pages and forgotten", async () => {
    const large = (label: string) => [
      { role: "user", content: label },
      ...Array.from({ length: 4 }, () => ({ role: "assistant", content: "ballast ".repeat(15_500) })),
    ];
    const ids: string[] = [];
    for (const label of ["Large note Alder.", "Large note Birch.", "Large note Cedar."]) {
      ids.push((await t.mutation(api.memories.add, { namespace, session: "large", messages: large(label) })).documentId);
    }
    for (const documentId of ids) expect(await saved(documentId)).toMatchObject({ status: "saved", attempts: 1 });
    expect((await search("Birch")).results[0]).toMatchObject({ documentId: ids[1] });

    const page = await t.query(api.memories.list, { namespace, session: "large", limit: 2 });
    expect(page.map((doc) => doc.documentId)).toEqual([ids[2], ids[1]]);
    const rest = await t.query(api.memories.list, {
      namespace,
      session: "large",
      before: { createdAt: page[1].createdAt, documentId: page[1].documentId },
    });
    expect(rest.map((doc) => doc.documentId)).toEqual([ids[0]]);

    for (const documentId of ids) await t.mutation(api.memories.remove, { namespace, documentId });
    expect(await idle()).toEqual({ state: "idle", pending: 0, failed: 0 });
    expect((await search("Birch")).results).toEqual([]);
  });

  test("deleting the namespace leaves nothing on the server or in the component", async () => {
    for (const content of ["Cleanup note one about Halcyon.", "Cleanup note two about Halcyon."]) {
      await saved((await t.mutation(api.memories.add, { namespace, messages: note(content) })).documentId);
    }
    await t.mutation(api.memories.deleteNamespace, { namespace });
    expect(await idle()).toEqual({ state: "idle", pending: 0, failed: 0 });
    expect(await t.query(api.memories.list, { namespace })).toEqual([]);
    expect((await search("Halcyon")).results).toEqual([]);
    expect((await rows()).filter((row) => row.namespace === namespace)).toEqual([]);
    // The namespace takes memories again once every delete is confirmed.
    await saved((await t.mutation(api.memories.add, { namespace, messages: note("Back after the cleanup.") })).documentId);
  });
});
