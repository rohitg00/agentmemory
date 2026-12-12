import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { III_PINNED_VERSION } from "../src/version.js";
import { WorkspaceAdapter, WorkspaceCorpus, workspaceMode, workspaceModes, workspaceReceipt } from "../eval/runner/adapters/workspace.js";
import { atmFixture } from "../eval/runner/qa/atmbench/data.js";
import { retrieveAtmBench } from "../eval/runner/qa/atmbench/retrieval.js";
import { retrieve, selectMode } from "../eval/runner/enterpriseragbench.js";
import { dolphinCoverage, parseDolphinArgs } from "../eval/runner/dolphinbench.js";

const example = { id: "private/source", content: "red apple" };

function fake(mode: typeof workspaceModes[number] = "workspace") {
  const saved: any[] = [];
  const found: any[] = [];
  const request = vi.fn(async (body: any) => {
    if (body.op === "save") {
      saved.push(body);
      return { status: 201, body: { id: "evt_" + saved.length } };
    }
    return { status: 200, body: { indexedSessions: new Set(saved.map(s => s.session)).size, results: found } };
  });
  const hit = (n = 1) => ({ session: saved[n - 1].session, sourceId: "evt_" + n, content: "apple", score: 1 });
  return { corpus: new WorkspaceCorpus(mode, request), saved, found, hit, request };
}

