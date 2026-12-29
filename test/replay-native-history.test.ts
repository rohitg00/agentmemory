import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { backfillPromptProof, deriveEventId } from "../src/capture/event-id.js";
import { captureKey } from "../src/functions/capture.js";
import { truncateText } from "../src/hooks/_capture-filter.js";
import { registerObserveFunction } from "../src/functions/observe.js";
import { registerReplayFunctions } from "../src/functions/replay.js";
import { summaryFingerprint, summaryObservations } from "../src/functions/summary-state.js";
import { KV } from "../src/state/schema.js";
import type { CompressedObservation, Session, SessionSummary } from "../src/types.js";
import { mockKV, mockSdk } from "./helpers/mocks.js";

vi.mock("../src/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const sessionId = "native-history";
const cwd = "/work/app";
const first = "Check the invoice totals";
const second = "Explain the rounding difference";
const added = "Show the corrected calculation";
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "am-native-history-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(home, "custom"));
  vi.stubEnv("AGENTMEMORY_AUTO_COMPRESS", "false");
  vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", undefined);
  vi.stubEnv("AGENT_ID", undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

type Turn = string | { text: string; promptId?: string; isMeta?: boolean; isSidechain?: boolean; isCompactSummary?: boolean };

async function native(prompts: string[]) {
  const kv = mockKV();
  const sdk = mockSdk({ looseTrigger: true });
  registerObserveFunction(sdk as never, kv as never);
  registerReplayFunctions(sdk as never, kv as never);
  const title = "Billing investigation";
  await kv.set<Session>(KV.sessions, sessionId, {
    id: sessionId, project: "app", cwd, startedAt: "2026-07-23T09:59:00.000Z",
    status: "active", observationCount: 0, title, firstPrompt: title, agentId: "hook",
  });
  for (const [i, prompt] of prompts.entries()) {
    expect(await sdk.trigger("mem::observe", {
      sessionId, project: "app", cwd, agentId: "hook", hookType: "prompt_submit",
      timestamp: `2026-07-23T10:0${i}:01.000Z`, data: { prompt },
    })).toHaveProperty("observationId");
  }

  const dir = join(home, "custom", "projects", "work-app");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, sessionId + ".jsonl");
  function replay(turns: Turn[], directory = cwd) {
    writeFileSync(path, turns.map((turn, i) => {
      const { text, ...flags } = typeof turn === "string" ? { text: turn } : turn;
      return JSON.stringify({
        sessionId, cwd: directory, type: "user", uuid: "turn-" + i, ...flags,
        timestamp: `2026-07-23T10:0${i}:00.000Z`, message: { role: "user", content: text },
      });
    }).join("\n"));
    return sdk.trigger("mem::replay::import-jsonl", { path, agentId: "hook" });
  }
  const session = () => kv.get<Session>(KV.sessions, sessionId);
  const rows = () => kv.list<CompressedObservation>(KV.observations(sessionId));
  async function rejects(turns: Turn[], directory = cwd) {
    const before = structuredClone(kv.store);
    expect(await replay(turns, directory)).toMatchObject({ success: false, imported: 0, observations: 0, conflicts: 1 });
    expect(kv.store).toEqual(before);
  }
  return { kv, sdk, session, rows, replay, rejects };
}

it.each(["legacy", "no prompt ID"])("checks the complete text behind a long SessionEnd backfill with %s evidence", async mode => {
  const { sdk, rows, rejects, replay } = await native([first]);
  const promptId = mode === "legacy" ? "claude-turn" : undefined;
  const prefix = "x".repeat(8000);
  const text = prefix + " Keep the tax.";
  const eventId = deriveEventId("prompt_submit", sessionId, promptId ? { prompt_id: promptId, prompt: text } : {},
    { source: "transcript", index: 1, prompt: prefix });
  await sdk.trigger("mem::observe", {
    sessionId, project: "app", cwd, hookType: "prompt_submit", timestamp: "2026-07-23T10:01:00.000Z",
    eventId, captureKey: captureKey("app", sessionId, eventId),
    data: { prompt: prefix, backfill: true, prompt_truncated: true,
      ...(promptId ? { prompt_id: promptId } : { prompt_proof: backfillPromptProof(text) }) },
  });
  const stored = (await rows()).find(row => row.captureKey);
  expect(stored?.source).toMatchObject({ truncated: false, userPrompt: prefix });
  expect(JSON.stringify(stored)).not.toContain("Keep the tax.");
  await rejects([first, { promptId, text: prefix + " Drop the tax." }]);
  await rejects([first, { promptId, text, isMeta: true }]);
  await rejects([{ promptId, text }]);
  if (!promptId) await rejects([first, prefix]);
  expect(await replay([first, { promptId, text }, added])).toMatchObject({ success: true, imported: 1 });
});

it("recognizes a legacy cut before a surrogate pair and checks the retained prefix", async () => {
  const { sdk, kv, rows, replay, rejects } = await native([]);
  const promptId = "claude-long";
  const text = "a".repeat(7999) + "\u{1f680} launch";
  const eventId = deriveEventId("prompt_submit", sessionId, { prompt_id: promptId, prompt: text }, undefined);
  const prompt = truncateText(text, 8000);
  expect(prompt).toHaveLength(7999);
  await sdk.trigger("mem::observe", {
    sessionId, project: "app", cwd, hookType: "prompt_submit", timestamp: "2026-07-23T10:01:00.000Z",
    eventId, captureKey: captureKey("app", sessionId, eventId),
    data: { prompt, backfill: true, prompt_id: promptId, prompt_truncated: true },
  });
  const [stored] = await rows();
  await kv.set(KV.observations(sessionId), stored.id, { ...stored, source: { ...stored.source, userPrompt: "changed" } });
  await rejects([{ promptId, text }]);
  await kv.set(KV.observations(sessionId), stored.id, stored);
  expect(await replay([{ promptId, text }])).toMatchObject({ success: true });
});

it("never treats an exact 8000-character live prompt as evidence of a longer prompt", async () => {
  const text = "x".repeat(8000);
  const { replay, rejects } = await native([text]);
  await rejects([{ text: text + " different history", promptId: "unrelated" }]);
  expect(await replay([text, added])).toMatchObject({ success: true });
});

it("requires every retained native prompt before binding a profile, including text beyond previews", async () => {
  const prefix = "Check the amounts in this invoice. ".repeat(20);
  const { rejects } = await native([first, prefix + "Keep the tax."]);
  await rejects(["Unrelated session"]);
  await rejects([first]);
  await rejects([first, prefix + "Drop the tax."]);
});

it.each(["isMeta", "isSidechain", "isCompactSummary"])("does not count a %s entry as a matching user prompt", async flag => {
  const { rejects } = await native([first, second]);
  await rejects([first, { text: second, [flag]: true }]);
});

it.each([0, 1])("rejects a different directory with the same basename and %i native prompts", async count => {
  const { rejects } = await native([first].slice(0, count));
  await rejects([first, added], "/unrelated/app");
});

it("accepts whitespace differences and new turns without replacing the native title or owner", async () => {
  const { replay, rows, session } = await native([first, second]);
  const transcript = ["Check  the\ninvoice totals", second, added];
  expect(await replay(transcript)).toMatchObject({ success: true, imported: 1 });
  expect(await session()).toMatchObject({
    status: "active", title: "Billing investigation", agentId: "hook", replayProfileId: expect.any(String),
  });
  expect(await rows()).toContainEqual(expect.objectContaining({ narrative: added, agentId: "hook" }));
  expect(await replay(transcript)).toMatchObject({ success: true, observations: 0 });
});

it("queues a fresh summary only for added observations and preserves the native end time", async () => {
  const { kv, session, rows, replay } = await native([first]);
  const endedAt = "2026-07-23T10:00:30.000Z";
  const completed = await kv.set<Session>(KV.sessions, sessionId, { ...(await session())!, status: "completed", endedAt });
  const covered = summaryObservations(await rows());
  await kv.set<SessionSummary>(KV.summaries, sessionId, {
    sessionId, project: completed.project, createdAt: endedAt, title: "Invoice totals", narrative: first,
    keyDecisions: [], filesModified: [], concepts: [], observationCount: covered.length,
    coveredFingerprint: summaryFingerprint(completed, covered),
  });
  expect(await kv.get(KV.summaryRepairs, sessionId)).toBeNull();
  expect(await replay([first, added])).toMatchObject({ success: true, imported: 1 });
  expect(await session()).toMatchObject({ status: "completed", endedAt });
  const repair = await kv.get(KV.summaryRepairs, sessionId);
  expect(repair).toMatchObject({ sessionId, token: expect.any(String), attempts: 0 });
  expect(await replay([first, added])).toMatchObject({ success: true, observations: 0 });
  expect(await kv.get(KV.summaryRepairs, sessionId)).toEqual(repair);
  expect(await session()).toMatchObject({ status: "completed", endedAt });
});
