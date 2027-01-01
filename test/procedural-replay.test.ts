import { afterEach, expect, it, vi } from "vitest";
import { registerConsolidationPipelineFunction } from "../src/functions/consolidation-pipeline.js";
import { registerSkillExtractFunctions } from "../src/functions/skill-extract.js";
import { KV } from "../src/state/schema.js";
import type { ProceduralMemory } from "../src/types.js";
import { mockKV, mockSdk } from "./helpers/mocks.js";

const procedure = (name: string) =>
  `<procedure name="${name}" trigger="testing"><step>check</step></procedure>`;

function pattern(id: string) {
  return {
    id, type: "pattern", isLatest: true, content: `private pattern ${id}`,
    project: "app", agentId: "alpha", sessionIds: ["s1", "s2"],
  };
}

function register(kv: ReturnType<typeof mockKV>, summarize: () => Promise<string>, identity = "model-v1") {
  const sdk = mockSdk();
  const provider = { name: "mock", compress: vi.fn(), summarize };
  registerConsolidationPipelineFunction(sdk as never, kv as never, provider, identity);
  registerSkillExtractFunctions(sdk as never, kv as never, provider);
  return {
    decay: () => sdk.trigger("mem::consolidate-pipeline", { tier: "decay", force: true }),
    run: (project?: string) => sdk.trigger("mem::consolidate-pipeline", { tier: "procedural", force: true, project }),
    async rankedNames() {
      const { matches } = await sdk.trigger("mem::skill-match", { query: "testing" }) as {
        matches: { skill: ProceduralMemory }[];
      };
      return matches.map(({ skill }) => skill.name);
    },
  };
}

async function fixture() {
  vi.stubEnv("AGENTMEMORY_EXTRACT_CACHE", "true");
  const kv = mockKV();
  for (const id of ["a", "b"]) await kv.set(KV.memories, id, pattern(id));
  const summarize = vi.fn(async () => procedure("extracted"));
  const procedures = () => kv.list<ProceduralMemory>(KV.procedural);
  return { kv, summarize, procedures, ...register(kv, summarize) };
}

afterEach(() => vi.unstubAllEnvs());

it("keeps skill scores and order stable on replay, including after worker restart", async () => {
  const { kv, summarize, run, rankedNames, procedures } = await fixture();
  await kv.set(KV.procedural, "control", {
    id: "control", name: "control", triggerCondition: "testing", steps: ["check"],
    frequency: 1, strength: 0.65, sourceSessionIds: ["s3"],
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  });
  await run();
  const initial = structuredClone(await procedures());
  expect(await rankedNames()).toEqual(["control", "extracted"]);
  await run();
  const restarted = register(kv, summarize);
  await restarted.run();
  expect(await restarted.rankedNames()).toEqual(["control", "extracted"]);
  expect(await procedures()).toEqual(initial);
  expect(summarize).toHaveBeenCalledOnce();
  expect(JSON.stringify(await kv.list(KV.config))).not.toContain("private pattern");
});

it("coalesces overlapping sweeps and only counts a repeated name once", async () => {
  const { summarize, run, procedures } = await fixture();
  summarize.mockResolvedValue(procedure("extracted") + procedure("EXTRACTED"));
  await Promise.all([run(), run(), run()]);
  expect(summarize).toHaveBeenCalledOnce();
  expect(await procedures()).toMatchObject([{ frequency: 1, strength: 0.5 }]);
});

it("keeps newly credited evidence when an earlier decay write completes late", async () => {
  vi.stubEnv("CONSOLIDATION_DECAY_DAYS", "30");
  const { kv, run, decay, procedures, summarize } = await fixture();
  await run();
  const [first] = await procedures();
  await kv.set(KV.procedural, first.id, { ...first, updatedAt: "2000-01-01T00:00:00Z" });
  await kv.set(KV.memories, "c", pattern("c"));

  const write = kv.set;
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  let started!: () => void;
  const pending = new Promise<void>(resolve => { started = resolve; });
  kv.set = async (scope, key, value) => {
    if (scope === KV.procedural && (value as ProceduralMemory).frequency === 1) {
      started();
      await blocked;
    }
    return write(scope, key, value);
  };

  const older = decay();
  await pending;
  const newer = run();
  await new Promise<void>(resolve => setImmediate(resolve));
  release();
  await Promise.all([older, newer]);
  expect(await procedures()).toMatchObject([{ frequency: 2, strength: 0.2 }]);
  await run();
  expect(summarize).toHaveBeenCalledTimes(2);
});

