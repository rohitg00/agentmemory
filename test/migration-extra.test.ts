import assert from "node:assert/strict";
import { test } from "vitest";
import { extraRecord } from "../native/servers/migration-extra.mjs";

const time = "2026-11-14T18:00:00.000Z";
const rows: Record<string, Record<string, object>> = {
  sessions: {
    ses_a: { id: "ses_a", project: "web", agentId: "agent" },
    ses_b: { id: "ses_b", project: "web", agentId: "agent" },
    ses_other: { id: "ses_other", project: "mobile", agentId: "agent" },
    external: { id: "external", project: "mobile" },
    ses_unowned: { id: "ses_unowned", project: "web" },
  },
  memories: {
    mem_a: { id: "mem_a", isLatest: true, project: "web" },
    mem_old: { id: "mem_old", isLatest: false },
    mem_gone: { id: "mem_gone", isLatest: true, forgetAfter: "2000-01-01T00:00:00Z" },
  },
  observations: {
    obs_a: { id: "obs_a", captureProject: "web", agentId: "agent", sessionId: "ses_a" },
    obs_stale: { id: "obs_stale", captureProject: "web", agentId: "agent", sessionId: "ses_other" },
    obs_foreign: { id: "obs_foreign", captureProject: "web", agentId: "agent", sessionId: "ses_unowned" },
  },
};
const lookup = async (kind: string, key: string) => rows[kind]?.[key] ?? null;
const migrate = (kind: string, row: Record<string, unknown>) => extraRecord(kind, row.sha ?? row.id, row, lookup);

const commit = {
  sha: "abcdef1234", shortSha: "abcdef1", linkedAt: time,
  sessionIds: ["ses_a", "ses_b"], files: ["src/main.rs"], branch: "main",
};
const facet = { id: "fct_1", targetType: "memory", targetId: "mem_a", dimension: "team", value: "web", createdAt: time };
const lesson = {
  id: "lsn_v1_7aa1ac98a1446c9a", project: "web", source: "manual", content: "Check the canary.",
  sourceIds: ["mem_a", "review-note"], context: "Deployment", tags: ["deploy"], confidence: 0.6, reinforcements: 1,
  createdAt: time, updatedAt: time, lastReinforcedAt: time, decayRate: 0.05,
};

test("links retain the complete session set and omit messages, credentials and unrelated fields", async () => {
  const row = { ...commit, message: "private", raw: "private", repo: "https://user:pass@example.invalid", shortSha: "wrong" };
  assert.deepEqual(await migrate("commits", row), commit);
  assert.equal(row.shortSha, "wrong");
  for (const sessionIds of [[], ["ses_a", "absent"], ["ses_a", "ses_a"], ["ses_a", "ses_other"], ["ses_a", "ses_unowned"]]) {
    assert.equal(await migrate("commits", { ...commit, sessionIds }), null);
  }
  assert.equal(await migrate("commits", { ...commit, sha: "invalid" }), null);
  assert.equal(await extraRecord("commits", "abcdef1", commit, lookup), null);
});

test("facets retain historical targets and require the exact capture owner", async () => {
  const obs = { ...facet, targetType: "observation", targetId: "obs_a" };
  assert.deepEqual(await migrate("facets", { ...facet, prompt: "private" }), facet);
  assert.deepEqual(await migrate("facets", obs), obs);
  const historical = { ...facet, targetId: "mem_old" };
  assert.deepEqual(await migrate("facets", historical), historical);
  for (const targetId of ["absent", "obs_a", "mem_gone", "mem_missing"]) {
    assert.equal(await migrate("facets", { ...facet, targetId }), null);
  }
  for (const targetId of ["obs_stale", "obs_foreign"]) {
    assert.equal(await migrate("facets", { ...obs, targetId }), null);
  }
  assert.equal(await migrate("facets", { ...facet, targetType: "action", targetId: "act_1" }), null);
  assert.equal(await migrate("facets", { ...facet, value: "<private>hidden</private>" }), null);
});

test("manual lessons keep project-bound identity and normalized source IDs", async () => {
  const row = { ...lesson, sourceIds: ["mem_a", " mem_a ", "review-note"], raw: "private" };
  assert.deepEqual(await migrate("lessons", row), lesson);
  const { project: _project, ...unscoped } = { ...lesson, id: "lsn_v1_cd51cbc707626195", sourceIds: [] };
  assert.deepEqual(await migrate("lessons", unscoped), unscoped);
  for (const patch of [
    { source: "crystal" }, { project: "mobile" }, { id: "lsn_legacy" }, { agentId: "other" },
    { confidence: "0.7" }, { context: "<private>hidden</private>" }, { deleted: "false" },
    { sourceIds: ["obs_missing"] }, { sourceIds: ["ses_other"] }, { sourceIds: ["mem_gone"] }, { sourceIds: ["mem_old"] },
    { sourceIds: ["sess_missing"] }, { sourceIds: ["external"] },
    { sourceIds: ["white space"] }, { tags: ["é".repeat(129)] },
  ]) {
    assert.equal(await migrate("lessons", { ...lesson, ...patch }), null);
  }
});

test("deleted lesson retries retain identity and evidence even after the source disappears", async () => {
  const row = { ...lesson, deleted: true, sourceIds: ["obs_missing"], context: "<private>hidden</private>" };
  const { id, project, source, content, sourceIds } = row;
  assert.deepEqual(await migrate("lessons", row), { id, project, source, content, sourceIds, deleted: true });
});

test("unsupported records are skipped but destination failures abort the caller", async () => {
  assert.equal(await migrate("signals", facet), null);
  await assert.rejects(extraRecord("facets", facet.id, facet, async () => { throw new Error("store offline"); }), /store offline/);
});
