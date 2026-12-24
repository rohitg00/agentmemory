import { describe, expect, it } from "vitest";
import { coordination } from "../src/mcp/app/coordination.js";
import { filterEntries, type Fields } from "../src/mcp/app/results.js";

const createdAt = "2026-01-02T14:15:00Z";
const later = "2026-01-02T14:25:00Z";
const expiresAt = "2026-01-02T14:35:00Z";
const hidden = { token: "private-value", receipt: "private-value" };
const action = { id: "a1", title: "Ship", priority: 9, status: "blocked", createdAt, tags: ["release"], metadata: hidden };

function show(tool: keyof typeof coordination, result: Fields, input: Fields = {}) {
  const view = coordination[tool]({ success: true, ...hidden, ...result }, input);
  expect(JSON.stringify(view)).not.toContain("private-value");
  for (const item of view.entries) expect(item).not.toHaveProperty("source");
  return view;
}

describe("coordination results", () => {
  it("shows dependencies on creation and the reported status and outcome on update", () => {
    const created = show("memory_action_create", { action, edges: [{ type: "requires", targetActionId: "a0" }] });
    expect(created.entries[0]).toMatchObject({ title: "Ship", group: "blocked", meter: { value: 9, max: 10 } });
    expect(created.entries[0].body).toContain("Requires: a0");
    const updated = show("memory_action_update", {
      action: { ...action, status: "done", updatedAt: later, result: "Rolled out", assignedTo: "ops" },
    });
    expect(updated.entries[0]).toMatchObject({ group: "done", time: Date.parse(later) });
    expect(updated.entries[0].body).toMatch(/Rolled out.*ops/s);
  });

  it("keeps the ranked frontier in score order with separate priority, lease and blocker details", () => {
    const frontier = [
      { action: { ...action, status: "active" }, leased: true, score: 113.5, blockers: [] },
      { action: { ...action, id: "a2", title: "Cleanup", createdAt: later }, score: 0, blockers: ["checkpoint:c1:CI"] },
    ];
    const view = show("memory_frontier", { frontier, totalActions: 12, totalUnblocked: 4 });
    expect(view).toMatchObject({ initial: "list", noun: "action" });
    expect(view.metrics).toEqual([{ label: "Unblocked", value: 4 }, { label: "Total actions", value: 12 }]);
    expect(view.entries.map(item => item.group)).toEqual(["active", "blocked"]);
    expect(view.entries[0].label).toMatch(/Priority 9\/10.*113\.5.*Leased/);
    expect(view.entries[1].label).toContain("Score 0");
    expect(filterEntries(view.entries, "checkpoint:c1")).toEqual([view.entries[1]]);
    expect(show("memory_frontier", { frontier: [] }).notice).toMatch(/No actions/);
  });

  it("distinguishes a flat suggestion, no work and a failed lookup", () => {
    const suggestion = { actionId: "a1", title: "Ship", priority: 10, score: 140, tags: ["release"] };
    const [next] = show("memory_next", { suggestion }).entries;
    expect(next.body).toMatch(/release.*a1/s);
    expect(next.label).toContain("140");
    expect(next.meter).toEqual({ value: 10, max: 10 });
    expect(show("memory_next", { suggestion: null, totalActions: 0 }).notice).toMatch(/No actionable/);
    expect(show("memory_next", { success: false, suggestion: null }).heading).toMatch(/failed/i);
  });

  it("reports lease acquisition, repeat acquisition, renewal and release without assuming task completion", () => {
    const lease = { id: "l1", actionId: "a1", agentId: "ops", acquiredAt: createdAt, expiresAt, status: "active" };
    const [held] = show("memory_lease", { lease, renewed: false }).entries;
    expect(held).toMatchObject({ title: "a1", group: "active", time: Date.parse(createdAt) });
    expect(held.body).toContain("14:35:00 GMT");
    const message = "Already holding this lease";
    expect(show("memory_lease", { lease, renewed: false, message }).notice).toBe(message);
    const renewed = show("memory_lease", { lease: { ...lease, renewedAt: later } });
    expect(renewed.entries[0].time).toBe(Date.parse(later));
    expect(renewed.entries[0].body).toContain("Renewed");
    const release = show("memory_lease", { released: true }, { actionId: "a1", agentId: "ops", result: "private-value" });
    expect(release.entries[0]).toMatchObject({ title: "a1", label: "Released" });
    expect(show("memory_lease", { released: false }).entries).toEqual([]);
  });

  it("shows the holder and expiry on contention, not a granted lease", () => {
    const denied = show("memory_lease", { success: false, error: "action already leased", heldBy: "peer", expiresAt });
    expect(denied.entries).toEqual([]);
    expect(denied.notice).toMatch(/peer.*14:35:00 GMT/);
  });

  it("keeps routine step numbers separate from generated action IDs", () => {
    const run = {
      id: "run7", routineId: "workflow", startedAt: createdAt, status: "running", initiatedBy: "ops",
      actionIds: ["a2", "a1"], stepStatus: { 13: "pending", 4: "active", ...hidden, 1: "private-value" },
    };
    const view = show("memory_routine_run", { run, actionsCreated: 2 });
    expect(view.metrics).toEqual([{ label: "Actions created", value: 2 }]);
    expect(view.entries[0]).toMatchObject({ group: "running", time: Date.parse(createdAt) });
    expect(view.entries[0].body).toMatch(/run7.*Step 4: active.*Step 13: pending.*Actions: a2, a1/s);
  });

  it("preserves signal threads and distinguishes broadcasts from directed messages", () => {
    const signal = { id: "s1", type: "alert", from: "ops", content: "Build failed", threadId: "t1", createdAt, metadata: hidden };
    const [sent] = show("memory_signal_send", { signal }).entries;
    expect(sent.label).toContain("ops → Broadcast");
    const reply = { ...signal, id: "s2", type: "reply", to: "dev", replyTo: "s1", createdAt: later, readAt: later };
    const view = show("memory_signal_read", { signals: [reply, signal] });
    expect(view.initial).toBe("timeline");
    expect(view.entries.map(item => item.group)).toEqual(["reply", "alert"]);
    expect(view.entries[0].body).toMatch(/Thread: t1.*Reply to: s1.*Read:/s);
    expect(show("memory_signal_read", { signals: [reply, { ...signal, createdAt: "invalid" }] }).initial).toBe("list");
    expect(show("memory_signal_read", { signals: [] }).notice).toMatch(/No signals/);
  });

  it("shows pending, failed and listed checkpoints without treating linked actions as unblocked", () => {
    const checkpoint = { id: "c1", name: "Tests", status: "pending", type: "ci", linkedActionIds: ["a1"], createdAt, expiresAt };
    const [pending] = show("memory_checkpoint", { checkpoint }).entries;
    expect(pending.body).toMatch(/a1.*14:35:00 GMT/s);
    const failed = { ...checkpoint, status: "failed", resolvedAt: later, result: hidden };
    const resolved = show("memory_checkpoint", { checkpoint: failed, unblockedCount: 0 });
    expect(resolved.entries[0]).toMatchObject({ group: "failed", time: Date.parse(later) });
    expect(resolved.metrics).toEqual([{ label: "Actions unblocked", value: 0 }]);
    expect(show("memory_checkpoint", { checkpoints: [failed, checkpoint] }).initial).toBe("timeline");
  });

  it("only shows sentinel state, linked actions and the actual reported unblock count", () => {
    const sentinel = { name: "Review", type: "webhook", config: hidden, linkedActionIds: ["a1", "a2"], status: "watching", createdAt };
    expect(show("memory_sentinel_create", { sentinel }).entries[0].group).toBe("watching");
    const triggered = show("memory_sentinel_trigger", {
      sentinel: { ...sentinel, status: "triggered", triggeredAt: later, result: hidden }, unblockedCount: 1,
    });
    expect(triggered.entries[0]).toMatchObject({ group: "triggered", time: Date.parse(later) });
    expect(triggered.metrics).toEqual([{ label: "Actions unblocked", value: 1 }]);
  });

  it("distinguishes temporary sketches from the IDs actually promoted, including an empty promotion", () => {
    const sketch = { id: "sk1", title: "Explore", status: "active", project: "test", createdAt, expiresAt, actionIds: [] };
    expect(show("memory_sketch_create", { sketch }).entries[0].body).toMatch(/sk1.*test.*14:35:00 GMT/s);
    const promoted = show("memory_sketch_promote", { promotedIds: ["a1", "a2"] }, { sketchId: "sk1" });
    expect(promoted.entries.map(item => item.title)).toEqual(["a1", "a2"]);
    expect(show("memory_sketch_promote", { promotedIds: [] }).notice).toMatch(/No actions/);
  });

  it("rejects unconfirmed, malformed and failed results across all presenters", () => {
    for (const present of Object.values(coordination)) {
      for (const result of [
        {}, { plainText: "private-value" }, { items: [action] }, { success: true, ...hidden },
        { success: "true", action }, { success: false, action, released: true },
        { success: true, error: "private-value", action, promotedIds: ["a1"] },
      ]) {
        const view = present(result, {});
        expect(view.entries).toEqual([]);
        expect(view.notice).toBeTruthy();
        expect(JSON.stringify(view)).not.toContain("private-value");
      }
    }
    const view = show("memory_frontier", { frontier: [null, { action: { ...action, priority: 11 }, score: Infinity }] });
    expect(view.entries[0].meter).toBeUndefined();
    expect(view.entries[0].label).not.toContain("Infinity");
  });
});