it("ignores iteration order but detects edits, recurrence and source ownership changes", async () => {
  const { kv, summarize, run, procedures } = await fixture();
  await run();
  await kv.delete(KV.memories, "a");
  await kv.set(KV.memories, "a", { ...pattern("a"), sessionIds: ["s2", "s1"] });
  await run();
  expect(summarize).toHaveBeenCalledOnce();
  const edited = { ...pattern("a"), content: "new steps" };
  const repeated = { ...edited, recurrence: 3 };
  const moved = { ...repeated, project: "tools" };
  for (const row of [edited, repeated, moved, { ...moved, agentId: "beta" }]) {
    await kv.set(KV.memories, "a", row);
    await run();
    await run();
  }
  expect(summarize).toHaveBeenCalledTimes(5);
  expect(await procedures()).toMatchObject([{ frequency: 5 }]);
});

it("only skips inference in the same scope with the same model, without counting a new model as evidence", async () => {
  const { kv, summarize, run, procedures } = await fixture();
  await run("app");
  await run();
  const changed = register(kv, summarize, "model-v2");
  await changed.run();
  await changed.run();
  expect(summarize).toHaveBeenCalledTimes(3);
  vi.stubEnv("AGENTMEMORY_EXTRACT_CACHE", "false");
  await changed.run();
  await changed.run();
  expect(summarize).toHaveBeenCalledTimes(5);
  expect(await procedures()).toMatchObject([{ frequency: 1, strength: 0.5 }]);
});

it("retries extraction after provider errors, malformed output and incomplete publication", async () => {
  const { kv, summarize, run, procedures } = await fixture();
  summarize.mockRejectedValueOnce(new Error("timeout"))
    .mockResolvedValueOnce("<procedures><procedure")
    .mockResolvedValue(procedure("first") + procedure("second"));
  await run();
  await run();
  const set = kv.set;
  const failure = vi.spyOn(kv, "set").mockImplementation(async (scope, key, value) => {
    if (scope === KV.procedural && (value as ProceduralMemory).name === "second") throw new Error("write failed");
    return set(scope, key, value);
  });
  await run();
  failure.mockRestore();
  expect(await procedures()).toMatchObject([{ name: "first", frequency: 1 }]);
  await run();
  await run();
  expect(summarize).toHaveBeenCalledTimes(4);
  expect(await procedures()).toMatchObject([{ name: "first", frequency: 1 }, { name: "second", frequency: 1 }]);
});

it("regenerates missing procedures without reinforcing the survivors", async () => {
  const { kv, summarize, run, procedures } = await fixture();
  summarize.mockResolvedValue(procedure("first") + procedure("second"));
  await run();
  const [, second] = await procedures();
  await kv.delete(KV.procedural, second.id);
  await run();
  await run();
  expect(summarize).toHaveBeenCalledTimes(2);
  expect(await procedures()).toMatchObject([{ name: "first", frequency: 1 }, { name: "second", frequency: 1 }]);
});

it("retries a truncated response after the last complete procedure", async () => {
  const { summarize, run, procedures } = await fixture();
  summarize.mockResolvedValueOnce(`<procedures>${procedure("first")}<procedure name="second"`)
    .mockResolvedValue(`<procedures>${procedure("first")}${procedure("second")}</procedures>`);
  await run();
  await run();
  await run();
  expect(summarize).toHaveBeenCalledTimes(2);
  expect(await procedures()).toMatchObject([{ name: "first", frequency: 1 }, { name: "second", frequency: 1 }]);
});

it("discards an answer if a pattern changed while inference was running", async () => {
  const { kv, summarize, run, procedures } = await fixture();
  const state = Object.assign(kv, { memoryRevision: 0 });
  summarize.mockImplementationOnce(async () => {
    await kv.set(KV.memories, "a", { ...pattern("a"), content: "different pattern" });
    state.memoryRevision++;
    return procedure("stale");
  });
  await run();
  expect(await procedures()).toEqual([]);
  await run();
  expect(await procedures()).toMatchObject([{ name: "extracted", frequency: 1 }]);
});

