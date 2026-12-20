import assert from "node:assert/strict";
import type { IIIClient } from "iii-sdk";
import { registerConsolidationPipelineFunction } from "../../src/functions/consolidation-pipeline.js";
import { registerContextFunction } from "../../src/functions/context.js";
import { registerSkillExtractFunctions } from "../../src/functions/skill-extract.js";
import { registerSmartSearchFunction } from "../../src/functions/smart-search.js";
import { HybridSearch } from "../../src/state/hybrid-search.js";
import type { StateKV } from "../../src/state/kv.js";
import { KV } from "../../src/state/schema.js";
import { SearchIndex } from "../../src/state/search-index.js";
import type { CompactSearchResult, CompressedObservation, MemoryProvider, ProceduralMemory } from "../../src/types.js";

function fixture() {
  const rows = new Map<string, Map<string, unknown>>();
  const kv = {
    async get(scope: string, key: string) { return rows.get(scope)?.get(key) ?? null; },
    async list(scope: string) { return Array.from(rows.get(scope)?.values() ?? []); },
    async set(scope: string, key: string, value: unknown) {
      if (!rows.has(scope)) rows.set(scope, new Map());
      rows.get(scope)!.set(key, value);
      return value;
    },
  } as StateKV;
  const handlers = new Map<string, (data: unknown) => Promise<unknown>>();
  const sdk = {
    registerFunction(id: string, fn: (data: unknown) => Promise<unknown>) { handlers.set(id, fn); },
  } as unknown as IIIClient;
  async function call<T>(id: string, data: unknown) {
    const handler = handlers.get(id);
    assert(handler, `Missing ${id}`);
    return await handler(data) as T;
  }
  return { kv, sdk, call };
}

export async function runHandlerSmoke(): Promise<void> {
  const { kv, sdk, call } = fixture();
  const index = new SearchIndex();
  const hybrid = new HybridSearch(index, null, null, kv, 1, 0, 0, false);
  registerSmartSearchFunction(sdk, kv, hybrid.search.bind(hybrid));
  registerContextFunction(sdk, kv, 1000);
  const timestamp = "2026-01-01T00:00:00Z";
  for (const [id, project, agentId, title] of [
    ["foreign", "beta", "writer", "Deploy rollback foreign"],
    ["private", "alpha", "reader", "Deploy rollback private"],
    ["canary", "alpha", "writer", "Deploy canary release"],
    ["revert", "alpha", "writer", "Deploy rollback checklist"],
  ]) {
    const sessionId = "session_" + id;
    const observation: CompressedObservation = {
      id, sessionId, agentId, title, timestamp, type: "decision",
      narrative: title, importance: 8, facts: [], concepts: [], files: [],
    };
    await kv.set(KV.sessions, sessionId, { id: sessionId, project, agentId, startedAt: timestamp });
    await kv.set(KV.observations(sessionId), id, observation);
    index.add(observation);
  }
  const scope = { project: "alpha", agentId: "writer" };
  const { results } = await call<{ results: CompactSearchResult[] }>("mem::smart-search", {
    ...scope, query: "deploy rollback", targetLayer: "observation",
  });
  assert.deepEqual(results.map(r => r.obsId), ["revert", "canary"], "smart-search ranking and scope");
  const { context } = await call<{ context: string }>("mem::context", { ...scope, sessionId: "new" });
  assert.match(context, /Deploy rollback checklist/);
  assert.match(context, /Deploy canary release/);
  assert.doesNotMatch(context, /foreign|private/);

  const provider: MemoryProvider = {
    name: "fixture",
    async compress() { throw new Error("Unexpected compression"); },
    async summarize(_system, prompt) {
      assert.match(prompt, /Deploy canary release/);
      assert.match(prompt, /Deploy rollback checklist/);
      return `<procedures>
        <procedure name="release" trigger="deploy canary"><step>Monitor</step></procedure>
        <procedure name="revert" trigger="deploy rollback"><step>Restore</step></procedure>
      </procedures>`;
    },
  };
  registerConsolidationPipelineFunction(sdk, kv, provider);
  registerSkillExtractFunctions(sdk, kv, provider);
  for (const content of ["Deploy canary release", "Deploy rollback checklist"]) {
    await kv.set(KV.memories, content, {
      id: content, content, type: "pattern", isLatest: true, sessionIds: ["session_canary", "session_revert"],
    });
  }
  await call("mem::consolidate-pipeline", { tier: "procedural", force: true });
  const { matches } = await call<{ matches: { skill: ProceduralMemory }[] }>("mem::skill-match", { query: "deploy rollback" });
  assert.deepEqual(matches.map(m => m.skill.name), ["revert", "release"], "skill ranking after consolidation");
}
