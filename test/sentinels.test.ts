import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { rearmTimerSentinels, registerSentinelsFunction } from "../src/functions/sentinels.js";
import { registerActionsFunction } from "../src/functions/actions.js";
import { queryAudit, recordAudit, runAuditRetentionSweep } from "../src/functions/audit.js";
import { registerExportImportFunction } from "../src/functions/export-import.js";
import { registerSketchesFunction } from "../src/functions/sketches.js";
import { KV } from "../src/state/schema.js";
import type { Action, ActionEdge, Sentinel } from "../src/types.js";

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
    async *iterate<T>(scope: string) {
      const entries = store.get(scope);
      if (entries?.size) yield Array.from(entries.values()) as T[];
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

describe("Sentinels Functions", () => {
  let sdk: ReturnType<typeof mockSdk>;
  let kv: ReturnType<typeof mockKV>;

  beforeEach(() => {
    sdk = mockSdk();
    kv = mockKV();
    registerSentinelsFunction(sdk as never, kv as never);
    registerActionsFunction(sdk as never, kv as never);
  });

  describe("mem::sentinel-create", () => {
    it("creates a webhook sentinel with valid config", async () => {
      const result = (await sdk.trigger("mem::sentinel-create", {
        name: "deploy-hook",
        type: "webhook",
        config: { path: "/hooks/deploy" },
      })) as { success: boolean; sentinel: Sentinel };

      expect(result.success).toBe(true);
      expect(result.sentinel.id).toMatch(/^snl_/);
      expect(result.sentinel.name).toBe("deploy-hook");
      expect(result.sentinel.type).toBe("webhook");
      expect(result.sentinel.status).toBe("watching");
      expect(result.sentinel.config).toEqual({ path: "/hooks/deploy" });
      expect(result.sentinel.linkedActionIds).toEqual([]);
      expect(result.sentinel.createdAt).toBeDefined();
    });

    it("creates a timer sentinel with valid config", async () => {
      const result = (await sdk.trigger("mem::sentinel-create", {
        name: "timeout-check",
        type: "timer",
        config: { durationMs: 5000 },
      })) as { success: boolean; sentinel: Sentinel };

      expect(result.success).toBe(true);
      expect(result.sentinel.type).toBe("timer");
      expect(result.sentinel.status).toBe("watching");
    });

    it("creates a threshold sentinel with valid config", async () => {
      const result = (await sdk.trigger("mem::sentinel-create", {
        name: "high-calls",
        type: "threshold",
        config: { metric: "api_calls", operator: "gt", value: 100 },
      })) as { success: boolean; sentinel: Sentinel };

      expect(result.success).toBe(true);
      expect(result.sentinel.type).toBe("threshold");
    });

    it("creates a pattern sentinel with valid config", async () => {
      const result = (await sdk.trigger("mem::sentinel-create", {
        name: "error-watcher",
        type: "pattern",
        config: { pattern: "error|fail" },
      })) as { success: boolean; sentinel: Sentinel };

      expect(result.success).toBe(true);
      expect(result.sentinel.type).toBe("pattern");
    });

    it("creates an approval sentinel without config", async () => {
      const result = (await sdk.trigger("mem::sentinel-create", {
        name: "needs-approval",
        type: "approval",
      })) as { success: boolean; sentinel: Sentinel };

      expect(result.success).toBe(true);
      expect(result.sentinel.type).toBe("approval");
      expect(result.sentinel.config).toEqual({});
    });

    it("creates a custom sentinel without config", async () => {
      const result = (await sdk.trigger("mem::sentinel-create", {
        name: "custom-gate",
        type: "custom",
      })) as { success: boolean; sentinel: Sentinel };

      expect(result.success).toBe(true);
      expect(result.sentinel.type).toBe("custom");
    });

    it("returns error when name is missing", async () => {
      const result = (await sdk.trigger("mem::sentinel-create", {
        type: "webhook",
        config: { path: "/hooks/deploy" },
      })) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("name is required");
    });

    it("returns error for invalid type", async () => {
      const result = (await sdk.trigger("mem::sentinel-create", {
        name: "bad-type",
        type: "invalid_type",
      })) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("type must be one of");
    });

    it("returns error for timer config missing durationMs", async () => {
      const result = (await sdk.trigger("mem::sentinel-create", {
        name: "bad-timer",
        type: "timer",
        config: {},
      })) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("positive durationMs");
    });

    it("returns error for timer config with negative durationMs", async () => {
      const result = (await sdk.trigger("mem::sentinel-create", {
        name: "neg-timer",
        type: "timer",
        config: { durationMs: -100 },
      })) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("positive durationMs");
    });

    it("returns error for threshold config missing metric", async () => {
      const result = (await sdk.trigger("mem::sentinel-create", {
        name: "bad-threshold",
        type: "threshold",
        config: { operator: "gt", value: 10 },
      })) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("threshold config requires");
    });

    it("returns error for threshold config with invalid operator", async () => {
      const result = (await sdk.trigger("mem::sentinel-create", {
        name: "bad-op",
        type: "threshold",
        config: { metric: "calls", operator: "gte", value: 10 },
      })) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("threshold config requires");
    });

    it("returns error for threshold config missing value", async () => {
      const result = (await sdk.trigger("mem::sentinel-create", {
        name: "no-val",
        type: "threshold",
        config: { metric: "calls", operator: "gt" },
      })) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("threshold config requires");
    });

    it("returns error for pattern config missing pattern", async () => {
      const result = (await sdk.trigger("mem::sentinel-create", {
        name: "bad-pattern",
        type: "pattern",
        config: {},
      })) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("pattern config requires");
    });

    it("returns error for webhook config missing path", async () => {
      const result = (await sdk.trigger("mem::sentinel-create", {
        name: "bad-webhook",
        type: "webhook",
        config: {},
      })) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("webhook config requires");
    });

    it("creates gated_by edges for linkedActionIds", async () => {
      const action = (await sdk.trigger("mem::action-create", {
        title: "Gated task",
      })) as { success: boolean; action: Action };

      const result = (await sdk.trigger("mem::sentinel-create", {
        name: "gate-sentinel",
        type: "approval",
        linkedActionIds: [action.action.id],
      })) as { success: boolean; sentinel: Sentinel };

      expect(result.success).toBe(true);
      expect(result.sentinel.linkedActionIds).toEqual([action.action.id]);

      const edges = await kv.list<ActionEdge>("mem:action-edges");
      const gatedEdges = edges.filter(
        (e) =>
          e.type === "gated_by" &&
          e.sourceActionId === action.action.id &&
          e.targetActionId === result.sentinel.id,
      );
      expect(gatedEdges.length).toBe(1);
    });

    it("returns error for non-existent linkedActionId", async () => {
      const result = (await sdk.trigger("mem::sentinel-create", {
        name: "bad-link",
        type: "approval",
        linkedActionIds: ["nonexistent_action"],
      })) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("linked action not found");
    });

    it.each([Infinity, NaN, Number.MAX_VALUE, "60000", -1])("rejects unusable expiresInMs %s before saving", async (expiresInMs) => {
      expect(await sdk.trigger("mem::sentinel-create", {
        name: "bad deadline", type: "timer", config: { durationMs: 60000 }, expiresInMs,
      })).toMatchObject({ success: false });
      expect(await kv.list("mem:sentinels")).toEqual([]);
    });

    it("sets expiresAt when expiresInMs is provided", async () => {
      const result = (await sdk.trigger("mem::sentinel-create", {
        name: "expiring",
        type: "custom",
        expiresInMs: 60000,
      })) as { success: boolean; sentinel: Sentinel };

      expect(result.success).toBe(true);
      expect(result.sentinel.expiresAt).toBeDefined();
      const created = new Date(result.sentinel.createdAt).getTime();
      const expires = new Date(result.sentinel.expiresAt!).getTime();
      expect(expires - created).toBeCloseTo(60000, -2);
    });
  });

  describe("mem::sentinel-trigger", () => {
    it("triggers a watching sentinel", async () => {
      const sentinel = (await sdk.trigger("mem::sentinel-create", {
        name: "trigger-me",
        type: "approval",
      })) as { success: boolean; sentinel: Sentinel };

      const result = (await sdk.trigger("mem::sentinel-trigger", {
        sentinelId: sentinel.sentinel.id,
        result: { approvedBy: "admin" },
      })) as { success: boolean; sentinel: Sentinel; unblockedCount: number };

      expect(result.success).toBe(true);
      expect(result.sentinel.status).toBe("triggered");
      expect(result.sentinel.triggeredAt).toBeDefined();
      expect(result.sentinel.result).toEqual({ approvedBy: "admin" });
      expect(result.unblockedCount).toBe(0);
    });

    it("returns error when triggering already-triggered sentinel", async () => {
      const sentinel = (await sdk.trigger("mem::sentinel-create", {
        name: "already-fired",
        type: "custom",
      })) as { success: boolean; sentinel: Sentinel };

      await sdk.trigger("mem::sentinel-trigger", {
        sentinelId: sentinel.sentinel.id,
      });

      const result = (await sdk.trigger("mem::sentinel-trigger", {
        sentinelId: sentinel.sentinel.id,
      })) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("already triggered");
    });

    it("returns error for non-existent sentinel", async () => {
      const result = (await sdk.trigger("mem::sentinel-trigger", {
        sentinelId: "nonexistent_sentinel",
      })) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("sentinel not found");
    });

    it("returns error when sentinelId is missing", async () => {
      const result = (await sdk.trigger("mem::sentinel-trigger", {})) as {
        success: boolean;
        error: string;
      };

      expect(result.success).toBe(false);
      expect(result.error).toContain("sentinelId is required");
    });

    it("unblocks gated actions when triggered", async () => {
      const action = (await sdk.trigger("mem::action-create", {
        title: "Blocked task",
      })) as { success: boolean; action: Action };

      const sentinel = (await sdk.trigger("mem::sentinel-create", {
        name: "gate",
        type: "approval",
        linkedActionIds: [action.action.id],
      })) as { success: boolean; sentinel: Sentinel };

      await sdk.trigger("mem::action-update", {
        actionId: action.action.id,
        status: "blocked",
      });

      const result = (await sdk.trigger("mem::sentinel-trigger", {
        sentinelId: sentinel.sentinel.id,
      })) as { success: boolean; sentinel: Sentinel; unblockedCount: number };

      expect(result.success).toBe(true);
      expect(result.unblockedCount).toBe(1);

      const updated = (await sdk.trigger("mem::action-get", {
        actionId: action.action.id,
      })) as { success: boolean; action: Action };

      expect(updated.action.status).toBe("pending");
    });
  });

  describe("timer sentinels", () => {
    const DAY_MS = 86_400_000;

    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    async function createTimer(durationMs: number) {
      const { sentinel } = (await sdk.trigger("mem::sentinel-create", {
        name: "long-timer",
        type: "timer",
        config: { durationMs },
      })) as { sentinel: Sentinel };
      return () => kv.get<Sentinel>("mem:sentinels", sentinel.id);
    }

    it.each([Number.POSITIVE_INFINITY, Number.NaN])(
      "rejects a %s duration",
      async (durationMs) => {
        const result = await sdk.trigger("mem::sentinel-create", {
          name: "endless",
          type: "timer",
          config: { durationMs },
        });

        expect(result).toMatchObject({ success: false });
      },
    );

    it.each([5, 30])("keeps the action blocked when its 30-day timer expires after %i days", async (days) => {
      const { action } = await sdk.trigger("mem::action-create", { title: "Gated task" });
      const { sentinel } = await sdk.trigger("mem::sentinel-create", {
        name: "limited",
        type: "timer",
        linkedActionIds: [action.id],
        config: { durationMs: 30 * DAY_MS },
        expiresInMs: days * DAY_MS,
      });
      await sdk.trigger("mem::action-update", { actionId: action.id, status: "blocked" });
      await vi.advanceTimersByTimeAsync(days * DAY_MS);
      expect(await kv.get("mem:sentinels", sentinel.id)).toMatchObject({ status: "expired" });
      await vi.advanceTimersByTimeAsync(30 * DAY_MS);
      expect(await sdk.trigger("mem::action-get", { actionId: action.id })).toMatchObject({
        action: { status: "blocked" },
      });
    });

    it("checks the stored deadline after restart and consumes it only once", async () => {
      const { sentinel } = await sdk.trigger("mem::sentinel-create", {
        name: "restored", type: "timer", config: { durationMs: 30 * DAY_MS },
      });
      vi.clearAllTimers();
      await vi.advanceTimersByTimeAsync(30 * DAY_MS - 1);
      expect(await sdk.trigger("mem::sentinel-check", {})).toMatchObject({ triggered: [] });
      await vi.advanceTimersByTimeAsync(1);
      const checks = await Promise.all([sdk.trigger("mem::sentinel-check", {}), sdk.trigger("mem::sentinel-check", {})]);
      expect(checks.flatMap((result) => result.triggered)).toEqual([sentinel.id]);
      expect(await kv.get("mem:sentinels", sentinel.id)).toMatchObject({
        status: "triggered", result: { reason: "timer_elapsed", durationMs: 30 * DAY_MS },
      });
    });

    it.each([100, 1100])("fires a stored timer on its own after restarting at %i ms", async (downtime) => {
      const durationMs = 1000;
      const { sentinel } = await sdk.trigger("mem::sentinel-create", {
        name: "restored", type: "timer", config: { durationMs },
      });
      vi.clearAllTimers();
      await vi.advanceTimersByTimeAsync(downtime);

      const restartedSdk = mockSdk();
      registerActionsFunction(restartedSdk as never, kv as never);
      registerSentinelsFunction(restartedSdk as never, kv as never);
      await rearmTimerSentinels(kv as never);
      if (downtime < durationMs) {
        await vi.advanceTimersByTimeAsync(durationMs - downtime - 1);
        expect(await kv.get("mem:sentinels", sentinel.id)).toMatchObject({ status: "watching" });
      }
      await vi.advanceTimersByTimeAsync(1);
      expect(await kv.get("mem:sentinels", sentinel.id)).toMatchObject({
        status: "triggered", result: { reason: "timer_elapsed", durationMs },
      });
    });

    it("re-arms only eligible timers and replaces an already armed callback", async () => {
      const { action } = await sdk.trigger("mem::action-create", { title: "Gated task" });
      const { sentinel } = await sdk.trigger("mem::sentinel-create", {
        name: "timer", type: "timer", config: { durationMs: 1000 }, linkedActionIds: [action.id],
      });
      await sdk.trigger("mem::action-update", { actionId: action.id, status: "blocked" });
      for (const excluded of [
        { id: "webhook", type: "webhook" },
        { id: "cancelled", status: "cancelled" },
        { id: "no-deadline", config: {} },
        { id: "incomplete", linkedActionIds: [action.id] },
      ]) {
        await kv.set("mem:sentinels", excluded.id, { ...sentinel, ...excluded });
      }
      await rearmTimerSentinels(kv as never);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(1000);
      expect(await kv.get("mem:sentinels", sentinel.id)).toMatchObject({ status: "triggered" });
      expect(await kv.get("mem:actions", action.id)).toMatchObject({ status: "pending" });
      expect(await kv.get("mem:sentinels", "incomplete")).toMatchObject({ status: "watching" });
    });

    it("re-arms a timer for surviving linked actions after sketch discard and restart", async () => {
      registerSketchesFunction(sdk as never, kv as never);
      const { sketch } = await sdk.trigger("mem::sketch-create", { title: "Draft" });
      const { action: discarded } = await sdk.trigger("mem::sketch-add", { sketchId: sketch.id, title: "Draft task" });
      const { action: surviving } = await sdk.trigger("mem::action-create", { title: "Gated task" });
      const { sentinel } = await sdk.trigger("mem::sentinel-create", {
        name: "timer", type: "timer", config: { durationMs: 1000 },
        linkedActionIds: [discarded.id, surviving.id],
      });
      await sdk.trigger("mem::action-update", { actionId: surviving.id, status: "blocked" });
      expect(await sdk.trigger("mem::sketch-discard", { sketchId: sketch.id })).toMatchObject({ success: true });
      expect(await kv.get("mem:actions", discarded.id)).toBeNull();
      expect(await kv.list("mem:action-edges")).toMatchObject([
        { type: "gated_by", sourceActionId: surviving.id, targetActionId: sentinel.id },
      ]);

      vi.clearAllTimers();
      await rearmTimerSentinels(kv as never);
      await vi.advanceTimersByTimeAsync(1000);
      expect(await kv.get("mem:sentinels", sentinel.id)).toMatchObject({ status: "triggered" });
      expect(await kv.get("mem:actions", surviving.id)).toMatchObject({ status: "pending" });
    });

    it.each([
      { scenario: "linkedActionIds is missing", linkedActionIds: undefined, lookupFails: false },
      { scenario: "linkedActionIds is malformed", linkedActionIds: "action-id", lookupFails: false },
      { scenario: "linked-action lookup rejects", linkedActionIds: ["offline-action"], lookupFails: true },
    ])(
      "recovers later timers when $scenario",
      async ({ linkedActionIds, lookupFails }) => {
        const first = { id: "first", name: "first", type: "timer", status: "watching",
          config: { durationMs: 1000 }, createdAt: new Date().toISOString() };
        const later = { ...first, id: "later", linkedActionIds: [] };
        await kv.set("mem:sentinels", first.id, { ...first, linkedActionIds });
        await kv.set("mem:sentinels", later.id, later);
        const get = kv.get;
        const error = new Error("action lookup offline");
        const lookup = vi.spyOn(kv, "get").mockImplementation((scope, id) =>
          scope === "mem:actions" && id === "offline-action" ? Promise.reject(error) : get(scope, id));
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
          await rearmTimerSentinels(kv as never);
          if (lookupFails) {
            expect(lookup).toHaveBeenCalledWith("mem:actions", "offline-action");
            expect(warn).toHaveBeenCalledWith("Timer sentinel recovery failed", first.id, error);
          } else {
            expect(warn).toHaveBeenCalledWith("Skipping timer sentinel with invalid linkedActionIds", first.id);
          }
          await vi.advanceTimersByTimeAsync(1000);
          expect(await kv.get("mem:sentinels", first.id)).toMatchObject({ status: "watching" });
          expect(await kv.get("mem:sentinels", later.id)).toMatchObject({ status: "triggered" });
        } finally {
          warn.mockRestore();
        }
      },
    );

    it("does nothing on empty state and surfaces a scan failure to startup", async () => {
      await rearmTimerSentinels(kv as never);
      expect(vi.getTimerCount()).toBe(0);
      vi.spyOn(kv, "iterate").mockImplementation(() => { throw new Error("state offline"); });
      await expect(rearmTimerSentinels(kv as never)).rejects.toThrow("state offline");
    });

    it.each(["mem::sentinel-check", "mem::sentinel-expire", "mem::heal"])(
      "fires a timer that came due before its expiry when %s runs first after both passed",
      async (first) => {
        const { action } = await sdk.trigger("mem::action-create", { title: "Gated task" });
        const { sentinel } = await sdk.trigger("mem::sentinel-create", {
          name: "due-first", type: "timer", linkedActionIds: [action.id],
          config: { durationMs: DAY_MS }, expiresInMs: 2 * DAY_MS,
        });
        await sdk.trigger("mem::action-update", { actionId: action.id, status: "blocked" });
        vi.clearAllTimers();
        await vi.advanceTimersByTimeAsync(3 * DAY_MS);

        if (first === "mem::heal") {
          const { registerDiagnosticsFunction } = await import("../src/functions/diagnostics.js");
          registerDiagnosticsFunction(sdk as never, kv as never);
          const report = await sdk.trigger("mem::diagnose", { categories: ["sentinels"] });
          expect(report.checks.some((c: { name: string }) => c.name === "expired-sentinel:" + sentinel.id)).toBe(false);
          expect(await sdk.trigger(first, { categories: ["sentinels"], dryRun: true })).toMatchObject({ fixed: 0 });
        }
        await sdk.trigger(first, { categories: ["sentinels"] });
        await sdk.trigger("mem::sentinel-check", {});

        expect(await kv.get("mem:sentinels", sentinel.id)).toMatchObject({ status: "triggered" });
        expect(await sdk.trigger("mem::action-get", { actionId: action.id })).toMatchObject({
          action: { status: "pending" },
        });
      },
    );

    it("does not allow an expired timer to be fired after its callback was lost", async () => {
      const { sentinel } = await sdk.trigger("mem::sentinel-create", {
        name: "stale", type: "timer", config: { durationMs: 30 * DAY_MS }, expiresInMs: DAY_MS,
      });
      vi.clearAllTimers();
      await vi.advanceTimersByTimeAsync(2 * DAY_MS);
      expect(await sdk.trigger("mem::sentinel-trigger", { sentinelId: sentinel.id })).toMatchObject({ success: false });
      expect(await kv.get("mem:sentinels", sentinel.id)).toMatchObject({ status: "expired" });
    });

    it.each([
      { when: "at its deadline", elapsedMs: DAY_MS, expiresInMs: undefined },
      { when: "after its deadline and later expiry", elapsedMs: 3 * DAY_MS, expiresInMs: 2 * DAY_MS },
    ])("keeps timer_elapsed on a manual trigger $when after its callback was lost", async ({ elapsedMs, expiresInMs }) => {
      const { action } = await sdk.trigger("mem::action-create", { title: "after timer" });
      const { sentinel } = await sdk.trigger("mem::sentinel-create", {
        name: "overdue", type: "timer", config: { durationMs: DAY_MS }, expiresInMs, linkedActionIds: [action.id],
      });
      await sdk.trigger("mem::action-update", { actionId: action.id, status: "blocked" });
      vi.clearAllTimers();
      await vi.advanceTimersByTimeAsync(elapsedMs);

      expect(await sdk.trigger("mem::sentinel-trigger", { sentinelId: sentinel.id, result: "manual" }))
        .toEqual({ success: false, error: "sentinel already triggered" });
      expect(await kv.get("mem:sentinels", sentinel.id)).toMatchObject({
        status: "triggered",
        result: { reason: "timer_elapsed", durationMs: DAY_MS },
      });
      expect(await sdk.trigger("mem::action-get", { actionId: action.id })).toMatchObject({
        action: { status: "pending" },
      });
    });

    it("accepts a manual result before the timer deadline", async () => {
      const { sentinel } = await sdk.trigger("mem::sentinel-create", {
        name: "early", type: "timer", config: { durationMs: DAY_MS },
      });
      await vi.advanceTimersByTimeAsync(DAY_MS - 1);
      expect(await sdk.trigger("mem::sentinel-trigger", { sentinelId: sentinel.id, result: "manual" }))
        .toMatchObject({ success: true, sentinel: { status: "triggered", result: "manual" } });
      await vi.advanceTimersByTimeAsync(1);
      expect(await kv.get("mem:sentinels", sentinel.id)).toMatchObject({ result: "manual" });
    });

    it.each([DAY_MS, 2 * DAY_MS])("lets healing expire timers when expiry comes first or ties (%i)", async durationMs => {
      const { registerDiagnosticsFunction } = await import("../src/functions/diagnostics.js");
      registerDiagnosticsFunction(sdk as never, kv as never);
      const { sentinel } = await sdk.trigger("mem::sentinel-create", {
        name: "cutoff", type: "timer", config: { durationMs }, expiresInMs: DAY_MS,
      });
      vi.clearAllTimers();
      await vi.advanceTimersByTimeAsync(3 * DAY_MS);
      expect(await sdk.trigger("mem::heal", { categories: ["sentinels"] })).toMatchObject({ fixed: 1 });
      expect(await sdk.trigger("mem::sentinel-check", {})).toMatchObject({ triggered: [] });
      expect(await kv.get("mem:sentinels", sentinel.id)).toMatchObject({ status: "expired" });
    });

    it("re-arms the final hop when the clock moves back during a state read", async () => {
      const read = await createTimer(1_000);
      const get = kv.get;
      vi.spyOn(kv, "get").mockImplementationOnce(async (scope, key) => {
        vi.setSystemTime(Date.now() - 500);
        return get(scope, key);
      });
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.advanceTimersByTimeAsync(499);
      expect((await read())?.status).toBe("watching");
      await vi.advanceTimersByTimeAsync(1);
      expect((await read())?.status).toBe("triggered");
    });

    it.each(["2026-02-01T00:00:00.000Z", "2026-03-01T00:00:00.000Z"])(
      "keeps both expiry audits when a sentinel is restored and expires at %s",
      async secondExpiry => {
        const firstExpiry = "2026-02-01T00:00:00.000Z";
        vi.setSystemTime(new Date(firstExpiry).getTime() - DAY_MS);
        registerExportImportFunction(sdk as never, kv as never);
        const { sentinel } = await sdk.trigger("mem::sentinel-create", {
          name: "restored", type: "approval", expiresInMs: DAY_MS,
        });
        const exportData = structuredClone(await sdk.trigger("mem::export", { collections: ["sentinels"] }));
        vi.setSystemTime(new Date(firstExpiry));
        expect(await sdk.trigger("mem::sentinel-expire", {})).toMatchObject({ expired: 1 });

        expect(await sdk.trigger("mem::import", { exportData, strategy: "merge" })).toMatchObject({ success: true });
        expect(await kv.get("mem:sentinels", sentinel.id)).toMatchObject({ status: "watching" });
        vi.setSystemTime(new Date(secondExpiry));
        expect(await sdk.trigger("mem::sentinel-expire", {})).toMatchObject({ expired: 1 });

        const { entries } = await queryAudit(kv as never, {
          operation: "sentinel_trigger", query: sentinel.id,
        });
        expect(entries).toMatchObject([secondExpiry, firstExpiry].map(timestamp => ({
          functionId: "mem::sentinel-expire", targetIds: [sentinel.id], timestamp,
        })));
      },
    );

    it.each([
      ["a matching replay", "2026-02-01T00:00:00.000Z", 1],
      ["a conflict in the same month", "2026-02-02T00:00:00.000Z", 2],
      ["a conflict in another month", "2026-03-01T00:00:00.000Z", 2],
    ])("preserves the original expiry audit after importing %s", async (_, triggeredAt, count) => {
      const timestamp = "2026-02-01T00:00:00.000Z";
      vi.setSystemTime(new Date(timestamp));
      registerExportImportFunction(sdk as never, kv as never);
      const { sentinel } = await sdk.trigger("mem::sentinel-create", { name: "replayed", type: "approval" });
      const expiryId = "exp_test_000000000001";
      const auditId = `aud_expire_${sentinel.id}_${expiryId}`;
      const functionId = "mem::sentinel-expire";
      const details = { action: "sentinel.expire", status: "expired" };
      const original = await recordAudit(kv as never, "sentinel_trigger", functionId, [sentinel.id], details,
        undefined, undefined, { id: auditId, timestamp });
      const exportData = await sdk.trigger("mem::export", { collections: ["sentinels"] });
      exportData.sentinels = [{
        ...sentinel, status: "expired", triggeredAt, triggerAuditPending: { expiryId, functionId, details },
      }];
      expect(await sdk.trigger("mem::import", { exportData: structuredClone(exportData), strategy: "merge" })).toMatchObject({ success: true });

      const set = kv.set;
      let failCleanup = true;
      const writes = vi.spyOn(kv, "set").mockImplementation(async (scope, key, row) => {
        if (failCleanup && scope === KV.sentinels && key === sentinel.id && !(row as Sentinel).triggerAuditPending) {
          throw new Error("cleanup offline");
        }
        return set(scope, key, row);
      });
      await expect(sdk.trigger("mem::sentinel-expire", {})).rejects.toThrow("cleanup offline");
      if (count === 1) expect(writes).not.toHaveBeenCalledWith(KV.auditMonth("2026-02"), auditId, expect.anything());
      expect(await kv.get(KV.auditMonth("2026-02"), auditId)).toEqual(original);
      const auditFilter = { operation: "sentinel_trigger", query: sentinel.id } as const;
      expect((await queryAudit(kv as never, auditFilter)).entries).toHaveLength(count);

      failCleanup = false;
      writes.mockClear();
      await sdk.trigger("mem::sentinel-expire", {});
      expect(writes.mock.calls.map(([scope]) => scope)).toEqual([KV.sentinels]);
      expect((await queryAudit(kv as never, auditFilter)).entries).toHaveLength(count);
      expect(await kv.get(KV.sentinels, sentinel.id)).not.toHaveProperty("triggerAuditPending");

      expect(await sdk.trigger("mem::import", { exportData: structuredClone(exportData), strategy: "merge" })).toMatchObject({ success: true });
      await sdk.trigger("mem::sentinel-expire", {});
      expect((await queryAudit(kv as never, auditFilter)).entries).toHaveLength(count);
      expect(await kv.get(KV.auditMonth("2026-02"), auditId)).toEqual(original);

      if (triggeredAt.slice(0, 7) !== timestamp.slice(0, 7)) {
        vi.setSystemTime(new Date("2026-04-01T00:00:00.000Z"));
        expect(await runAuditRetentionSweep(kv as never, 1)).toMatchObject({ droppedMonths: ["2026-02"] });
        const retained = (await queryAudit(kv as never, auditFilter)).entries;
        expect(retained).toHaveLength(1);

        expect(await sdk.trigger("mem::import", { exportData, strategy: "merge" })).toMatchObject({ success: true });
        await sdk.trigger("mem::sentinel-expire", {});
        expect((await queryAudit(kv as never, auditFilter)).entries).toEqual(retained);
      }
    });

    it.each(["mem::sentinel-check", "mem::sentinel-trigger", "mem::sentinel-expire"])(
      "recovers one expiry audit through %s after a failed write",
      async method => {
        const { sentinel } = await sdk.trigger("mem::sentinel-create", {
          name: "retry", type: "timer", config: { durationMs: 2 * DAY_MS }, expiresInMs: DAY_MS,
        });
        vi.clearAllTimers();
        await vi.advanceTimersByTimeAsync(DAY_MS);
        const set = kv.set;
        let offline = true;
        kv.set = async (scope, key, row) => {
          if (offline && scope.startsWith("mem:audit:") && scope !== "mem:audit:months") {
            // One path loses the acknowledgement after the audit actually persisted.
            if (method === "mem::sentinel-trigger") await set(scope, key, row);
            throw new Error("audit offline");
          }
          return set(scope, key, row);
        };
        await expect(sdk.trigger("mem::sentinel-check", {})).rejects.toThrow("audit offline");
        const expired = await kv.get<Sentinel>("mem:sentinels", sentinel.id);
        expect(expired?.status).toBe("expired");
        offline = false;
        await vi.advanceTimersByTimeAsync(32 * DAY_MS);
        await Promise.all([1, 2].map(() => sdk.trigger(method, { sentinelId: sentinel.id })));
        const rows = await kv.list<{ functionId: string }>("mem:audit:" + expired!.triggeredAt!.slice(0, 7));
        expect(rows.filter(row => row.functionId === "mem::sentinel-expire")).toHaveLength(1);
        expect(await kv.get("mem:sentinels", sentinel.id)).not.toHaveProperty("triggerAuditPending");
      },
    );

    it("does not revive a cancelled timer on the second hop or during a check", async () => {
      const { sentinel } = await sdk.trigger("mem::sentinel-create", {
        name: "cancelled", type: "timer", config: { durationMs: 30 * DAY_MS },
      });
      await vi.advanceTimersByTimeAsync(25 * DAY_MS);
      await sdk.trigger("mem::sentinel-cancel", { sentinelId: sentinel.id });
      await vi.advanceTimersByTimeAsync(5 * DAY_MS);
      expect(await sdk.trigger("mem::sentinel-check", {})).toMatchObject({ triggered: [] });
      expect(await kv.get("mem:sentinels", sentinel.id)).toMatchObject({ status: "cancelled" });
    });

    it.each([2_147_483_647, 2_147_483_648, 30 * DAY_MS, 60 * DAY_MS])(
      "triggers after %i ms and not before",
      async (durationMs) => {
        const read = await createTimer(durationMs);

        await vi.advanceTimersByTimeAsync(durationMs - 1);
        expect((await read())?.status).toBe("watching");

        await vi.advanceTimersByTimeAsync(1);
        expect(await read()).toMatchObject({
          status: "triggered",
          result: { reason: "timer_elapsed", durationMs },
        });
      },
    );
  });

  describe("interrupted create", () => {
    afterEach(() => vi.useRealTimers());

    async function blockedAction(title: string) {
      const { action } = await sdk.trigger("mem::action-create", { title });
      await sdk.trigger("mem::action-update", { actionId: action.id, status: "blocked" });
      return action as Action;
    }

    const status = async (action: Action) => (await kv.get<Action>("mem:actions", action.id))?.status;

    it.each([
      { path: "mem::sentinel-trigger", type: "custom", config: {} },
      { path: "mem::sentinel-check", type: "threshold", config: { metric: "api_calls", operator: "gt", value: 1 } },
      { path: "mem::sentinel-check", type: "pattern", config: { pattern: "deployed" } },
      { path: "mem::sentinel-check", type: "timer", config: { durationMs: 1000 } },
    ])("$path releases only the actions a $type sentinel gated", async ({ path, type, config }) => {
      vi.useFakeTimers();
      const gated = await blockedAction("gated");
      const ungated = await blockedAction("ungated");
      const set = kv.set;
      let edgeWrites = 0;
      vi.spyOn(kv, "set").mockImplementation(async (scope, key, row) => {
        if (scope === "mem:action-edges" && ++edgeWrites === 2) throw new Error("state offline");
        return set(scope, key, row);
      });
      await expect(sdk.trigger("mem::sentinel-create", {
        name: "partial", type, config, linkedActionIds: [gated.id, ungated.id],
      })).rejects.toThrow("state offline");
      const [sentinel] = await kv.list<Sentinel>("mem:sentinels");
      await kv.set("mem:metrics", "api_calls", { totalCalls: 2 });
      await kv.set("mem:sessions", "s1", { id: "s1" });
      await kv.set("mem:obs:s1", "o1", { id: "o1", title: "deployed", timestamp: new Date().toISOString() });
      await vi.advanceTimersByTimeAsync(1000);

      await sdk.trigger(path, { sentinelId: sentinel.id });

      expect(await kv.get("mem:sentinels", sentinel.id)).toMatchObject({ status: "triggered" });
      expect(await status(gated)).toBe("pending");
      expect(await status(ungated)).toBe("blocked");
    });

    it.each(["mem::sentinel-trigger", "mem::sentinel-check"])(
      "does not release an ungated action when %s retries a pending release",
      async (path) => {
        const ungated = await blockedAction("ungated");
        await kv.set("mem:sentinels", "partial", {
          id: "partial", type: "custom", status: "triggered", config: {},
          linkedActionIds: [ungated.id], unblockingPending: true,
        });

        await sdk.trigger(path, { sentinelId: "partial" });

        expect(await status(ungated)).toBe("blocked");
      },
    );

    it("holds a check that races a create until every gate is written", async () => {
      const actions = [await blockedAction("first"), await blockedAction("second")];
      await kv.set("mem:metrics", "api_calls", { totalCalls: 2 });
      const set = kv.set;
      let check: Promise<unknown> | undefined;
      vi.spyOn(kv, "set").mockImplementation(async (scope, key, row) => {
        if (scope === "mem:action-edges" && !check) {
          check = sdk.trigger("mem::sentinel-check", {});
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        return set(scope, key, row);
      });

      await sdk.trigger("mem::sentinel-create", {
        name: "racing", type: "threshold",
        config: { metric: "api_calls", operator: "gt", value: 1 },
        linkedActionIds: actions.map((action) => action.id),
      });
      await check;

      expect(await Promise.all(actions.map(status))).toEqual(["pending", "pending"]);
    });
  });

  describe("mem::sentinel-cancel", () => {
    it("cancels a watching sentinel", async () => {
      const sentinel = (await sdk.trigger("mem::sentinel-create", {
        name: "cancel-me",
        type: "custom",
      })) as { success: boolean; sentinel: Sentinel };

      const result = (await sdk.trigger("mem::sentinel-cancel", {
        sentinelId: sentinel.sentinel.id,
      })) as { success: boolean; sentinel: Sentinel };

      expect(result.success).toBe(true);
      expect(result.sentinel.status).toBe("cancelled");
    });

    it("returns error when cancelling non-watching sentinel", async () => {
      const sentinel = (await sdk.trigger("mem::sentinel-create", {
        name: "already-triggered",
        type: "custom",
      })) as { success: boolean; sentinel: Sentinel };

      await sdk.trigger("mem::sentinel-trigger", {
        sentinelId: sentinel.sentinel.id,
      });

      const result = (await sdk.trigger("mem::sentinel-cancel", {
        sentinelId: sentinel.sentinel.id,
      })) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("cannot cancel sentinel with status");
    });

    it("returns error for non-existent sentinel", async () => {
      const result = (await sdk.trigger("mem::sentinel-cancel", {
        sentinelId: "nonexistent_sentinel",
      })) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("sentinel not found");
    });

    it("returns error when sentinelId is missing", async () => {
      const result = (await sdk.trigger("mem::sentinel-cancel", {})) as {
        success: boolean;
        error: string;
      };

      expect(result.success).toBe(false);
      expect(result.error).toContain("sentinelId is required");
    });
  });

  describe("mem::sentinel-list", () => {
    beforeEach(async () => {
      await sdk.trigger("mem::sentinel-create", {
        name: "webhook-1",
        type: "webhook",
        config: { path: "/a" },
      });
      await sdk.trigger("mem::sentinel-create", {
        name: "timer-1",
        type: "timer",
        config: { durationMs: 1000 },
      });
      await sdk.trigger("mem::sentinel-create", {
        name: "approval-1",
        type: "approval",
      });
    });

    it("returns all sentinels", async () => {
      const result = (await sdk.trigger("mem::sentinel-list", {})) as {
        success: boolean;
        sentinels: Sentinel[];
      };

      expect(result.success).toBe(true);
      expect(result.sentinels.length).toBe(3);
    });

    it("filters by status", async () => {
      const all = (await sdk.trigger("mem::sentinel-list", {})) as {
        sentinels: Sentinel[];
      };
      await sdk.trigger("mem::sentinel-trigger", {
        sentinelId: all.sentinels[0].id,
      });

      const result = (await sdk.trigger("mem::sentinel-list", {
        status: "triggered",
      })) as { success: boolean; sentinels: Sentinel[] };

      expect(result.success).toBe(true);
      expect(result.sentinels.length).toBe(1);
      expect(result.sentinels[0].status).toBe("triggered");
    });

    it("filters by type", async () => {
      const result = (await sdk.trigger("mem::sentinel-list", {
        type: "webhook",
      })) as { success: boolean; sentinels: Sentinel[] };

      expect(result.success).toBe(true);
      expect(result.sentinels.length).toBe(1);
      expect(result.sentinels[0].type).toBe("webhook");
    });

    it("filters by both status and type", async () => {
      const result = (await sdk.trigger("mem::sentinel-list", {
        status: "watching",
        type: "approval",
      })) as { success: boolean; sentinels: Sentinel[] };

      expect(result.success).toBe(true);
      expect(result.sentinels.length).toBe(1);
      expect(result.sentinels[0].type).toBe("approval");
      expect(result.sentinels[0].status).toBe("watching");
    });
  });

  describe("mem::sentinel-expire", () => {
    it("expires sentinels past their expiresAt", async () => {
      await sdk.trigger("mem::sentinel-create", {
        name: "will-expire",
        type: "custom",
        expiresInMs: 1,
      });

      await new Promise((r) => setTimeout(r, 10));

      const result = (await sdk.trigger("mem::sentinel-expire", {})) as {
        success: boolean;
        expired: number;
      };

      expect(result.success).toBe(true);
      expect(result.expired).toBe(1);

      const list = (await sdk.trigger("mem::sentinel-list", {
        status: "expired",
      })) as { sentinels: Sentinel[] };
      expect(list.sentinels.length).toBe(1);
    });

    it("skips sentinels that have not expired", async () => {
      await sdk.trigger("mem::sentinel-create", {
        name: "not-expired",
        type: "custom",
        expiresInMs: 600000,
      });

      const result = (await sdk.trigger("mem::sentinel-expire", {})) as {
        success: boolean;
        expired: number;
      };

      expect(result.success).toBe(true);
      expect(result.expired).toBe(0);
    });

    it("skips sentinels without expiresAt", async () => {
      await sdk.trigger("mem::sentinel-create", {
        name: "no-expiry",
        type: "custom",
      });

      const result = (await sdk.trigger("mem::sentinel-expire", {})) as {
        success: boolean;
        expired: number;
      };

      expect(result.success).toBe(true);
      expect(result.expired).toBe(0);
    });

    it("skips non-watching sentinels even if expired", async () => {
      const sentinel = (await sdk.trigger("mem::sentinel-create", {
        name: "already-cancelled",
        type: "custom",
        expiresInMs: 1,
      })) as { success: boolean; sentinel: Sentinel };

      await sdk.trigger("mem::sentinel-cancel", {
        sentinelId: sentinel.sentinel.id,
      });

      await new Promise((r) => setTimeout(r, 10));

      const result = (await sdk.trigger("mem::sentinel-expire", {})) as {
        success: boolean;
        expired: number;
      };

      expect(result.success).toBe(true);
      expect(result.expired).toBe(0);
    });
  });

  describe("mem::sentinel-check", () => {
    it("checks expiry under the lock before applying matched conditions", async () => {
      await kv.set("mem:metrics", "api_calls", { totalCalls: 150 });
      const { sentinel } = await sdk.trigger("mem::sentinel-create", {
        name: "expired", type: "threshold",
        config: { metric: "api_calls", operator: "gt", value: 100 },
      });
      await kv.set("mem:sentinels", sentinel.id, { ...sentinel, expiresAt: new Date(0).toISOString() });
      expect(await sdk.trigger("mem::sentinel-check", {})).toMatchObject({ triggered: [] });
      expect(await kv.get("mem:sentinels", sentinel.id)).toMatchObject({ status: "expired" });
    });

    it("triggers threshold sentinel when condition is met", async () => {
      await kv.set("mem:metrics", "api_calls", {
        totalCalls: 150,
        errorCount: 0,
        avgDurationMs: 50,
      });

      await sdk.trigger("mem::sentinel-create", {
        name: "high-traffic",
        type: "threshold",
        config: { metric: "api_calls", operator: "gt", value: 100 },
      });

      const result = (await sdk.trigger("mem::sentinel-check", {})) as {
        success: boolean;
        triggered: string[];
        checkedCount: number;
      };

      expect(result.success).toBe(true);
      expect(result.triggered.length).toBe(1);
      expect(result.checkedCount).toBe(1);
    });

    it("does not trigger threshold sentinel when condition is not met", async () => {
      await kv.set("mem:metrics", "api_calls", {
        totalCalls: 50,
        errorCount: 0,
        avgDurationMs: 50,
      });

      await sdk.trigger("mem::sentinel-create", {
        name: "low-traffic",
        type: "threshold",
        config: { metric: "api_calls", operator: "gt", value: 100 },
      });

      const result = (await sdk.trigger("mem::sentinel-check", {})) as {
        success: boolean;
        triggered: string[];
        checkedCount: number;
      };

      expect(result.success).toBe(true);
      expect(result.triggered.length).toBe(0);
    });

    it("returns empty triggered list when no active sentinels", async () => {
      const result = (await sdk.trigger("mem::sentinel-check", {})) as {
        success: boolean;
        triggered: string[];
        checkedCount: number;
      };

      expect(result.success).toBe(true);
      expect(result.triggered).toEqual([]);
      expect(result.checkedCount).toBe(0);
    });
  });
});