it("only checks published keys on a hit and leaves unrelated procedures unread", async () => {
  const { kv, run, procedures } = await fixture();
  await run();
  const [output] = await procedures();
  const getMany = vi.fn((scope: string, keys: string[]) => Promise.all(keys.map(key => kv.get(scope, key))));
  Object.assign(kv, { getMany });
  const list = vi.spyOn(kv, "list");
  const result = await run();
  expect(result).toMatchObject({ results: { procedural: { cacheHit: true, newProcedures: 0 } } });
  expect(getMany).toHaveBeenCalledWith(KV.procedural, [output.id]);
  expect(list).not.toHaveBeenCalledWith(KV.procedural);
});

it("invalidates the prior run when a restore reuses a procedure ID", async () => {
  const { kv, summarize, run, procedures } = await fixture();
  await run();
  const [saved] = await procedures();
  await kv.set(KV.procedural, saved.id, { ...saved, name: "imported", patternEvidence: undefined });
  await run();
  await run();
  expect(summarize).toHaveBeenCalledTimes(2);
  expect(await procedures()).toMatchObject([{ name: "imported", frequency: 1 }, { name: "extracted", frequency: 1 }]);
});

it("checks output content without treating normal decay as an edit", async () => {
  const { kv, summarize, run, procedures } = await fixture();
  await run();
  const [saved] = await procedures();
  const decayed = { ...saved, strength: 0.3 };
  await kv.set(KV.procedural, saved.id, decayed);
  await run();
  expect(summarize).toHaveBeenCalledOnce();
  const edited = { ...decayed, steps: ["edited after import"] };
  await kv.set(KV.procedural, saved.id, edited);
  await run();
  await run();
  expect(summarize).toHaveBeenCalledTimes(2);
  expect(await procedures()).toMatchObject([edited, { steps: ["check"], frequency: 1 }]);
});

it("keeps unrelated projects out of explicitly scoped inference", async () => {
  const { kv, summarize, run, procedures } = await fixture();
  await run("app");
  await kv.set(KV.memories, "other", { ...pattern("other"), project: "other" });
  await run("app");
  await run("other");
  await kv.delete(KV.memories, "other");
  await run("app");
  expect(summarize).toHaveBeenCalledOnce();
  expect(await procedures()).toMatchObject([{ frequency: 1, strength: 0.5 }]);
});

it("does not reinforce an earlier evidence set when an extra pattern is removed", async () => {
  const { kv, run, procedures } = await fixture();
  await run();
  for (let cycle = 0; cycle < 3; cycle++) {
    await kv.set(KV.memories, "extra", pattern("extra"));
    await run();
    await kv.delete(KV.memories, "extra");
    await run();
  }
  expect(await procedures()).toMatchObject([{ frequency: 2, strength: 0.6 }]);
});

it("caches an explicit empty result and retries blank or incomplete responses", async () => {
  const { kv, summarize, run, procedures } = await fixture();
  summarize.mockResolvedValueOnce("  ").mockResolvedValueOnce("<procedures>")
    .mockResolvedValue("<procedures> </procedures>");
  await run();
  await run();
  await run();
  expect(await run()).toMatchObject({ results: { procedural: { cacheHit: true } } });
  expect(summarize).toHaveBeenCalledTimes(3);
  await kv.set(KV.memories, "extra", pattern("extra"));
  await run();
  expect(summarize).toHaveBeenCalledTimes(4);
  expect(await procedures()).toEqual([]);
});

it("bounds the evidence digests carried by each procedure", async () => {
  const { kv, run, procedures } = await fixture();
  for (let i = 0; i < 40; i++) {
    await kv.set(KV.memories, "a", { ...pattern("a"), content: "revision " + i });
    await run();
  }
  const [saved] = await procedures();
  expect(saved.frequency).toBe(40);
  expect(saved.patternEvidence?.lineages).toHaveLength(2);
  expect(saved.patternEvidence?.batches).toHaveLength(8);
  expect(saved.patternEvidence?.projects).toHaveLength(32);
  expect(saved.patternEvidence?.sources).toHaveLength(64);
  expect(JSON.stringify(saved.patternEvidence)).not.toContain("revision");
});