describe("workspace benchmark retrieval", () => {
  it.skipIf(process.platform === "win32")("passes the pinned engine to every smoke runner before the first live fingerprint", () => {
    const home = mkdtempSync(join(tmpdir(), "workspace-engine-"));
    try {
      const cached = join(home, ".agentmemory/bin/eval-iii-" + III_PINNED_VERSION);
      mkdirSync(cached, { recursive: true });
      writeFileSync(join(cached, "iii"), "#!/bin/sh\necho " + III_PINNED_VERSION + "\n", { mode: 0o755 });
      writeFileSync(join(home, "npm"), '#!/bin/sh\necho "$2 $AGENTMEMORY_EVAL_III" >> "$HOME/commands"\n', { mode: 0o755 });
      const result = spawnSync(process.execPath, ["--import", "tsx", "eval/runner/workspace-smoke.ts", "--out", join(home, "out")],
        { env: { HOME: home, PATH: home + ":" + process.env.PATH }, encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
      const commands = readFileSync(join(home, "commands"), "utf8").trim().split("\n");
      expect(commands[0]).toBe("eval:qa:smoke " + join(cached, "iii"));
      expect(commands).toHaveLength(7);
      expect(commands.every(cmd => cmd.endsWith(" " + join(cached, "iii")))).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it.each(workspaceModes)("routes %s through its recorded ranking and grouping", async mode => {
    const { corpus, request, found, hit, saved } = fake(mode);
    await corpus.add([example]);
    expect(JSON.stringify(saved)).not.toContain(example.id);
    found.push(hit());
    expect(await corpus.query("apple", 5)).toEqual([{ sessionId: example.id, content: "apple", score: 1 }]);
    const body = request.mock.lastCall![0];
    const grouped = mode.endsWith("-session");
    expect(body.groupBy).toBe(grouped ? "session" : undefined);
    expect(body.limit).toBe(grouped ? 5 : 100);
    expect(body.ranking).toBe(mode.includes("hybrid") ? "hybrid" : "lexical");
    expect(workspaceReceipt(new WorkspaceAdapter(mode))).toMatchObject({ workspace: { ranking: body.ranking } });
    expect(parseDolphinArgs(["--smoke", "--adapter", mode])).toMatchObject({ mode });
    expect(selectMode(["--estimate", "--adapter", mode], {})).toMatchObject({ adapter: mode, key: undefined });
  });

  it("checks every hit even after filling k and collapses passages to original sources", async () => {
    const { corpus, found, hit } = fake();
    await corpus.add([example, { id: "b", content: "yellow pear" }]);
    found.push(hit(), hit(), hit(2));
    expect((await corpus.query("fruit", 2)).map(row => row.sessionId)).toEqual([example.id, "b"]);
    found.push({ ...hit(2), session: hit(1).session });
    await expect(corpus.query("fruit", 1)).rejects.toThrow("out-of-scope");
    found.pop();
    found.push({ ...hit(1), score: Infinity });
    await expect(corpus.query("fruit", 1)).rejects.toThrow("invalid");
  });

  it("rejects repeated IDs, incomplete indexes and duplicate grouped results", async () => {
    const { corpus, request, found, hit } = fake("workspace-session");
    await corpus.add([example]);
    await expect(corpus.add([example])).rejects.toThrow("Duplicate");
    request.mockResolvedValueOnce({ status: 200, body: { indexedSessions: 0, results: [] } });
    await expect(corpus.verify(1)).rejects.toThrow("Incomplete");
    found.push(hit(), hit());
    await expect(corpus.query("fruit", 5)).rejects.toThrow("Duplicate grouped");
  });

  it("preserves supplementary characters at both API limits and searches all windows", async () => {
    const { corpus, request, found, saved, hit } = fake();
    const text = "x".repeat(127999) + "\u{20000} end";
    await corpus.add([{ ...example, content: text }]);
    expect(saved).toHaveLength(2);
    expect(saved[1].messages[0].content).toBe("\u{20000} end");
    expect(saved[0].session).toBe(saved[1].session);
    found.push(hit(2));
    const ranked = await corpus.query("a".repeat(4095) + "\u{20000} fruit", 2);
    expect(request.mock.lastCall![0].query).toBe("\u{20000} fruit");
    expect(ranked[0].score).toBeCloseTo(2 / 61);
    await expect(corpus.query("q", 101)).rejects.toThrow("between 1 and 100");
  });

  it("tracks the last EnterpriseRAG document version and verifies the live count", async () => {
    const { corpus, saved, found, hit } = fake();
    const doc = { id: "dsid_" + "a".repeat(20), content: "old", title: "Title" };
    for (const content of ["old", "new"]) {
      expect(await retrieve(corpus, { action: "import", documents: [{ ...doc, content }] })).toBe(1);
    }
    expect(saved[1].supersedes).toBe("evt_1");
    expect(await retrieve(corpus, { action: "verify-index", documents: 1 })).toBe(1);
    found.push(hit(2));
    expect(await retrieve(corpus, { action: "search", question: "new" })).toEqual([doc.id]);
    found.push(hit());
    await expect(corpus.query("old", 1)).rejects.toThrow("out-of-scope");
  });

  it("counts each required DolphinBench fact once and keeps tasks separate", () => {
    expect(parseDolphinArgs(["--retrieval-only"])).toMatchObject({ retrievalOnly: true, smoke: false });
    expect(() => parseDolphinArgs(["--retrieval-only", "--smoke"])).toThrow("Choose either");
    const task = { questionId: "a", status: "ok" as const, durationMs: 10, score: null,
      coverage: { sourceGroups: [["1", "2"], ["3"]], returnedIds: ["1", "2"] } };
    const second = { ...task, questionId: "b", coverage: { sourceGroups: [["4"]], returnedIds: ["4"] } };
    expect(dolphinCoverage([task, second], 2)).toEqual({
      k: 2, total: 3, covered: 2, factCoverage: 2 / 3, all: 1, allFactsRate: 0.5,
    });
    expect(() => dolphinCoverage([task, task], 2)).toThrow("distinct");
    expect(() => dolphinCoverage([{ ...task, coverage: undefined }], 2)).toThrow("Missing");
    expect(() => dolphinCoverage([task], 1)).toThrow("ranking");
  });

  it("fails closed on unknown modes and releases ATM-Bench state on query errors", async () => {
    expect(() => workspaceMode("vector")).toThrow();
    expect(() => selectMode(["--adapter", "workspace-session"], {})).toThrow("approval");
    const { sessions, questions } = atmFixture();
    const teardown = vi.fn();
    await expect(retrieveAtmBench(sessions, questions, {
      name: "failed", init: async () => "state", query: async () => { throw new Error("worker lost"); }, teardown,
    })).rejects.toThrow("worker lost");
    expect(teardown).toHaveBeenCalledWith("state");
  });
});
