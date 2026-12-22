import { mkdtempSync, rmSync, truncateSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { stateScopeFilePath } from "../src/functions/audit.js";
import { INSIGHT_MAX_SOURCES, REFLECT_MAX_CONCEPTS, registerReflectFunctions } from "../src/functions/reflect.js";
import { scopesNearSaveLimit } from "../src/state/scope-size.js";
import { KV } from "../src/state/schema.js";
import type { Insight } from "../src/types.js";
import { createGraphIndexState } from "./helpers/graph-index-state.js";
import { mockSdk } from "./helpers/mocks.js";

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const names = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `${prefix}${i}`);
const insight = (id: string, over: Partial<Insight> = {}): Insight => ({
  id, title: id, content: `About ${id}`, confidence: 0.8, reinforcements: 1,
  sourceConceptCluster: ["a"], sourceMemoryIds: ["m"], sourceLessonIds: [], sourceCrystalIds: [], tags: ["a"],
  createdAt: new Date().toISOString(), updatedAt: "2026-10-01T00:00:00.000Z", decayRate: 0.05, ...over,
});

function setup() {
  const { kv, calls } = createGraphIndexState();
  const sdk = mockSdk({ looseTrigger: true });
  registerReflectFunctions(sdk as never, kv, { name: "noop" } as never);
  return { kv, calls, sweep: () => sdk.trigger("mem::insight-decay-sweep", {}), search: (query: string) => sdk.trigger("mem::insight-search", { query }) };
}

describe("insights written before their size was capped", () => {
  it("shrink in the daily sweep and keep their text, newest sources and confidence", async () => {
    const { kv, sweep } = setup();
    await kv.set(KV.insights, "old", insight("old", {
      sourceConceptCluster: names("c", 19_947), tags: names("c", 19_947), sourceMemoryIds: names("m", 6_055),
    }));
    await kv.set(KV.insights, "gone", insight("gone", { deleted: true, sourceMemoryIds: names("m", 500) }));
    await kv.set(KV.insights, "small", insight("small"));
    expect(await sweep()).toMatchObject({ success: true, trimmed: 2, decayed: 0, softDeleted: 0, total: 3 });

    const old = (await kv.get<Insight>(KV.insights, "old"))!;
    expect(old).toMatchObject({ content: "About old", confidence: 0.8, updatedAt: "2026-10-01T00:00:00.000Z" });
    expect(old.sourceConceptCluster).toEqual(names("c", REFLECT_MAX_CONCEPTS));
    expect(old.tags).toHaveLength(REFLECT_MAX_CONCEPTS);
    expect(old.sourceMemoryIds).toEqual(names("m", 6_055).slice(-INSIGHT_MAX_SOURCES));
    expect((await kv.get<Insight>(KV.insights, "gone"))!.deleted).toBe(true);
    expect(await sweep()).toMatchObject({ trimmed: 0 });
  });

  it("are trimmed without decay when none is due yet", async () => {
    const { kv, sweep } = setup();
    await kv.set(KV.insights, "weak", insight("weak", { confidence: 0.01, reinforcements: 0, sourceMemoryIds: names("m", 500) }));
    expect(await sweep()).toMatchObject({ trimmed: 1, decayed: 0, softDeleted: 0 });
    const weak = (await kv.get<Insight>(KV.insights, "weak"))!;
    expect(weak).toMatchObject({ confidence: 0.01 });
    expect(weak.deleted).toBeUndefined();
  });

  it("are never loaded as one collection", async () => {
    const { kv, calls, sweep, search } = setup();
    await kv.set(KV.insights, "one", insight("one"));
    await sweep();
    expect(await search("about one")).toMatchObject({ insights: [{ id: "one" }] });
    expect(calls.filter(({ id, scope }) => id === "state::list" && scope === KV.insights)).toEqual([]);
  });
});

describe("scopes near the size the state worker can save", () => {
  it("are measured on disk, largest first", async () => {
    const dir = mkdtempSync(join(tmpdir(), "am-scope-size-"));
    dirs.push(dir);
    vi.stubEnv("AGENTMEMORY_DATA_DIR", dir);
    const sparse = (scope: string, bytes: number) => {
      const file = stateScopeFilePath(dir, scope);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "");
      truncateSync(file, bytes);
    };
    sparse(KV.insights, 600 * 1024 * 1024);
    sparse(KV.graphEdges, 1020 * 1024 * 1024);
    sparse(KV.memories, 100 * 1024 * 1024);
    const { kv } = createGraphIndexState();
    expect((await scopesNearSaveLimit(kv)).map(({ scope }) => scope)).toEqual([KV.graphEdges, KV.insights]);
  });
});