it.each([1, 80])("does not count a project again after a global pass with %i other patterns", async (n) => {
  const { kv, run, procedures, summarize } = await fixture();
  for (let i = 0; i < n; i++) {
    const id = "000-" + i;
    await kv.set(KV.memories, id, { ...pattern(id), project: "other" });
  }
  await run();
  await run("app");
  await run("app");
  expect(summarize).toHaveBeenCalledTimes(2);
  expect(await procedures()).toMatchObject([{ frequency: 1, strength: 0.5 }]);
});

it("publishes the right workflow when two projects use the same skill name", async () => {
  const { kv, run, procedures, summarize } = await fixture();
  for (const id of ["cli-one", "cli-two"]) {
    await kv.set(KV.memories, id, { ...pattern(id), project: "cli" });
  }
  summarize.mockResolvedValueOnce(procedure("Build").replace("check", "npm test"))
    .mockResolvedValue(procedure("Build").replace("check", "cargo test"));
  await run("app");
  await run("cli");
  await run("cli");
  expect(summarize).toHaveBeenCalledTimes(2);
  expect(await procedures()).toMatchObject([
    { steps: ["npm test"], frequency: 1, strength: 0.5 },
    { steps: ["cargo test"], frequency: 1, strength: 0.5 },
  ]);
});

it("remembers alternating large batches without letting individual revisions evict them", async () => {
  const { kv, run, procedures } = await fixture();
  for (const project of ["app", "cli"]) {
    for (let i = 0; i < 80; i++) {
      const id = project + i;
      await kv.set(KV.memories, id, { ...pattern(id), project });
    }
  }
  for (const scope of ["app", "cli", "app", "cli", undefined]) await run(scope);
  expect(await procedures()).toMatchObject([{ frequency: 2, strength: 0.6 }]);
});

it("treats trigger casing as equivalent and preserves case-sensitive steps", async () => {
  const { run, procedures, summarize } = await fixture();
  vi.stubEnv("AGENTMEMORY_EXTRACT_CACHE", "false");
  await run();
  summarize.mockResolvedValueOnce(procedure("Extracted").replace("testing", "Testing"));
  await run();
  expect(await procedures()).toMatchObject([{ triggerCondition: "testing", frequency: 1 }]);
  summarize.mockResolvedValueOnce(procedure("extracted").replace("check", "Check"));
  await run();
  expect(await procedures()).toHaveLength(2);
});

it("does not treat losing supporting sessions, observations or saves as new evidence", async () => {
  const { kv, run, procedures, summarize } = await fixture();
  const original = { ...pattern("a"), sessionIds: ["s1", "s2", "s3"], recurrence: 4, sourceObservationIds: ["o1", "o2"] };
  for (const row of [original, { ...original, recurrence: 3 }, { ...pattern("a"), sourceObservationIds: ["o1"] }]) {
    await kv.set(KV.memories, "a", row);
    await run();
  }
  expect(summarize).toHaveBeenCalledTimes(3);
  expect(await procedures()).toMatchObject([{ frequency: 1, strength: 0.5 }]);
  await kv.set(KV.memories, "a", { ...pattern("a"), sourceObservationIds: ["o3"] });
  await run();
  expect(await procedures()).toMatchObject([{ frequency: 2, strength: 0.6 }]);
});

it("can match a whole project and a subset of another in the same pass", async () => {
  const { kv, run, procedures } = await fixture();
  for (let i = 0; i < 80; i++) {
    const id = "00" + i;
    await kv.set(KV.memories, id, { ...pattern(id), project: "other" });
  }
  await kv.set(KV.memories, "extra", pattern("extra"));
  await run();
  await kv.delete(KV.memories, "extra");
  await run();
  expect(await procedures()).toMatchObject([{ frequency: 1, strength: 0.5 }]);
});

it("keeps global patterns separate from a matching session skill", async () => {
  const { kv, run, procedures } = await fixture();
  const scoped = {
    id: "skill", project: "app", agentId: "alpha", name: "extracted", triggerCondition: "testing",
    steps: ["check"], frequency: 1, strength: 0.6, sourceSessionIds: ["s3"],
  };
  await kv.set(KV.procedural, scoped.id, scoped);
  await run();
  await run();
  expect(await procedures()).toMatchObject([scoped, { name: "extracted", strength: 0.5, frequency: 1 }]);
});

