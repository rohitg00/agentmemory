import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { registerActionsFunction } from "../src/functions/actions.js";
import { auditMonthOf } from "../src/functions/audit.js";
import { registerCheckpointsFunction } from "../src/functions/checkpoints.js";
import { registerLeasesFunction } from "../src/functions/leases.js";
import { registerSentinelsFunction } from "../src/functions/sentinels.js";
import { withKeyedLock } from "../src/state/keyed-mutex.js";
import { KV } from "../src/state/schema.js";
import type { Action, AuditEntry, Lease } from "../src/types.js";

function mockKV() {
  const store = new Map<string, Map<string, unknown>>();
  return {
    get: async <T>(scope: string, key: string): Promise<T | null> => {
      return (store.get(scope)?.get(key) as T) ?? null;
    },
    set: async <T>(scope: string, key: string, data: T): Promise<T> => {
      if (!store.has(scope)) store.set(scope, new Map());
      store.get(scope)!.set(key, data);
      return data;
    },
    delete: async (scope: string, key: string): Promise<void> => {
      store.get(scope)?.delete(key);
    },
    list: async <T>(scope: string): Promise<T[]> => {
      const entries = store.get(scope);
      return entries ? (Array.from(entries.values()) as T[]) : [];
    },
  };
}

function mockSdk() {
  const functions = new Map<string, Function>();
  return {
    registerFunction: (idOrOpts: string | { id: string }, handler: Function) => {
      const id = typeof idOrOpts === "string" ? idOrOpts : idOrOpts.id;
      functions.set(id, handler);
    },
    registerTrigger: () => {},
    trigger: async (idOrInput: string | { function_id: string; payload: unknown }, data?: unknown) => {
      const id = typeof idOrInput === "string" ? idOrInput : idOrInput.function_id;
      const payload = typeof idOrInput === "string" ? data : idOrInput.payload;
      const fn = functions.get(id);
      if (!fn) throw new Error(`No function: ${id}`);
      return fn(payload);
    },
  };
}

function makeAction(
  id: string,
  status: Action["status"] = "pending",
): Action {
  return {
    id,
    title: `Action ${id}`,
    description: `Description for ${id}`,
    status,
    priority: 5,
    createdAt: "2026-02-01T00:00:00Z",
    updatedAt: "2026-02-01T00:00:00Z",
    createdBy: "agent-setup",
    tags: [],
    sourceObservationIds: [],
    sourceMemoryIds: [],
  };
}

