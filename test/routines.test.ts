import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { registerRoutinesFunction } from "../src/functions/routines.js";
import { KV } from "../src/state/schema.js";
import { registerApiTriggers } from "../src/triggers/api.js";
import type { Action, Routine, RoutineRun } from "../src/types.js";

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

describe("Routines Functions", () => {
  let sdk: ReturnType<typeof mockSdk>;
  let kv: ReturnType<typeof mockKV>;

  beforeEach(() => {
    sdk = mockSdk();
    kv = mockKV();
    registerRoutinesFunction(sdk as never, kv as never);
  });

  describe("api::routine-create", () => {
    beforeEach(() => {
      registerApiTriggers(sdk as never, kv as never);
    });

    const create = (body: unknown) => sdk.trigger("api::routine-create", {
      method: "POST", headers: { "content-type": "application/json" }, body,
    });

    it.each([
      { tags: 5 }, { tags: ["ci", 5] }, { tags: "" },
    ])("rejects invalid template tags %j at creation", async ({ tags }) => {
      const result = await create({
        name: "Build",
        steps: [{ title: "Compile" }, { title: "Test", actionTemplate: { tags } }],
      });
      expect(result).toMatchObject({ status_code: 400, body: { error: expect.any(String) } });
      expect(await sdk.trigger("mem::routine-list", {})).toMatchObject({ routines: [] });
    });

    it("creates and runs a routine with null template tags", async () => {
      const result = await create({
        name: "Build",
        steps: [{ title: "Compile", actionTemplate: { tags: null } }],
      });
      expect(result).toMatchObject({ status_code: 201, body: { success: true } });
      const routineId = result.body.routine.id;
      const run = await sdk.trigger("mem::routine-run", { routineId });
      expect(run).toMatchObject({ success: true, actionsCreated: 1 });
      expect(await kv.get("mem:actions", run.run.actionIds[0])).toMatchObject({
        tags: [`routine:${routineId}`],
      });
    });

    it("accepts a minimal step and preserves an explicit false frozen flag", async () => {
      const result = await create({ name: "Build", steps: [{ title: "Test" }], frozen: false });
      expect(result).toMatchObject({
        status_code: 201,
        body: { success: true, routine: { name: "Build", frozen: false, steps: [{ title: "Test", order: 0 }] } },
      });
    });

    it.each([
      { steps: [] },
      { steps: [{ title: 123 }] },
      { steps: [{ title: "Test", description: false }] },
      { steps: [{ title: "Test", order: "first" }] },
      { steps: [{ title: "Test", actionTemplate: [] }] },
      { steps: [{ title: "Test", dependsOn: 1 }] },
      { steps: [{ title: "Test", dependsOn: [9] }] },
      { description: 42 },
      { tags: "ci" },
      { sourceProceduralIds: [1] },
      { frozen: "false" },
    ])("rejects invalid routine input %j without persisting it", async (invalid) => {
      const result = await create({ name: "Build", steps: [{ title: "Test" }], ...invalid });
      expect(result).toMatchObject({ status_code: 400, body: { error: expect.any(String) } });
      expect(await sdk.trigger("mem::routine-list", {})).toMatchObject({ routines: [] });
    });
  });

  describe("routine run overrides via REST", () => {
    let routineId: string;

    beforeEach(async () => {
      registerApiTriggers(sdk as never, kv as never);
      const result = await sdk.trigger("mem::routine-create", {
        name: "Build",
        steps: [
          { order: 1, title: "Compile", actionTemplate: { description: "Build", priority: 3, tags: ["build"] } },
          { order: 2, title: "Test", dependsOn: [1], actionTemplate: { tags: ["ci"] } },
        ],
      });
      routineId = result.routine.id;
    });

    const run = (body: unknown) => sdk.trigger("api::routine-run", {
      method: "POST", headers: { "content-type": "application/json" }, body,
    });

    it("returns 400 without writing records when a stored routine has a cycle", async () => {
      const routine = (await kv.get<Routine>(KV.routines, routineId))!;
      await kv.set(KV.routines, routineId, {
        ...routine,
        steps: routine.steps.map((step) =>
          step.order === 1 ? { ...step, dependsOn: [2] } : step,
        ),
      });

      expect(await run({ routineId })).toMatchObject({
        status_code: 400,
        body: { success: false, error: expect.stringMatching(/cycle/i) },
      });
      expect(await kv.list(KV.actions)).toEqual([]);
      expect(await kv.list(KV.actionEdges)).toEqual([]);
      expect(await kv.list(KV.routineRuns)).toEqual([]);
    });

    it("rejects a later step's numeric tags without orphaning actions on retries", async () => {
      const body = { routineId, overrides: { 2: { tags: 5 } } };
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = await run(body).catch((error: unknown) => error);
        expect(await kv.list("mem:actions")).toHaveLength(0);
        expect(await kv.list("mem:action-edges")).toHaveLength(0);
        expect(await kv.list("mem:routine-runs")).toHaveLength(0);
        expect(result).toMatchObject({
          status_code: 400,
          body: { success: false, error: "override for step 2 tags must be an array of strings" },
        });
      }
    });

    it.each([
      { overrides: [] },
      { overrides: { 2: [] } },
      { overrides: { 2: { title: 42 } } },
      { overrides: { 2: { description: false } } },
      { overrides: { 2: { priority: "high" } } },
      { overrides: { 2: { tags: [42] } } },
    ])("rejects malformed input %j without persisting actions or runs", async ({ overrides }) => {
      expect(await run({ routineId, overrides })).toMatchObject({
        status_code: 400,
        body: { success: false, error: expect.any(String) },
      });
      expect(await kv.list("mem:actions")).toHaveLength(0);
      expect(await kv.list("mem:routine-runs")).toHaveLength(0);
    });

    it("runs a stored routine with legacy empty-string template tags", async () => {
      const routine = (await kv.get<Routine>("mem:routines", routineId))!;
      await kv.set("mem:routines", routineId, {
        ...routine,
        steps: routine.steps.map((step) =>
          step.order === 2 ? { ...step, actionTemplate: { tags: "" } } : step),
      });

      const result = await run({ routineId, overrides: { 1: { title: "Compile release" } } });
      expect(result).toMatchObject({ status_code: 201, body: { success: true, actionsCreated: 2 } });
      const [compileId, testId] = result.body.run.actionIds;
      expect(await kv.get("mem:actions", compileId)).toMatchObject({ title: "Compile release" });
      expect(await kv.get("mem:actions", testId)).toMatchObject({
        title: "Test", priority: 5, tags: [`routine:${routineId}`],
      });
    });

    it("treats null overrides like omitted overrides", async () => {
      const result = await run({ routineId, overrides: null });
      expect(result).toMatchObject({ status_code: 201, body: { success: true, actionsCreated: 2 } });
      const [, testId] = result.body.run.actionIds;
      expect(await kv.get("mem:actions", testId)).toMatchObject({
        title: "Test",
        priority: 5,
        tags: ["ci", `routine:${routineId}`],
      });
    });

    it.each([
      {}, null, { title: null }, { description: null }, { priority: null }, { tags: null },
    ])("applies supported overrides and preserves defaults for %j", async (defaults) => {
      const result = await run({
        routineId,
        overrides: {
          1: defaults,
          2: { title: "Integration tests", description: "Run in CI", priority: 0, tags: ["integration"] },
          99: { tags: 5 },
        },
      });
      expect(result).toMatchObject({ status_code: 201, body: { success: true, actionsCreated: 2 } });
      const [compileId, testId] = result.body.run.actionIds;
      expect(await kv.get("mem:actions", compileId)).toMatchObject({
        title: "Compile", description: "Build", priority: 3, tags: ["build", `routine:${routineId}`],
      });
      expect(await kv.get("mem:actions", testId)).toMatchObject({
        title: "Integration tests",
        description: "Run in CI",
        priority: 0,
        tags: ["ci", "integration", `routine:${routineId}`],
      });
    });

    it.each([
      { tags: 5 }, { tags: ["ci", 5] }, { tags: "ci" },
    ])("rejects stored invalid template tags %j before writes", async ({ tags }) => {
      const routine = (await kv.get<Routine>("mem:routines", routineId))!;
      await kv.set("mem:routines", routineId, {
        ...routine,
        steps: routine.steps.map((step) =>
          step.order === 2 ? { ...step, actionTemplate: { tags } } : step),
      });
      const result = await run({ routineId }).catch((error: unknown) => error);
      expect(await kv.list("mem:actions")).toHaveLength(0);
      expect(await kv.list("mem:action-edges")).toHaveLength(0);
      expect(await kv.list("mem:routine-runs")).toHaveLength(0);
      expect(result).toMatchObject({ status_code: 400, body: { error: expect.any(String) } });
    });

    it("runs a stored routine with null template tags", async () => {
      const routine = (await kv.get<Routine>("mem:routines", routineId))!;
      await kv.set("mem:routines", routineId, {
        ...routine,
        steps: routine.steps.map((step) =>
          step.order === 2 ? { ...step, actionTemplate: { tags: null } } : step),
      });
      const result = await run({ routineId });
      expect(result).toMatchObject({ status_code: 201, body: { success: true, actionsCreated: 2 } });
      const [, testId] = result.body.run.actionIds;
      expect(await kv.get("mem:actions", testId)).toMatchObject({ tags: [`routine:${routineId}`] });
    });
  });

  describe("mem::routine-create", () => {
    it("creates a routine with valid data", async () => {
      const result = (await sdk.trigger("mem::routine-create", {
        name: "Deploy Pipeline",
        description: "Standard deploy steps",
        steps: [
          { title: "Build", description: "Run build", actionTemplate: {}, dependsOn: [] },
          { title: "Test", description: "Run tests", actionTemplate: {}, dependsOn: [0] },
        ],
        tags: ["deploy", "ci"],
      })) as { success: boolean; routine: Routine };

      expect(result.success).toBe(true);
      expect(result.routine.id).toMatch(/^rtn_/);
      expect(result.routine.name).toBe("Deploy Pipeline");
      expect(result.routine.description).toBe("Standard deploy steps");
      expect(result.routine.steps.length).toBe(2);
      expect(result.routine.tags).toEqual(["deploy", "ci"]);
      expect(result.routine.createdAt).toBeDefined();
      expect(result.routine.updatedAt).toBeDefined();
      expect(result.routine.frozen).toBe(true);
    });

    it("returns error when name is missing", async () => {
      const result = (await sdk.trigger("mem::routine-create", {
        name: "",
        steps: [{ title: "Step 1", description: "", actionTemplate: {}, dependsOn: [] }],
      })) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toBe("name and steps are required");
    });

    it("returns error when steps array is empty", async () => {
      const result = (await sdk.trigger("mem::routine-create", {
        name: "Empty Routine",
        steps: [],
      })) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toBe("name and steps are required");
    });

    it("returns error when a step has no title", async () => {
      const result = (await sdk.trigger("mem::routine-create", {
        name: "Bad Steps",
        steps: [
          { title: "Good Step", description: "ok", actionTemplate: {}, dependsOn: [] },
          { title: "   ", description: "no title", actionTemplate: {}, dependsOn: [] },
        ],
      })) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toBe("step 1 must have a title");
    });

    it("rejects a step that depends on itself without saving the routine", async () => {
      const result = await sdk.trigger("mem::routine-create", {
        name: "Build pipeline",
        steps: [{ title: "Build", dependsOn: [0] }],
      });

      expect(result).toMatchObject({ success: false, error: expect.stringMatching(/cycle/i) });
      expect(await kv.list(KV.routines)).toEqual([]);
    });

    it("rejects a cycle even when an independent step can start", async () => {
      const result = await sdk.trigger("mem::routine-create", {
        name: "Build pipeline",
        steps: [
          { order: 10, title: "Build", dependsOn: [30] },
          { order: 20, title: "Test", dependsOn: [10] },
          { order: 30, title: "Package", dependsOn: [20] },
          { order: 40, title: "Lint" },
        ],
      });

      expect(result).toMatchObject({ success: false, error: expect.stringMatching(/cycle/i) });
      expect(await kv.list(KV.routines)).toEqual([]);
    });

    it("assigns correct order to steps", async () => {
      const result = (await sdk.trigger("mem::routine-create", {
        name: "Ordered Routine",
        steps: [
          { title: "First", description: "", actionTemplate: {}, dependsOn: [] },
          { title: "Second", description: "", actionTemplate: {}, dependsOn: [] },
          { title: "Third", description: "", actionTemplate: {}, dependsOn: [] },
        ],
      })) as { success: boolean; routine: Routine };

      expect(result.success).toBe(true);
      expect(result.routine.steps[0].order).toBe(0);
      expect(result.routine.steps[1].order).toBe(1);
      expect(result.routine.steps[2].order).toBe(2);
    });

    it("preserves explicit order values", async () => {
      const result = (await sdk.trigger("mem::routine-create", {
        name: "Custom Order",
        steps: [
          { order: 10, title: "First", description: "", actionTemplate: {}, dependsOn: [20] },
          { order: 20, title: "Second", description: "", actionTemplate: {}, dependsOn: [] },
        ],
      })) as { success: boolean; routine: Routine };

      expect(result.success).toBe(true);
      expect(result.routine.steps[0].order).toBe(10);
      expect(result.routine.steps[1].order).toBe(20);
    });

    it("defaults frozen to true when not specified", async () => {
      const result = (await sdk.trigger("mem::routine-create", {
        name: "Default Frozen",
        steps: [{ title: "Step", description: "", actionTemplate: {}, dependsOn: [] }],
      })) as { success: boolean; routine: Routine };

      expect(result.success).toBe(true);
      expect(result.routine.frozen).toBe(true);
    });

    it("respects frozen=false when explicitly set", async () => {
      const result = (await sdk.trigger("mem::routine-create", {
        name: "Unfrozen",
        steps: [{ title: "Step", description: "", actionTemplate: {}, dependsOn: [] }],
        frozen: false,
      })) as { success: boolean; routine: Routine };

      expect(result.success).toBe(true);
      expect(result.routine.frozen).toBe(false);
    });
  });

  describe("mem::routine-list", () => {
    beforeEach(async () => {
      await sdk.trigger("mem::routine-create", {
        name: "Routine A",
        steps: [{ title: "S1", description: "", actionTemplate: {}, dependsOn: [] }],
        tags: ["deploy"],
        frozen: true,
      });
      await sdk.trigger("mem::routine-create", {
        name: "Routine B",
        steps: [{ title: "S1", description: "", actionTemplate: {}, dependsOn: [] }],
        tags: ["test", "ci"],
        frozen: false,
      });
      await sdk.trigger("mem::routine-create", {
        name: "Routine C",
        steps: [{ title: "S1", description: "", actionTemplate: {}, dependsOn: [] }],
        tags: ["deploy", "ci"],
        frozen: true,
      });
    });

    it("lists all routines", async () => {
      const result = (await sdk.trigger("mem::routine-list", {})) as {
        success: boolean;
        routines: Routine[];
      };

      expect(result.success).toBe(true);
      expect(result.routines.length).toBe(3);
    });

    it("filters by frozen=true", async () => {
      const result = (await sdk.trigger("mem::routine-list", {
        frozen: true,
      })) as { success: boolean; routines: Routine[] };

      expect(result.success).toBe(true);
      expect(result.routines.length).toBe(2);
      expect(result.routines.every((r) => r.frozen === true)).toBe(true);
    });

    it("filters by frozen=false", async () => {
      const result = (await sdk.trigger("mem::routine-list", {
        frozen: false,
      })) as { success: boolean; routines: Routine[] };

      expect(result.success).toBe(true);
      expect(result.routines.length).toBe(1);
      expect(result.routines[0].name).toBe("Routine B");
    });

    it("filters by tags", async () => {
      const result = (await sdk.trigger("mem::routine-list", {
        tags: ["deploy"],
      })) as { success: boolean; routines: Routine[] };

      expect(result.success).toBe(true);
      expect(result.routines.length).toBe(2);
      const names = result.routines.map((r) => r.name);
      expect(names).toContain("Routine A");
      expect(names).toContain("Routine C");
    });

    it("filters by tags with multiple matches", async () => {
      const result = (await sdk.trigger("mem::routine-list", {
        tags: ["ci"],
      })) as { success: boolean; routines: Routine[] };

      expect(result.success).toBe(true);
      expect(result.routines.length).toBe(2);
      const names = result.routines.map((r) => r.name);
      expect(names).toContain("Routine B");
      expect(names).toContain("Routine C");
    });
  });

  describe("mem::routine-run", () => {
    let routineId: string;

    beforeEach(async () => {
      const result = (await sdk.trigger("mem::routine-create", {
        name: "Test Pipeline",
        steps: [
          { order: 0, title: "Build", description: "Build step", actionTemplate: { priority: 3 }, dependsOn: [] },
          { order: 1, title: "Test", description: "Test step", actionTemplate: { priority: 5 }, dependsOn: [0] },
          { order: 2, title: "Deploy", description: "Deploy step", actionTemplate: {}, dependsOn: [0, 1] },
        ],
      })) as { success: boolean; routine: Routine };
      routineId = result.routine.id;
    });

    it("creates actions for each step", async () => {
      const result = (await sdk.trigger("mem::routine-run", {
        routineId,
        initiatedBy: "user-1",
      })) as { success: boolean; run: RoutineRun; actionsCreated: number };

      expect(result.success).toBe(true);
      expect(result.actionsCreated).toBe(3);
      expect(result.run.actionIds.length).toBe(3);
      expect(result.run.status).toBe("running");
      expect(result.run.initiatedBy).toBe("user-1");

      const actions = await kv.list<Action>("mem:actions");
      expect(actions.length).toBe(3);
      const titles = actions.map((a) => a.title);
      expect(titles).toContain("Build");
      expect(titles).toContain("Test");
      expect(titles).toContain("Deploy");
    });

    it("rejects an already stored cyclic routine before creating any actions", async () => {
      const routine = (await kv.get<Routine>(KV.routines, routineId))!;
      await kv.set(KV.routines, routineId, {
        ...routine,
        steps: routine.steps.map((step) =>
          step.order === 0 ? { ...step, dependsOn: [2] } : step,
        ),
      });

      const result = await sdk.trigger("mem::routine-run", { routineId });

      expect(result).toMatchObject({ success: false, error: expect.stringMatching(/cycle/i) });
      expect(await kv.list(KV.actions)).toEqual([]);
      expect(await kv.list(KV.actionEdges)).toEqual([]);
      expect(await kv.list(KV.routineRuns)).toEqual([]);
    });

    it("creates dependency edges between steps", async () => {
      const result = (await sdk.trigger("mem::routine-run", {
        routineId,
      })) as { success: boolean; run: RoutineRun; actionsCreated: number };

      expect(result.success).toBe(true);

      const edges = await kv.list<{
        id: string;
        type: string;
        sourceActionId: string;
        targetActionId: string;
      }>("mem:action-edges");

      expect(edges.length).toBe(3);
      expect(edges.every((e) => e.type === "requires")).toBe(true);
    });

    it("creates routine run tracking object", async () => {
      const result = (await sdk.trigger("mem::routine-run", {
        routineId,
        initiatedBy: "agent-x",
      })) as { success: boolean; run: RoutineRun };

      expect(result.run.id).toMatch(/^run_/);
      expect(result.run.routineId).toBe(routineId);
      expect(result.run.status).toBe("running");
      expect(result.run.startedAt).toBeDefined();
      expect(result.run.actionIds.length).toBe(3);
      expect(result.run.initiatedBy).toBe("agent-x");

      const stored = await kv.get<RoutineRun>("mem:routine-runs", result.run.id);
      expect(stored).not.toBeNull();
      expect(stored!.routineId).toBe(routineId);
    });

    it("preserves priority 0 via nullish coalescing", async () => {
      const createResult = (await sdk.trigger("mem::routine-create", {
        name: "Zero Priority",
        steps: [
          { order: 0, title: "Step Zero", description: "", actionTemplate: { priority: 0 }, dependsOn: [] },
        ],
      })) as { success: boolean; routine: Routine };

      const runResult = (await sdk.trigger("mem::routine-run", {
        routineId: createResult.routine.id,
      })) as { success: boolean; run: RoutineRun };

      const actionId = runResult.run.actionIds[0];
      const action = await kv.get<Action>("mem:actions", actionId);
      expect(action!.priority).toBe(0);
    });

    it("tags actions with routine id", async () => {
      const result = (await sdk.trigger("mem::routine-run", {
        routineId,
      })) as { success: boolean; run: RoutineRun };

      for (const actionId of result.run.actionIds) {
        const action = await kv.get<Action>("mem:actions", actionId);
        expect(action!.tags).toContain(`routine:${routineId}`);
      }
    });

    it("returns error when routineId is missing", async () => {
      const result = (await sdk.trigger("mem::routine-run", {
        routineId: "",
      })) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toBe("routineId is required");
    });

    it("returns error when routine is not found", async () => {
      const result = (await sdk.trigger("mem::routine-run", {
        routineId: "rtn_nonexistent",
      })) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toBe("routine not found");
    });
  });

  describe("mem::routine-status", () => {
    let runId: string;
    let actionIds: string[];

    beforeEach(async () => {
      const createResult = (await sdk.trigger("mem::routine-create", {
        name: "Status Test",
        steps: [
          { order: 0, title: "Step A", description: "", actionTemplate: {}, dependsOn: [] },
          { order: 1, title: "Step B", description: "", actionTemplate: {}, dependsOn: [] },
          { order: 2, title: "Step C", description: "", actionTemplate: {}, dependsOn: [] },
        ],
      })) as { success: boolean; routine: Routine };

      const runResult = (await sdk.trigger("mem::routine-run", {
        routineId: createResult.routine.id,
      })) as { success: boolean; run: RoutineRun };

      runId = runResult.run.id;
      actionIds = runResult.run.actionIds;
    });

    it("reports running status when actions are in progress", async () => {
      const result = (await sdk.trigger("mem::routine-status", {
        runId,
      })) as { success: boolean; run: RoutineRun; progress: { total: number; pending: number } };

      expect(result.success).toBe(true);
      expect(result.run.status).toBe("running");
      expect(result.progress.total).toBe(3);
      expect(result.progress.pending).toBe(3);
    });

    it("marks run completed when all actions are done", async () => {
      for (const actionId of actionIds) {
        const action = await kv.get<Action>("mem:actions", actionId);
        action!.status = "done";
        await kv.set("mem:actions", actionId, action);
      }

      const result = (await sdk.trigger("mem::routine-status", {
        runId,
      })) as { success: boolean; run: RoutineRun; progress: { done: number; total: number } };

      expect(result.success).toBe(true);
      expect(result.run.status).toBe("completed");
      expect(result.run.completedAt).toBeDefined();
      expect(result.progress.done).toBe(3);
    });

    it("marks run failed when any action is cancelled", async () => {
      const action = await kv.get<Action>("mem:actions", actionIds[0]);
      action!.status = "cancelled";
      await kv.set("mem:actions", actionIds[0], action);

      const result = (await sdk.trigger("mem::routine-status", {
        runId,
      })) as { success: boolean; run: RoutineRun };

      expect(result.success).toBe(true);
      expect(result.run.status).toBe("failed");
    });

    it("marks run failed when any action is cancelled (mixed statuses)", async () => {
      const action = await kv.get<Action>("mem:actions", actionIds[1]);
      (action as Action).status = "done";
      await kv.set("mem:actions", actionIds[1], action);

      const action2 = await kv.get<Action>("mem:actions", actionIds[2]);
      (action2 as Action).status = "cancelled";
      await kv.set("mem:actions", actionIds[2], action2);

      const result = (await sdk.trigger("mem::routine-status", {
        runId,
      })) as { success: boolean; run: RoutineRun };

      expect(result.success).toBe(true);
      expect(result.run.status).toBe("failed");
    });

    it("returns error when runId is missing", async () => {
      const result = (await sdk.trigger("mem::routine-status", {
        runId: "",
      })) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toBe("runId is required");
    });

    it("returns error when run is not found", async () => {
      const result = (await sdk.trigger("mem::routine-status", {
        runId: "run_nonexistent",
      })) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toBe("run not found");
    });
  });

  describe("mem::routine-freeze", () => {
    it("freezes a routine", async () => {
      const createResult = (await sdk.trigger("mem::routine-create", {
        name: "Unfreeze Me",
        steps: [{ title: "Step", description: "", actionTemplate: {}, dependsOn: [] }],
        frozen: false,
      })) as { success: boolean; routine: Routine };

      expect(createResult.routine.frozen).toBe(false);

      const result = (await sdk.trigger("mem::routine-freeze", {
        routineId: createResult.routine.id,
      })) as { success: boolean; routine: Routine };

      expect(result.success).toBe(true);
      expect(result.routine.frozen).toBe(true);
      expect(result.routine.updatedAt).toBeDefined();
    });

    it("returns error when routineId is missing", async () => {
      const result = (await sdk.trigger("mem::routine-freeze", {
        routineId: "",
      })) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toBe("routineId is required");
    });

    it("returns error when routine is not found", async () => {
      const result = (await sdk.trigger("mem::routine-freeze", {
        routineId: "rtn_nonexistent",
      })) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toBe("routine not found");
    });
  });
});