it("ignores incomplete imported procedures while reconciling other workflows", async () => {
  const { kv, run, procedures } = await fixture();
  await kv.set(KV.procedural, "old", { id: "old", name: "legacy", steps: ["old"] });
  await run();
  await run();
  expect(await procedures()).toMatchObject([{ id: "old" }, { name: "extracted", frequency: 1 }]);
});

it("recognizes published procedures after a store reorders object keys", async () => {
  const { kv, run, procedures, summarize } = await fixture();
  await run();
  const [saved] = await procedures();
  const roundTrip = JSON.parse(JSON.stringify(saved, (_, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
      : value,
  ));
  await kv.set(KV.procedural, saved.id, roundTrip);
  await run();
  expect(summarize).toHaveBeenCalledOnce();
});

it.each([
  { patterns: 6, observations: 8 },
  { patterns: 22, observations: 0 },
  { patterns: 80, observations: 0 },
])("keeps ranking stable when a project with $patterns patterns shrinks past the source budget", async ({ patterns, observations }) => {
  const { kv, run, procedures } = await fixture();
  const ids = Array.from({ length: patterns }, (_, i) => String(i));
  await kv.delete(KV.memories, "a");
  await kv.delete(KV.memories, "b");
  const sourceObservationIds = Array.from({ length: observations }, (_, i) => "obs" + i);
  for (const id of ids) await kv.set(KV.memories, id, { ...pattern(id), sourceObservationIds });
  await run();
  const [first] = await procedures();
  if (patterns > 64) expect(first.patternEvidence?.lineages).toBeUndefined();
  for (const id of ["0", "1"]) {
    await kv.delete(KV.memories, id);
    await run();
    await run();
    expect(await procedures()).toMatchObject([{ frequency: 1, strength: 0.5, updatedAt: first.updatedAt }]);
  }
  await kv.set(KV.memories, "2", { ...pattern("2"), sourceObservationIds, content: "different workflow" });
  await run();
  await run();
  expect(await procedures()).toMatchObject([{ frequency: 2, strength: 0.6 }]);
  await kv.set(KV.memories, "new", pattern("new"));
  await run();
  expect(await procedures()).toMatchObject([{ frequency: 3, strength: 0.7 }]);
});

it.each(["a", "successor"])("credits a replacement observation when the number of sessions drops (%s)", async (id) => {
  const { kv, run, procedures } = await fixture();
  const sessionIds = ["s1", "s2", "s3", "s4"];
  const sourceObservationIds = Array.from({ length: 8 }, (_, i) => "obs" + i);
  for (const key of ["a", "b", "c", "d", "e", "f"]) {
    await kv.set(KV.memories, key, { ...pattern(key), sessionIds, sourceObservationIds });
  }
  await run();
  await kv.delete(KV.memories, "a");
  await kv.set(KV.memories, id, {
    ...pattern("a"), id, sessionIds: sessionIds.slice(1), recurrence: 2,
    sourceObservationIds: ["fresh", ...sourceObservationIds.slice(1)],
  });
  await run();
  await run();
  expect(await procedures()).toMatchObject([{ frequency: 2, strength: 0.6 }]);
});

it.each([2, 6])("follows pattern lineage across source loss and replacement with %i patterns", async (count) => {
  const { kv, run, procedures, summarize } = await fixture();
  const ids = ["a", "b", "c", "d", "e", "f"].slice(0, count);
  const sources = Array.from({ length: 8 }, (_, i) => "obs" + i);
  for (const id of ids) {
    await kv.set(KV.memories, id, { ...pattern(id), sourceObservationIds: sources });
  }
  await run();
  const [initial] = await procedures();
  let head = "a";
  const supersedes: string[] = [];
  async function replace(id: string, sourceObservationIds: string[]) {
    const previous = await kv.get<Record<string, unknown>>(KV.memories, head);
    await kv.set(KV.memories, head, { ...previous, isLatest: false });
    supersedes.unshift(head);
    await kv.set(KV.memories, id, {
      ...pattern("a"), id, parentId: head, supersedes: [...supersedes], sourceObservationIds,
    });
    head = id;
    await run();
    await run();
  }
  await replace("z", sources.slice(1));
  await replace("m", sources.slice(2));
  expect(await procedures()).toMatchObject([{ frequency: 1, strength: 0.5, updatedAt: initial.updatedAt }]);
  await replace("n", ["new", ...sources.slice(3)]);
  expect(await procedures()).toMatchObject([{ frequency: 2, strength: 0.6 }]);
  expect(summarize).toHaveBeenCalledTimes(4);
});

it("credits new observations after a net loss in an oversized project across restart", async () => {
  const { kv, summarize, run, procedures } = await fixture();
  const sessionIds = ["s1", "s2", "s3", "s4"];
  const sources = Array.from({ length: 8 }, (_, n) => "observation-" + n);
  for (const id of ["a", "b", "c", "d", "e", "f"]) {
    await kv.set(KV.memories, id, { ...pattern(id), sessionIds, sourceObservationIds: sources });
  }
  await run();
  const restored = register(kv, summarize);
  await kv.delete(KV.memories, "a");
  const successor = { ...pattern("a"), id: "z", parentId: "a", supersedes: ["a"], sessionIds, recurrence: 2 };
  await kv.set(KV.memories, "z", { ...successor, sourceObservationIds: ["fresh", ...sources.slice(2)] });
  await restored.run();
  await restored.run();
  expect(await procedures()).toMatchObject([{ frequency: 2, strength: 0.6 }]);
  await kv.set(KV.memories, "z", { ...successor, sourceObservationIds: sources.slice(2) });
  await restored.run();
  expect(await procedures()).toMatchObject([{ frequency: 2, strength: 0.6 }]);
  expect(JSON.stringify(await kv.list(KV.config))).not.toContain("observation-0");
});

it("keeps large source lists off skill records and never reads them on a hit", async () => {
  const { kv, run, procedures } = await fixture();
  for (let i = 0; i < 50; i++) {
    const id = "many-" + i;
    await kv.set(KV.memories, id, pattern(id));
  }
  await run();
  const [skill] = await procedures();
  expect(skill.patternEvidence?.sources).toHaveLength(0);
  const get = vi.spyOn(kv, "get");
  await run();
  expect(get.mock.calls.filter(([scope]) => scope === KV.config)).toHaveLength(1);
  const saved = await kv.list<{ sources?: unknown[] }[]>(KV.config);
  const snapshots = saved.find(Array.isArray);
  expect(snapshots?.[0].sources).toHaveLength(156);
});

it("does not promote a previously counted source after its older snapshot is evicted", async () => {
  const { kv, run, procedures } = await fixture();
  // Two versions cannot both fit in the shared history.
  const others = Array.from({ length: 4096 }, (_, i) => "obs-" + i);
  await kv.set(KV.memories, "b", { ...pattern("b"), sourceObservationIds: others });
  async function select(sourceObservationIds: string[]) {
    await kv.set(KV.memories, "a", { ...pattern("a"), sourceObservationIds });
    await run();
  }
  await select(["old", "kept", "other"]);
  await select(["new", "kept", "other"]);
  expect(await procedures()).toMatchObject([{ frequency: 2, strength: 0.6 }]);
  await select(["old", "kept", "new"]);
  expect(await procedures()).toMatchObject([{ frequency: 2, strength: 0.6 }]);
  await select(["old", "kept"]);
  await run();
  expect(await procedures()).toMatchObject([{ frequency: 2, strength: 0.6 }]);
});

it.each([80, 4096])("credits a new pattern when two expire alongside %i observations", async n => {
  const { kv, run, procedures } = await fixture();
  const row = (id: string, size: number) => ({
    ...pattern(id),
    sourceObservationIds: Array.from({ length: size }, (_, i) => id + "-source-" + i),
  });
  await kv.set(KV.memories, "b", row("b", n));
  for (const id of ["c", "d"]) await kv.set(KV.memories, id, row(id, 10));
  await run();
  await kv.set(KV.memories, "a", row("a", 1));
  await run();
  expect(await procedures()).toMatchObject([{ frequency: 2, strength: 0.6 }]);
  await kv.delete(KV.memories, "c");
  await kv.delete(KV.memories, "d");
  await kv.set(KV.memories, "e", row("e", 10));
  await run();
  await run();
  expect(await procedures()).toMatchObject([{ frequency: 3, strength: 0.7 }]);
});