describe("Lease Functions", () => {
  let sdk: ReturnType<typeof mockSdk>;
  let kv: ReturnType<typeof mockKV>;

  beforeEach(async () => {
    sdk = mockSdk();
    kv = mockKV();
    registerLeasesFunction(sdk as never, kv as never);

    await kv.set("mem:actions", "act_1", makeAction("act_1", "pending"));
    await kv.set("mem:actions", "act_2", makeAction("act_2", "done"));
    await kv.set("mem:actions", "act_3", makeAction("act_3", "cancelled"));
    await kv.set("mem:actions", "act_4", makeAction("act_4", "pending"));
  });

  describe("mem::lease-acquire", () => {
    it("acquires a lease for a valid action", async () => {
      const result = (await sdk.trigger("mem::lease-acquire", {
        actionId: "act_1",
        agentId: "agent-a",
      })) as { success: boolean; lease: Lease; renewed: boolean };

      expect(result.success).toBe(true);
      expect(result.lease.actionId).toBe("act_1");
      expect(result.lease.agentId).toBe("agent-a");
      expect(result.lease.status).toBe("active");
      expect(result.renewed).toBe(false);
      expect(result.lease.id).toMatch(/^lse_/);
    });

    it("returns error when actionId or agentId is missing", async () => {
      const r1 = (await sdk.trigger("mem::lease-acquire", {
        actionId: "act_1",
        agentId: "",
      })) as { success: boolean; error: string };
      expect(r1.success).toBe(false);
      expect(r1.error).toBe("actionId and agentId are required");

      const r2 = (await sdk.trigger("mem::lease-acquire", {
        actionId: "",
        agentId: "agent-a",
      })) as { success: boolean; error: string };
      expect(r2.success).toBe(false);
      expect(r2.error).toBe("actionId and agentId are required");
    });

    it("returns error for nonexistent action", async () => {
      const result = (await sdk.trigger("mem::lease-acquire", {
        actionId: "act_nonexistent",
        agentId: "agent-a",
      })) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toBe("action not found");
    });

    it("returns error for done action", async () => {
      const result = (await sdk.trigger("mem::lease-acquire", {
        actionId: "act_2",
        agentId: "agent-a",
      })) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toBe("action already completed");
    });

    it("returns error for cancelled action", async () => {
      const result = (await sdk.trigger("mem::lease-acquire", {
        actionId: "act_3",
        agentId: "agent-a",
      })) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toBe("action already completed");
    });

    it("returns existing lease when same agent already holds it", async () => {
      const first = (await sdk.trigger("mem::lease-acquire", {
        actionId: "act_1",
        agentId: "agent-a",
      })) as { success: boolean; lease: Lease };

      const second = (await sdk.trigger("mem::lease-acquire", {
        actionId: "act_1",
        agentId: "agent-a",
      })) as { success: boolean; lease: Lease; renewed: boolean; message: string };

      expect(second.success).toBe(true);
      expect(second.lease.id).toBe(first.lease.id);
      expect(second.renewed).toBe(false);
      expect(second.message).toBe("Already holding this lease");
    });

    it("returns conflict error when different agent holds the lease", async () => {
      await sdk.trigger("mem::lease-acquire", {
        actionId: "act_1",
        agentId: "agent-a",
      });

      const result = (await sdk.trigger("mem::lease-acquire", {
        actionId: "act_1",
        agentId: "agent-b",
      })) as { success: boolean; error: string; heldBy: string; expiresAt: string };

      expect(result.success).toBe(false);
      expect(result.error).toBe("action already leased");
      expect(result.heldBy).toBe("agent-a");
      expect(result.expiresAt).toBeDefined();
    });

    it("sets action status to active after acquire", async () => {
      await sdk.trigger("mem::lease-acquire", {
        actionId: "act_1",
        agentId: "agent-a",
      });

      const action = await kv.get<Action>("mem:actions", "act_1");
      expect(action!.status).toBe("active");
      expect(action!.assignedTo).toBe("agent-a");
    });
  });

  describe("mem::lease-release", () => {
    it("releases an active lease", async () => {
      await sdk.trigger("mem::lease-acquire", {
        actionId: "act_1",
        agentId: "agent-a",
      });

      const result = (await sdk.trigger("mem::lease-release", {
        actionId: "act_1",
        agentId: "agent-a",
      })) as { success: boolean; released: boolean };

      expect(result.success).toBe(true);
      expect(result.released).toBe(true);
    });

    it("sets action to done when result is provided", async () => {
      await sdk.trigger("mem::lease-acquire", {
        actionId: "act_1",
        agentId: "agent-a",
      });

      await sdk.trigger("mem::lease-release", {
        actionId: "act_1",
        agentId: "agent-a",
        result: "completed successfully",
      });

      const action = await kv.get<Action>("mem:actions", "act_1");
      expect(action!.status).toBe("done");
      expect(action!.result).toBe("completed successfully");
      expect(action!.assignedTo).toBeUndefined();
    });

    it("sets action to pending when no result is provided", async () => {
      await sdk.trigger("mem::lease-acquire", {
        actionId: "act_1",
        agentId: "agent-a",
      });

      await sdk.trigger("mem::lease-release", {
        actionId: "act_1",
        agentId: "agent-a",
      });

      const action = await kv.get<Action>("mem:actions", "act_1");
      expect(action!.status).toBe("pending");
      expect(action!.assignedTo).toBeUndefined();
    });

    it("unblocks a dependent when its last prerequisite is completed by lease release", async () => {
      registerActionsFunction(sdk as never, kv as never);
      const { action: dependent } = await sdk.trigger("mem::action-create", {
        title: "Dependent action",
        edges: [
          { type: "requires", targetActionId: "act_1" },
          { type: "requires", targetActionId: "act_4" },
        ],
      });
      expect(dependent.status).toBe("blocked");

      for (const actionId of ["act_1", "act_4"]) {
        await sdk.trigger("mem::lease-acquire", { actionId, agentId: "agent-a" });
      }

      const complete = (actionId: string) =>
        sdk.trigger("mem::lease-release", {
          actionId,
          agentId: "agent-a",
          result: "completed",
        });

      expect(await complete("act_1")).toEqual({ success: true, released: true });
      expect((await kv.get<Action>("mem:actions", dependent.id))?.status).toBe("blocked");

      expect(await complete("act_4")).toEqual({ success: true, released: true });
      expect((await kv.get<Action>("mem:actions", "act_4"))?.status).toBe("done");
      expect((await kv.get<Action>("mem:actions", dependent.id))?.status).toBe("pending");
      const audits = await kv.list<AuditEntry>(KV.auditMonth(auditMonthOf(new Date().toISOString())));
      expect(audits.filter((entry) => entry.targetIds.includes(dependent.id) &&
        entry.operation === "action_update")).toMatchObject([{
        functionId: "mem::lease-release",
        details: { action: "unblock", previousStatus: "blocked", newStatus: "pending", completedActionId: "act_4" },
      }]);
    });

    it("can complete a lease and a direct update concurrently across reciprocal edges", async () => {
      registerActionsFunction(sdk as never, kv as never);
      await sdk.trigger("mem::lease-acquire", {
        actionId: "act_1",
        agentId: "agent-a",
      });

      for (const [sourceActionId, targetActionId] of [["act_1", "act_4"], ["act_4", "act_1"]]) {
        expect(await sdk.trigger("mem::action-edge-create", {
          sourceActionId,
          targetActionId,
          type: "requires",
        })).toMatchObject({ success: true });
      }

      const [release, update] = await Promise.all([
        sdk.trigger("mem::lease-release", {
          actionId: "act_1",
          agentId: "agent-a",
          result: "completed",
        }),
        sdk.trigger("mem::action-update", { actionId: "act_4", status: "done" }),
      ]);
      expect(release).toMatchObject({ success: true });
      expect(update).toMatchObject({ success: true });
    });

    it("leaves a dependent blocked while its checkpoint is pending", async () => {
      registerActionsFunction(sdk as never, kv as never);
      registerCheckpointsFunction(sdk as never, kv as never);
      const { action: dependent } = await sdk.trigger("mem::action-create", {
        title: "Gated dependent",
        edges: [{ type: "requires", targetActionId: "act_1" }],
      });
      const { checkpoint } = await sdk.trigger("mem::checkpoint-create", {
        name: "Approval",
        linkedActionIds: [dependent.id],
      });

      await sdk.trigger("mem::lease-acquire", { actionId: "act_1", agentId: "agent-a" });
      await sdk.trigger("mem::lease-release", { actionId: "act_1", agentId: "agent-a", result: "done" });
      expect((await kv.get<Action>("mem:actions", dependent.id))?.status).toBe("blocked");
      expect(await sdk.trigger("mem::lease-acquire", {
        actionId: dependent.id,
        agentId: "agent-a",
      })).toEqual({ success: false, error: "action is blocked" });

      await sdk.trigger("mem::checkpoint-resolve", { checkpointId: checkpoint.id, status: "passed" });
      expect((await kv.get<Action>("mem:actions", dependent.id))?.status).toBe("pending");
    });

    it("unblocks a dependent when its action gate is completed by lease release", async () => {
      registerActionsFunction(sdk as never, kv as never);
      const { action: dependent } = await sdk.trigger("mem::action-create", {
        title: "Action-gated dependent",
        edges: [
          { type: "requires", targetActionId: "act_1" },
          { type: "gated_by", targetActionId: "act_4" },
        ],
      });

      for (const actionId of ["act_1", "act_4"]) {
        expect(await sdk.trigger("mem::lease-acquire", { actionId, agentId: "agent-a" }))
          .toMatchObject({ success: true });
        expect(await sdk.trigger("mem::lease-release", { actionId, agentId: "agent-a", result: "done" }))
          .toMatchObject({ success: true });
        expect((await kv.get<Action>("mem:actions", dependent.id))?.status)
          .toBe(actionId === "act_1" ? "blocked" : "pending");
      }
    });

    it.each(["checkpoint", "sentinel"])("unblocks a dependent when its %s passes after its action gate", async (kind) => {
      registerActionsFunction(sdk as never, kv as never);
      registerCheckpointsFunction(sdk as never, kv as never);
      registerSentinelsFunction(sdk as never, kv as never);
      const { action: dependent } = await sdk.trigger("mem::action-create", {
        title: "Mixed gates",
        edges: [
          { type: "requires", targetActionId: "act_2" },
          { type: "gated_by", targetActionId: "act_1" },
        ],
      });
      const gate = await sdk.trigger(`mem::${kind}-create`, {
        name: "Approval",
        type: "approval",
        linkedActionIds: [dependent.id],
      });
      expect(gate.success).toBe(true);
      await sdk.trigger("mem::lease-acquire", { actionId: "act_1", agentId: "agent-a" });
      await sdk.trigger("mem::lease-release", { actionId: "act_1", agentId: "agent-a", result: "done" });
      expect((await kv.get<Action>("mem:actions", dependent.id))?.status).toBe("blocked");

      const result = kind === "checkpoint"
        ? await sdk.trigger("mem::checkpoint-resolve", { checkpointId: gate.checkpoint.id, status: "passed" })
        : await sdk.trigger("mem::sentinel-trigger", { sentinelId: gate.sentinel.id });
      expect(result).toMatchObject({ success: true, unblockedCount: 1 });
      expect((await kv.get<Action>("mem:actions", dependent.id))?.status).toBe("pending");
    });

    it("rechecks gates attached while a completion propagates", async () => {
      registerActionsFunction(sdk as never, kv as never);
      registerCheckpointsFunction(sdk as never, kv as never);
      const { action: dependent } = await sdk.trigger("mem::action-create", {
        title: "Dependent action",
        edges: [{ type: "requires", targetActionId: "act_1" }],
      });
      await sdk.trigger("mem::lease-acquire", { actionId: "act_1", agentId: "agent-a" });
      let markEdgesRead!: () => void;
      let continueRelease!: () => void;
      const edgesRead = new Promise<void>((resolve) => { markEdgesRead = resolve; });
      const continueReading = new Promise<void>((resolve) => { continueRelease = resolve; });
      const list = kv.list;
      const spy = vi.spyOn(kv, "list").mockImplementation(async (scope) => {
        const rows = await list(scope);
        if (scope === KV.actionEdges) {
          markEdgesRead();
          await continueReading;
        }
        return rows;
      });
      const release = sdk.trigger("mem::lease-release", { actionId: "act_1", agentId: "agent-a", result: "done" });
      await edgesRead;
      try {
        await sdk.trigger("mem::checkpoint-create", { name: "Approval", linkedActionIds: [dependent.id] });
      } finally {
        continueRelease();
        spy.mockRestore();
      }
      await expect(release).resolves.toEqual({ success: true, released: true });
      expect((await kv.get<Action>(KV.actions, dependent.id))?.status).toBe("blocked");
    });

    it("does not grant a new lease when a prerequisite reopens after propagation", async () => {
      registerActionsFunction(sdk as never, kv as never);
      const { action: dependent } = await sdk.trigger("mem::action-create", {
        title: "Dependent action",
        edges: [{ type: "requires", targetActionId: "act_1" }],
      });
      await sdk.trigger("mem::action-update", { actionId: "act_1", status: "done" });
      expect((await kv.get<Action>(KV.actions, dependent.id))?.status).toBe("pending");
      await sdk.trigger("mem::action-update", { actionId: "act_1", status: "pending" });

      expect(await sdk.trigger("mem::lease-acquire", {
        actionId: dependent.id,
        agentId: "agent-a",
      })).toEqual({ success: false, error: "action is blocked" });
    });

    it("leaves a dependent blocked if its prerequisite reopens while waiting for its lock", async () => {
      registerActionsFunction(sdk as never, kv as never);
      await kv.set("mem:actions", "act_1", makeAction("act_1", "blocked"));
      await sdk.trigger("mem::action-edge-create", {
        sourceActionId: "act_1",
        targetActionId: "act_4",
        type: "requires",
      });
      await sdk.trigger("mem::lease-acquire", { actionId: "act_4", agentId: "agent-a" });

      let markEdgesRead!: () => void;
      const edgesRead = new Promise<void>((resolve) => { markEdgesRead = resolve; });
      const list = kv.list;
      vi.spyOn(kv, "list").mockImplementation(async (scope) => {
        const rows = structuredClone(await list(scope));
        if (scope === "mem:action-edges") markEdgesRead();
        return rows;
      });

      let release!: Promise<unknown>;
      await withKeyedLock("mem:action:act_1", async () => {
        release = sdk.trigger("mem::lease-release", {
          actionId: "act_4",
          agentId: "agent-a",
          result: "done",
        });
        await edgesRead;
        await sdk.trigger("mem::action-update", { actionId: "act_4", status: "pending" });
      });
      await release;
      expect((await kv.get<Action>("mem:actions", "act_1"))?.status).toBe("blocked");
    });

    it("resumes failed completion propagation only for the same release", async () => {
      registerActionsFunction(sdk as never, kv as never);
      const { action: dependent } = await sdk.trigger("mem::action-create", {
        title: "Dependent action",
        edges: [{ type: "requires", targetActionId: "act_1" }],
      });
      await sdk.trigger("mem::lease-acquire", { actionId: "act_1", agentId: "agent-a" });

      const list = kv.list;
      const spy = vi.spyOn(kv, "list").mockImplementation(async (scope) => {
        if (scope === "mem:action-edges") throw new Error("edge storage unavailable");
        return list(scope);
      });
      const payload = { actionId: "act_1", agentId: "agent-a", result: "done" };
      await expect(sdk.trigger("mem::lease-release", payload)).rejects.toThrow("edge storage unavailable");
      spy.mockRestore();
      expect((await kv.get<Action>("mem:actions", "act_1"))?.status).toBe("done");
      expect((await kv.get<Action>("mem:actions", dependent.id))?.status).toBe("blocked");

      const noActiveLease = { success: false, error: "no active lease found for this agent" };
      await sdk.trigger("mem::action-update", { actionId: "act_1", result: "edited" });
      expect(await sdk.trigger("mem::lease-release", { ...payload, result: "other" })).toEqual(noActiveLease);
      expect(await sdk.trigger("mem::lease-release", { ...payload, agentId: "agent-b" })).toEqual(noActiveLease);
      expect(await sdk.trigger("mem::lease-release", payload)).toEqual({ success: true, released: true });
      expect((await kv.get<Action>("mem:actions", dependent.id))?.status).toBe("pending");
      expect(await sdk.trigger("mem::lease-release", payload)).toEqual(noActiveLease);
    });

    it("does not let a pending completion retry release a successor lease", async () => {
      registerActionsFunction(sdk as never, kv as never);
      const payload = { actionId: "act_1", agentId: "agent-a", result: "done" };
      const { lease: prior } = await sdk.trigger("mem::lease-acquire", payload);
      const list = kv.list;
      const spy = vi.spyOn(kv, "list").mockImplementation(async (scope) => {
        if (scope === KV.actionEdges) throw new Error("edge storage unavailable");
        return list(scope);
      });
      await expect(sdk.trigger("mem::lease-release", payload)).rejects.toThrow("edge storage unavailable");
      spy.mockRestore();
      await sdk.trigger("mem::action-update", { actionId: payload.actionId, status: "pending" });
      const { lease: successor } = await sdk.trigger("mem::lease-acquire", payload);

      expect(await sdk.trigger("mem::lease-release", payload)).toMatchObject({ success: false });
      expect(await sdk.trigger("mem::lease-release", { ...payload, leaseId: prior.id })).toMatchObject({ success: false });
      expect((await kv.get<Lease>(KV.leases, successor.id))?.status).toBe("active");
      expect(await sdk.trigger("mem::lease-release", { ...payload, leaseId: successor.id })).toMatchObject({ success: true });
      expect((await kv.get<Lease>(KV.leases, successor.id))?.status).toBe("released");
    });

    it("retries marker cleanup without unblocking the dependent twice", async () => {
      registerActionsFunction(sdk as never, kv as never);
      const { action: dependent } = await sdk.trigger("mem::action-create", {
        title: "Dependent action",
        edges: [{ type: "requires", targetActionId: "act_1" }],
      });
      const payload = { actionId: "act_1", agentId: "agent-a", result: "done" };
      const { lease } = await sdk.trigger("mem::lease-acquire", payload);
      const set = kv.set;
      const spy = vi.spyOn(kv, "set").mockImplementation(async (scope, id, row) => {
        if (scope === KV.leases && id === lease.id && !(row as Lease).completionPending) {
          throw new Error("marker cleanup unavailable");
        }
        return set(scope, id, row);
      });
      await expect(sdk.trigger("mem::lease-release", payload)).rejects.toThrow("marker cleanup unavailable");
      spy.mockRestore();
      expect((await kv.get<Action>(KV.actions, dependent.id))?.status).toBe("pending");
      expect((await kv.get<Lease>(KV.leases, lease.id))?.completionPending).toEqual({
        result: "done", actionAuditAt: expect.any(String),
      });

      expect(await sdk.trigger("mem::lease-release", { ...payload, leaseId: lease.id }))
        .toEqual({ success: true, released: true });
      expect((await kv.get<Lease>(KV.leases, lease.id))?.completionPending).toBeUndefined();
      const audits = await kv.list<AuditEntry>(KV.auditMonth(auditMonthOf(new Date().toISOString())));
      expect(audits.filter((entry) => entry.targetIds.includes(dependent.id) &&
        entry.operation === "action_update")).toHaveLength(1);
    });

    it.each(["lease audit", "lease audit marker", "action write", "action audit", "committed action audit"])("resumes completion after an interrupted %s", async (failure) => {
      registerActionsFunction(sdk as never, kv as never);
      const { action: dependent } = await sdk.trigger("mem::action-create", {
        title: "Dependent action",
        edges: [{ type: "requires", targetActionId: "act_1" }],
      });
      const payload = { actionId: "act_1", agentId: "agent-a", result: "done" };
      const { lease } = await sdk.trigger("mem::lease-acquire", payload);
      const set = kv.set;
      const spy = vi.spyOn(kv, "set").mockImplementation(async (scope, id, row) => {
        if (failure === "committed action audit" && (row as AuditEntry).operation === "action_update") {
          await set(scope, id, row);
          throw new Error("interrupted write");
        }
        if ((failure === "lease audit" && (row as AuditEntry).operation === "lease_release") ||
            (failure === "lease audit marker" && scope === KV.leases &&
              (row as Lease).status === "released" && !(row as Lease).completionPending?.releaseAuditAt) ||
            (failure === "action audit" && (row as AuditEntry).operation === "action_update") ||
            (failure === "action write" && scope === KV.actions && id === payload.actionId)) {
          throw new Error("interrupted write");
        }
        return set(scope, id, row);
      });
      await expect(sdk.trigger("mem::lease-release", payload)).rejects.toThrow("interrupted write");
      spy.mockRestore();
      expect((await kv.get<Action>(KV.actions, payload.actionId))?.status).toBe("active");
      expect((await kv.get<Lease>(KV.leases, lease.id))?.status).toBe("released");

      expect(await sdk.trigger("mem::lease-release", { ...payload, leaseId: lease.id }))
        .toEqual({ success: true, released: true });
      expect((await kv.get<Action>(KV.actions, payload.actionId))).toMatchObject({ status: "done", result: "done" });
      expect((await kv.get<Action>(KV.actions, dependent.id))?.status).toBe("pending");
      expect((await kv.get<Lease>(KV.leases, lease.id))?.completionPending).toBeUndefined();
      const audits = await kv.list<AuditEntry>(KV.auditMonth(auditMonthOf(new Date().toISOString())));
      expect(audits.filter((entry) => entry.operation === "lease_release" &&
        entry.targetIds.includes(lease.id))).toHaveLength(1);
      expect(audits.filter((entry) => entry.operation === "action_update" &&
        entry.functionId === "mem::lease-release" && entry.targetIds.includes(payload.actionId))).toHaveLength(1);
    });

    it("leaves the dependent blocked until its audit write can succeed", async () => {
      registerActionsFunction(sdk as never, kv as never);
      const { action: dependent } = await sdk.trigger("mem::action-create", {
        title: "Dependent action",
        edges: [{ type: "requires", targetActionId: "act_1" }],
      });
      const payload = { actionId: "act_1", agentId: "agent-a", result: "done" };
      await sdk.trigger("mem::lease-acquire", payload);
      const set = kv.set;
      const spy = vi.spyOn(kv, "set").mockImplementation(async (scope, id, row) => {
        if (scope.startsWith("mem:audit:") && (row as AuditEntry).operation === "action_update" &&
            (row as AuditEntry).targetIds.includes(dependent.id)) {
          throw new Error("unblock audit unavailable");
        }
        return set(scope, id, row);
      });
      await expect(sdk.trigger("mem::lease-release", payload)).rejects.toThrow("unblock audit unavailable");
      spy.mockRestore();
      expect((await kv.get<Action>(KV.actions, dependent.id))?.status).toBe("blocked");
      expect(await sdk.trigger("mem::lease-release", payload)).toEqual({ success: true, released: true });
      expect((await kv.get<Action>(KV.actions, dependent.id))?.status).toBe("pending");
      const audits = await kv.list<AuditEntry>(KV.auditMonth(auditMonthOf(new Date().toISOString())));
      expect(audits.filter((entry) => entry.operation === "action_update" &&
        entry.targetIds.includes(dependent.id))).toHaveLength(1);
    });

    it.each([
      ["checkpoint", "unblock"],
      ["checkpoint", "index"],
      ["checkpoint", "gate"],
      ["sentinel", "unblock"],
      ["sentinel", "gate"],
      ["sentinel check", "unblock"],
      ["sentinel check", "gate"],
    ])("resumes %s unblocking after a %s audit failure", async (kind, failure) => {
      registerActionsFunction(sdk as never, kv as never);
      registerCheckpointsFunction(sdk as never, kv as never);
      registerSentinelsFunction(sdk as never, kv as never);
      const { action } = await sdk.trigger("mem::action-create", { title: "Gated action" });
      let finish: () => Promise<unknown>;
      let gateId: string;
      let gateFunction: string;
      if (kind === "checkpoint") {
        const { checkpoint } = await sdk.trigger("mem::checkpoint-create", {
          name: "Approval", linkedActionIds: [action.id],
        });
        gateId = checkpoint.id;
        gateFunction = "mem::checkpoint-resolve";
        finish = () => sdk.trigger(gateFunction, { checkpointId: gateId, status: "passed", result: "approved" });
      } else {
        const { sentinel } = await sdk.trigger("mem::sentinel-create", {
          name: "Approval", type: "approval", linkedActionIds: [action.id],
        });
        gateId = sentinel.id;
        gateFunction = "mem::sentinel-trigger";
        finish = () => sdk.trigger(gateFunction, { sentinelId: gateId, result: "approved" });
        await kv.set(KV.actions, action.id, { ...action, status: "blocked" });
      }
      const set = kv.set;
      const get = kv.get;
      let auditIndexReads = 0;
      const getSpy = vi.spyOn(kv, "get").mockImplementation(async (scope, id) => {
        if (failure === "index" && scope === KV.auditMonths && ++auditIndexReads === 2) {
          throw new Error("unblock audit unavailable");
        }
        return get(scope, id);
      });
      const spy = vi.spyOn(kv, "set").mockImplementation(async (scope, id, row) => {
        const audit = row as AuditEntry;
        if (failure === "gate" && audit.functionId === gateFunction && audit.targetIds?.includes(gateId)) {
          await set(scope, id, row);
          throw new Error("unblock audit unavailable");
        }
        if (failure === "unblock" && audit.operation === "action_update" && audit.targetIds.includes(action.id)) {
          throw new Error("unblock audit unavailable");
        }
        return set(scope, id, row);
      });
      await expect(finish()).rejects.toThrow("unblock audit unavailable");
      spy.mockRestore();
      getSpy.mockRestore();
      expect((await kv.get<Action>(KV.actions, action.id))?.status).toBe("blocked");
      if (kind === "sentinel check") {
        expect(await sdk.trigger("mem::sentinel-check", {})).toMatchObject({ success: true, checkedCount: 0 });
      } else {
        expect(await finish()).toMatchObject({ success: true, unblockedCount: 1 });
      }
      expect((await kv.get<Action>(KV.actions, action.id))?.status).toBe("pending");
      expect(await finish()).toMatchObject({ success: false });
      const audits = await kv.list<AuditEntry>(KV.auditMonth(auditMonthOf(new Date().toISOString())));
      expect(audits.filter((entry) => entry.operation === "action_update" &&
        entry.targetIds.includes(action.id) && entry.details.newStatus === "pending")).toHaveLength(1);
      const gateAudits = audits.filter((entry) => entry.functionId === gateFunction && entry.targetIds.includes(gateId));
      expect(gateAudits).toHaveLength(1);
      expect(gateAudits[0]?.details.result).toBe("approved");
    });

    it("rejects a structured result without consuming the lease", async () => {
      const payload = { actionId: "act_1", agentId: "agent-a" };
      const { lease } = await sdk.trigger("mem::lease-acquire", payload);
      expect(await sdk.trigger("mem::lease-release", { ...payload, result: { status: "done" } }))
        .toEqual({ success: false, error: "result must be a string" });
      expect((await kv.get<Lease>(KV.leases, lease.id))?.status).toBe("active");
    });

    it("returns error when no active lease exists for agent", async () => {
      const result = (await sdk.trigger("mem::lease-release", {
        actionId: "act_1",
        agentId: "agent-a",
      })) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toBe("no active lease found for this agent");
    });

    it("returns error when actionId or agentId is missing", async () => {
      const result = (await sdk.trigger("mem::lease-release", {
        actionId: "",
        agentId: "agent-a",
      })) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toBe("actionId and agentId are required");
    });
  });

  describe("mem::lease-renew", () => {
    it("renews an active non-expired lease", async () => {
      const acquired = (await sdk.trigger("mem::lease-acquire", {
        actionId: "act_1",
        agentId: "agent-a",
      })) as { success: boolean; lease: Lease };

      const originalExpiry = acquired.lease.expiresAt;

      const result = (await sdk.trigger("mem::lease-renew", {
        actionId: "act_1",
        agentId: "agent-a",
      })) as { success: boolean; lease: Lease };

      expect(result.success).toBe(true);
      expect(result.lease.renewedAt).toBeDefined();
      expect(
        new Date(result.lease.expiresAt).getTime(),
      ).toBeGreaterThanOrEqual(new Date(originalExpiry).getTime());
    });

    it("returns error when lease is expired", async () => {
      const acquired = (await sdk.trigger("mem::lease-acquire", {
        actionId: "act_1",
        agentId: "agent-a",
      })) as { success: boolean; lease: Lease };

      acquired.lease.expiresAt = new Date(Date.now() - 60000).toISOString();
      await kv.set("mem:leases", acquired.lease.id, acquired.lease);

      const result = (await sdk.trigger("mem::lease-renew", {
        actionId: "act_1",
        agentId: "agent-a",
      })) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toBe("no active (non-expired) lease to renew");
    });

    it("returns error when actionId or agentId is missing", async () => {
      const result = (await sdk.trigger("mem::lease-renew", {
        actionId: "",
        agentId: "agent-a",
      })) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toBe("actionId and agentId are required");
    });
  });

  describe("mem::lease-cleanup", () => {
    it("expires active leases past their expiresAt and resets actions to pending", async () => {
      const acquired = (await sdk.trigger("mem::lease-acquire", {
        actionId: "act_1",
        agentId: "agent-a",
      })) as { success: boolean; lease: Lease };

      acquired.lease.expiresAt = new Date(Date.now() - 60000).toISOString();
      await kv.set("mem:leases", acquired.lease.id, acquired.lease);
      const list = vi.spyOn(kv, "list");

      const result = (await sdk.trigger("mem::lease-cleanup", {})) as {
        success: boolean;
        expired: number;
      };

      expect(result.success).toBe(true);
      expect(result.expired).toBe(1);

      const lease = await kv.get<Lease>("mem:leases", acquired.lease.id);
      expect(lease!.status).toBe("expired");

      const action = await kv.get<Action>("mem:actions", "act_1");
      expect(action!.status).toBe("pending");
      expect(action!.assignedTo).toBeUndefined();
      expect(list.mock.calls.filter(([scope]) => scope === KV.leases)).toHaveLength(2);
    });

    it("does not expire non-expired active leases", async () => {
      await sdk.trigger("mem::lease-acquire", {
        actionId: "act_1",
        agentId: "agent-a",
      });

      const result = (await sdk.trigger("mem::lease-cleanup", {})) as {
        success: boolean;
        expired: number;
      };

      expect(result.success).toBe(true);
      expect(result.expired).toBe(0);

      const action = await kv.get<Action>("mem:actions", "act_1");
      expect(action!.status).toBe("active");
    });

    it("handles multiple expired leases across different actions", async () => {
      const a1 = (await sdk.trigger("mem::lease-acquire", {
        actionId: "act_1",
        agentId: "agent-a",
      })) as { success: boolean; lease: Lease };

      const a4 = (await sdk.trigger("mem::lease-acquire", {
        actionId: "act_4",
        agentId: "agent-b",
      })) as { success: boolean; lease: Lease };

      a1.lease.expiresAt = new Date(Date.now() - 60000).toISOString();
      await kv.set("mem:leases", a1.lease.id, a1.lease);

      a4.lease.expiresAt = new Date(Date.now() - 30000).toISOString();
      await kv.set("mem:leases", a4.lease.id, a4.lease);

      const result = (await sdk.trigger("mem::lease-cleanup", {})) as {
        success: boolean;
        expired: number;
      };

      expect(result.success).toBe(true);
      expect(result.expired).toBe(2);
    });

    it("does not reset action when action is no longer active", async () => {
      const acquired = (await sdk.trigger("mem::lease-acquire", {
        actionId: "act_1",
        agentId: "agent-a",
      })) as { success: boolean; lease: Lease };

      acquired.lease.expiresAt = new Date(Date.now() - 60000).toISOString();
      await kv.set("mem:leases", acquired.lease.id, acquired.lease);

      const action = await kv.get<Action>("mem:actions", "act_1");
      action!.status = "done";
      await kv.set("mem:actions", "act_1", action);
      const list = vi.spyOn(kv, "list");

      await sdk.trigger("mem::lease-cleanup", {});

      const updatedAction = await kv.get<Action>("mem:actions", "act_1");
      expect(updatedAction!.status).toBe("done");
      expect(list.mock.calls.filter(([scope]) => scope === KV.leases)).toHaveLength(1);
    });

    it("does not rescan leases for missing, pending, or reassigned actions", async () => {
      const expiredLease = {
        agentId: "agent-a",
        status: "active",
        acquiredAt: "2026-02-01T00:00:00Z",
        expiresAt: "2026-02-01T00:01:00Z",
      } as const;
      const pending = makeAction("act_1");
      const reassigned = { ...makeAction("act_4", "active"), assignedTo: "agent-b" };
      await kv.set(KV.actions, pending.id, pending);
      await kv.set(KV.actions, reassigned.id, reassigned);
      for (const actionId of [pending.id, reassigned.id, "missing"]) {
        const id = `lease_${actionId}`;
        await kv.set(KV.leases, id, { ...expiredLease, id, actionId });
      }
      const list = vi.spyOn(kv, "list");

      expect(await sdk.trigger("mem::lease-cleanup", {})).toEqual({ success: true, expired: 3 });

      expect(list.mock.calls.filter(([scope]) => scope === KV.leases)).toHaveLength(1);
      expect(await kv.get(KV.actions, pending.id)).toEqual(pending);
      expect(await kv.get(KV.actions, reassigned.id)).toEqual(reassigned);
      expect(await kv.get(KV.actions, "missing")).toBeNull();
    });

    it("keeps an eligible action active when it has another unexpired lease", async () => {
      const { lease } = (await sdk.trigger("mem::lease-acquire", {
        actionId: "act_1",
        agentId: "agent-a",
      })) as { lease: Lease };
      const otherLease = { ...lease, id: "other_lease" };
      await kv.set(KV.leases, otherLease.id, otherLease);
      await kv.set(KV.leases, lease.id, { ...lease, expiresAt: new Date(Date.now() - 60000).toISOString() });
      const list = vi.spyOn(kv, "list");

      expect(await sdk.trigger("mem::lease-cleanup", {})).toEqual({ success: true, expired: 1 });

      expect(list.mock.calls.filter(([scope]) => scope === KV.leases)).toHaveLength(2);
      expect(await kv.get(KV.leases, lease.id)).toMatchObject({ status: "expired" });
      expect(await kv.get(KV.leases, otherLease.id)).toEqual(otherLease);
      expect(await kv.get(KV.actions, "act_1")).toMatchObject({ status: "active", assignedTo: "agent-a" });
    });
  });
});
