import assert from "node:assert/strict";

const key = { label: "rollout_notes" };
const path = "/slot?label=" + key.label;

export async function createSlots(api, tool) {
  const { DEFAULT_SLOTS } = await import("../../src/functions/slots.ts");
  const defaults = (await api("/slots")).slots.map(({ createdAt, updatedAt, ...slot }) => slot);
  assert.deepEqual(defaults, DEFAULT_SLOTS.toSorted((a, b) => a.label.localeCompare(b.label)));
  await api(path, undefined, 404);
  await api("/slot", { label: "invalid-name" }, 400);
  const base = { ...key, content: "Shared", scope: "global", pinned: false };
  const { slot } = await api("/slot", base, 201);
  assert.equal(slot.scope, "global");
  assert.equal(slot.pinned, false);
  await api("/slot", base, 409);
  const local = await tool("memory_slot_create", { ...key, content: "A", sizeLimit: 4 });
  assert.equal(local.slot.scope, "project");
  assert.equal(local.slot.pinned, true);
  const appended = await api("/slot/append", { ...key, text: "𝄞" });
  assert.equal(appended.slot.content, "A\n𝄞");
  assert.equal(appended.size, 4);
  await api("/slot/append", { ...key, text: "X" }, 413);
  await api("/slot/replace", { ...key, content: "12345" }, 413);
  assert.deepEqual((await tool("memory_slot_get", key)).slot, appended.slot);
  const list = await api("/slots");
  assert.deepEqual(await tool("memory_slot_list", {}), list);
  assert.deepEqual(list.slots.filter(s => s.label === key.label), [appended.slot]);
  const { context } = await api("/session/start", {
    sessionId: "slots", project: "slots", cwd: "/tmp/slots",
  });
  assert(context.includes("## rollout_notes\nA\n𝄞"));
  assert(!context.includes("Shared"));
}

export async function restoreSlots(api, tool) {
  const restored = await api(path);
  assert.equal(restored.scope, "project");
  assert.equal(restored.slot.content, "A\n𝄞");
  const replaced = await api("/slot/replace", { ...key, content: "B\n" });
  assert.equal(replaced.size, 2);
  const appended = await tool("memory_slot_append", { ...key, text: "C" });
  assert.equal(appended.slot.content, "B\nC");
  assert.equal((await tool("memory_slot_replace", { ...key, content: "" })).size, 0);
  assert.equal((await tool("memory_slot_delete", key)).success, true);
  const revealed = await api(path);
  assert.equal(revealed.scope, "global");
  assert.equal(revealed.slot.content, "Shared");
  assert.equal((await api(path, undefined, 200, "DELETE")).success, true);
  await api(path, undefined, 404);
}
