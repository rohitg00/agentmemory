import { spawnSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { encodeEvidence, scorePairs } from "../eval/runner/adapters/evidence-model.js";
import { packRecall } from "../eval/runner/recall-pack.js";

vi.mock("../eval/runner/token-budget.js", () => ({ loadTokenCounter: async () => (text: string) => text.length }));
vi.mock("../eval/runner/adapters/evidence-model.js", () => ({
  encodeEvidence: vi.fn(async (texts: string[]) => texts.map(() => Float32Array.of(1))),
  scorePairs: vi.fn(async (_query: string, texts: string[]) => texts.map(() => 0)),
}));

const query = "Who signed the Quartz rollout?";
const first = { obsId: "one", title: "Quartz rollout", narrative: "See River Review." };
const second = { obsId: "two", title: "River Review", narrative: "River Review\nDana signed." };
const recall = { format: "narrative", truncated: false, results: [first, second] };
const expected = "See River Review.\n\nDana signed.";
const request = { query, budget: expected.length, recall };

describe("packing a scoped narrative recall response", () => {
  it("charges for separators and maps each excerpt back to the caller's narrative", async () => {
    const packed = await packRecall(request);
    expect(packed.text).toBe(expected);
    expect(packed.tokens).toBe(request.budget);
    expect(packed.spans.map(({ obsId, start, end }) =>
      recall.results.find(row => row.obsId === obsId)!.narrative.slice(start, end),
    )).toEqual(["See River Review.", "Dana signed."]);
    const smaller = await packRecall({ ...request, budget: request.budget - 1 });
    expect(smaller.spans).toHaveLength(1);
    expect(smaller.tokens).toBeLessThan(request.budget);
  });

  it("packs linked passages with only a tokenizer in lexical mode and keeps the default neural", async () => {
    vi.clearAllMocks();
    const packed = await packRecall(request, "lexical");
    expect(packed.text).toBe(expected);
    expect(packed.tokens).toBe(request.budget);
    expect(packed.spans).toEqual([
      { obsId: first.obsId, start: 0, end: first.narrative.length },
      { obsId: second.obsId, start: second.title.length + 1, end: second.narrative.length },
    ]);
    expect(encodeEvidence).not.toHaveBeenCalled();
    expect(scorePairs).not.toHaveBeenCalled();
    await packRecall(request);
    expect(encodeEvidence).toHaveBeenCalled();
    expect(scorePairs).toHaveBeenCalled();
  });

  it("keeps UTF-16 offsets and never includes unrelated fields", async () => {
    const row = { ...first, title: "𐐀 Atlas", narrative: "  Dana chose 𐐀.", agentId: "private" };
    const packed = await packRecall({ ...request, recall: { ...recall, results: [row], text: "private" } });
    expect(packed.spans).toEqual([{ obsId: row.obsId, start: 2, end: row.narrative.length }]);
    expect(JSON.stringify(packed)).not.toContain("private");
  });

  it("does not invent evidence for an empty search or a budget too small for one sentence", async () => {
    for (const input of [{ ...request, budget: 1 }, { ...request, recall: { ...recall, results: [] } }]) {
      expect(await packRecall(input)).toEqual({ budget: input.budget, tokens: 0, text: "", spans: [] });
    }
  });

  it("rejects partial and ambiguous sources", async () => {
    for (const change of [
      { format: "compact" }, { truncated: true }, { results: [{ ...first, content_truncated: true }] },
      { results: [first, first] }, { results: [{ ...first, obsId: " " }] },
    ]) {
      await expect(packRecall({ ...request, recall: { ...recall, ...change } })).rejects.toThrow();
    }
  });

  it.each(["", "--lexical"])("streams JSON lines without echoing malformed input (%s)", (flag) => {
    const result = spawnSync(process.execPath, ["--import", "tsx", "eval/runner/recall-pack-cli.ts", ...(flag ? [flag] : [])], {
      input: JSON.stringify({ ...request, recall: { ...recall, results: [] } }) + "\nprivate-record",
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toEqual({ budget: request.budget, tokens: 0, text: "", spans: [] });
    expect(result.stderr).toContain("line 2");
    expect(result.stderr).not.toContain("private-record");
  });
});
