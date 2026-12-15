import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildEvidenceResponse } from "../src/functions/recall-evidence.js";
import type { SearchResult } from "../src/types.js";

function note(id: string, title: string, narrative: string): SearchResult {
  return {
    sessionId: "memory", layer: "memory", score: 1,
    observation: {
      id, title, narrative, sessionId: "memory", timestamp: "2026-01-01T00:00:00Z",
      type: "decision", facts: [], concepts: [], files: [], importance: 7,
    },
  };
}

describe("evidence packets", () => {
  beforeEach(() => { vi.stubEnv("AGENTMEMORY_EVIDENCE_TOKENIZER_DIR", ""); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("spends the whole JSON budget on the link and the decision, including full source IDs", async () => {
    const lead = "The Quartz rollout requires River Review.";
    const decision = "Dana approved the release.";
    const distractor = "Archive. ".repeat(4);
    const results = [
      note("mem_quartz", "Quartz rollout", distractor + lead),
      note("mem_log", "Planning log", "Quartz changed."),
      note("mem_review", "River Review", decision),
    ];
    const expected = { evidence: [["mem_quartz", distractor.length, lead], ["mem_review", 0, decision]] };
    const budget = Buffer.byteLength(JSON.stringify(expected));
    expect(await buildEvidenceResponse(results, "Who approved the Quartz rollout?", budget)).toEqual(expected);
    const shorter = await buildEvidenceResponse(results, "Who approved the Quartz rollout?", budget - 1);
    expect(Buffer.byteLength(JSON.stringify(shorter))).toBeLessThan(budget);
  });

  it("keeps UTF-16 offsets across omitted text and accounts for escapes and multi-byte characters", async () => {
    const first = 'Policy is "東京".';
    const last = "Approved by Dr. James.";
    const prefix = first + " " + "🧭".repeat(100) + ". ";
    const row = note("mem_doc", "Policy", prefix + last);
    const packet = await buildEvidenceResponse([row], "Who approved the policy?", 100);
    expect(packet.evidence).toEqual([["mem_doc", 0, first, prefix.length, last]]);
    expect(Buffer.byteLength(JSON.stringify(packet))).toBeLessThanOrEqual(100);
  });

  it("omits partial claims at the scan limit and keeps a complete sentence ending there", async () => {
    const lead = "Dana approved the rollout";
    const prefix = "x".repeat(4096 - lead.length - 3) + ". ";
    const partial = note("mem_cond", "Decision", prefix + lead + " only after review.");
    const complete = note("mem_ok", "Decision", prefix + lead + ". Another note.");
    expect((await buildEvidenceResponse([partial], "Dana rollout")).evidence).toEqual([]);
    expect((await buildEvidenceResponse([complete], "Dana rollout", 64)).evidence)
      .toEqual([["mem_ok", prefix.length, lead + "."]]);
  });

  it("combines adjacent spans verbatim and keeps session hints when citing an observation", async () => {
    const text = "A change was proposed.\n  Dana approved the change.";
    const row = note("obs_a", "Proposal", text);
    row.layer = "observation";
    row.sessionId = row.observation.sessionId = "ses_1";
    const packet = await buildEvidenceResponse([row], "Who approved?", 200, true);
    expect(packet).toEqual({ evidence: [[{ obsId: "obs_a", sessionId: "ses_1" }, 0, text]], graph_skipped: true });
    expect(await buildEvidenceResponse([row], "Who approved?", 48, true)).toEqual({ evidence: [], graph_skipped: true });
  });

  it("reports no evidence if nothing fits and never returns a dangling source", async () => {
    const huge = note("mem_long", "Decision", "long ".repeat(600));
    expect(await buildEvidenceResponse([], "decision")).toEqual({ evidence: [] });
    expect(await buildEvidenceResponse([huge], "decision", 128)).toEqual({ evidence: [] });
    await expect(buildEvidenceResponse([huge], "decision", 47)).rejects.toThrow("token_budget");
  });

  it("does not accept remote model names or silently replace a configured tokenizer", async () => {
    vi.stubEnv("AGENTMEMORY_EVIDENCE_TOKENIZER_DIR", "remote/model");
    await expect(buildEvidenceResponse([], "decision")).rejects.toThrow("absolute path");
  });

  it("counts the serialized packet with the caller's counter and rejects invalid counts", async () => {
    vi.stubEnv("AGENTMEMORY_EVIDENCE_TOKENIZER_DIR", "unavailable");
    const row = note("mem_1", "Release", "Policy approved.");
    const count = vi.fn((wire: string) => Math.ceil(Buffer.byteLength(wire) / 2));
    const result = await buildEvidenceResponse([row], "policy", 48, true, count);
    expect(result.evidence).toEqual([["mem_1", 0, "Policy approved."]]);
    expect(count).toHaveBeenLastCalledWith(JSON.stringify(result));
    for (const invalid of [0, -1, 1.5, NaN]) {
      await expect(buildEvidenceResponse([row], "policy", 48, false, () => invalid)).rejects.toThrow("token count");
    }
  });
});
