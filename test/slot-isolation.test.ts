import { beforeEach, afterEach, it, expect, vi } from "vitest";
import { mockKV, mockSdk } from "./helpers/mocks.js";
import { KV } from "../src/state/schema.js";
import { registerSlotsFunctions } from "../src/functions/slots.js";
import { registerContextFunction } from "../src/functions/context.js";

beforeEach(() => {
  vi.stubEnv("AGENTMEMORY_SLOTS", "true");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const label = "audit_note";
const alpha = "alpha-specific record";
const beta = "beta-specific record";
const globalText = "team convention";

async function setup() {
  const sdk = mockSdk({ looseTrigger: true });
  const kv = mockKV();
  registerSlotsFunctions(sdk as never, kv as never);
  await vi.waitFor(
    async () => {
      expect(await kv.get(KV.slots, "self_notes")).toBeTruthy();
    },
    { interval: 2, timeout: 1000 },
  );
  registerContextFunction(sdk as never, kv as never, 2000);
  const run = async (op: string, data: Record<string, unknown>) =>
    (await sdk.trigger("mem::" + op, data)) as {
      success?: boolean;
      context?: string;
      slot?: { content: string };
      slots?: Array<{ label: string; content: string }>;
    };
  const create = (project: string, content: string, scope = "project") =>
    run("slot-create", { scope, project, label, content, pinned: true });
  const get = async (project: string) => (await run("slot-get", { project, label })).slot?.content;
  const context = async (project: string) =>
    (await run("context", { sessionId: "ctx-" + project, project })).context;
  return { run, kv, create, get, context };
}

it("keeps a private value out of unrelated project lookups and lists", async () => {
  const { create, get, run } = await setup();
  expect(await create("alpha", alpha)).toMatchObject({ success: true });
  expect(await get("alpha")).toBe(alpha);
  expect(await get("beta")).toBeUndefined();
  const list = await run("slot-list", { project: "beta" });
  expect(list.slots?.map((x) => x.content)).not.toContain(alpha);
});
it("keeps pinned project context local", async () => {
  const { create, context } = await setup();
  expect(await create("alpha", alpha)).toMatchObject({ success: true });
  expect(await context("alpha")).toContain(alpha);
  expect(await context("beta")).not.toContain(alpha);
});
it("allows each project its own value under the same label", async () => {
  const { create, get } = await setup();
  expect(await create("alpha", alpha)).toMatchObject({ success: true });
  expect(await create("beta", beta)).toMatchObject({ success: true });
  expect(await get("alpha")).toBe(alpha);
  expect(await get("beta")).toBe(beta);
});
it("leaves intentional global values visible", async () => {
  const { create, get, context } = await setup();
  expect(await create("alpha", globalText, "global")).toMatchObject({ success: true });
  expect(await get("beta")).toBe(globalText);
  expect(await context("beta")).toContain(globalText);
});
it("keeps a project named global separate from shared slots", async () => {
  const { create, get, context } = await setup();
  expect(await create("global", alpha)).toMatchObject({ success: true });
  expect(await get("global")).toBe(alpha);
  expect(await get("beta")).toBeUndefined();
  expect(await context("beta")).not.toContain(alpha);
});
it("preserves both successful concurrent appends to one global slot", async () => {
  const { create, get, run } = await setup();
  expect(await create("alpha", globalText, "global")).toMatchObject({ success: true });
  const results = await Promise.all(
    ["alpha", "beta"].map((project) =>
      run("slot-append", { project, label, text: project + "-entry" }),
    ),
  );
  expect(results.map((r) => r.success)).toEqual([true, true]);
  const final = await get("alpha");
  expect(final).toContain("alpha-entry");
  expect(final).toContain("beta-entry");
});
it("does not reflect a session owned by alpha into beta", async () => {
  const { kv, run } = await setup();
  const sessionId = "alpha-session";
  await kv.set(KV.sessions, sessionId, {
    id: sessionId,
    project: "alpha",
    status: "completed",
    startedAt: new Date().toISOString(),
  });
  await kv.set(KV.observations(sessionId), "obs", {
    id: "obs",
    sessionId,
    project: "alpha",
    type: "note",
    title: "TODO " + alpha,
    timestamp: new Date().toISOString(),
  });
  expect(await run("slot-reflect", { project: "beta", sessionId })).toMatchObject({ success: false });
  const read = await run("slot-get", { label: "pending_items", project: "beta" });
  expect(read.success).toBe(true);
  expect(read.slot?.content).not.toContain(alpha);
});

it("derives the project from the saved session during ordinary reflection", async () => {
  const { kv, run } = await setup();
  const sessionId = "alpha-session";
  await kv.set(KV.sessions, sessionId, {
    id: sessionId,
    project: "alpha",
    status: "completed",
    startedAt: new Date().toISOString(),
  });
  await kv.set(KV.observations(sessionId), "obs", {
    id: "obs",
    sessionId,
    type: "note",
    title: "TODO " + alpha,
    timestamp: new Date().toISOString(),
  });
  expect(await run("slot-reflect", { sessionId })).toMatchObject({ success: true });
  expect(
    (await run("slot-get", { label: "pending_items", project: "alpha" })).slot?.content,
  ).toContain(alpha);
});
it("preserves beta after alpha replaces and then deletes the same label", async () => {
  const { create, run, get } = await setup();
  expect(await create("alpha", alpha)).toMatchObject({ success: true });
  expect(await create("beta", beta)).toMatchObject({ success: true });
  expect(await run("slot-replace", { project: "alpha", label, content: "changed" })).toMatchObject({
    success: true,
  });
  expect(await get("alpha")).toBe("changed");
  expect(await get("beta")).toBe(beta);
  expect(await run("slot-delete", { project: "alpha", label })).toMatchObject({ success: true });
  expect(await get("alpha")).toBeUndefined();
  expect(await get("beta")).toBe(beta);
});
it("returns the global original after deletion of a project override", async () => {
  const { create, run, get } = await setup();
  expect(await create("alpha", globalText, "global")).toMatchObject({ success: true });
  expect(await create("alpha", alpha)).toMatchObject({ success: true });
  expect(await get("alpha")).toBe(alpha);
  expect(await get("beta")).toBe(globalText);
  expect(await run("slot-delete", { project: "alpha", label })).toMatchObject({ success: true });
  expect(await get("alpha")).toBe(globalText);
});
it("does not expose a named project's new slot to an unscoped lookup", async () => {
  const { create, run } = await setup();
  expect(await create("alpha", alpha)).toMatchObject({ success: true });
  const result = await run("slot-get", { label });
  expect(result.slot?.content).not.toBe(alpha);
});

it("keeps named records in the existing archived slot store under distinct keys", async () => {
  const { kv, create, get, run } = await setup();
  const projects = ["global", "a:b", "a", "/tmp/:x/日本語", "constructor"];
  for (const project of projects) expect(await create(project, project)).toMatchObject({ success: true });
  const legacy = await run("slot-create", { label, content: "legacy", scope: "project" });
  expect(legacy.success).toBe(true);
  for (const project of projects) expect(await get(project)).toBe(project);
  const rows = await kv.list<{ label: string; project?: string }>(KV.slots);
  expect(rows.filter((row) => row.label === label && row.project)).toHaveLength(projects.length);
  expect((await run("slot-list", {})).slots?.filter((row) => row.label === label)).toMatchObject([{ content: "legacy" }]);
  expect(await get("unknown")).toBeUndefined();
});

it("lists lazy defaults without persisting or borrowing another project's contents", async () => {
  const { kv, run } = await setup();
  await run("slot-replace", { label: "project_context", content: alpha });
  const before = await kv.list(KV.slots);
  const result = await run("slot-list", { project: "beta" });
  expect(result.slots?.find((s) => s.label === "project_context")).toMatchObject({ content: "", project: "beta" });
  expect(await kv.list(KV.slots)).toEqual(before);
});

it("refuses to reflect into an unverified project when the session is missing", async () => {
  const { kv, run } = await setup();
  const sessionId = "missing";
  await kv.set(KV.observations(sessionId), "obs", { id: "obs", sessionId, title: "TODO " + alpha });
  expect(await run("slot-reflect", { sessionId, project: "beta" })).toMatchObject({ success: false });
  expect((await run("slot-get", { label: "pending_items", project: "beta" })).slot?.content).toBe("");
});

it("retains independent appends to a shared slot and a project override", async () => {
  const { create, get, run } = await setup();
  await create("alpha", globalText, "global");
  await create("alpha", alpha);
  const results = await Promise.all(["alpha", "beta", "gamma"].map((project) =>
    run("slot-append", { label, project, text: project + "-line" }),
  ));
  expect(results.every((row) => row.success)).toBe(true);
  expect(await get("alpha")).toBe(alpha + "\nalpha-line");
  const shared = await get("beta");
  expect(shared?.split("\n").sort()).toEqual([globalText, "beta-line", "gamma-line"].sort());
});

it("uses the physical store to resolve legacy records without scope metadata", async () => {
  const { kv, run, get } = await setup();
  await kv.set(KV.globalSlots, label, { label, content: globalText, sizeLimit: 100 });
  expect(await run("slot-append", { label, project: "alpha", text: "later" })).toMatchObject({ success: true });
  expect(await get("beta")).toBe(globalText + "\nlater");
  expect(await run("slot-delete", { label, project: "beta" })).toMatchObject({ success: true });
  expect(await get("alpha")).toBeUndefined();
});
