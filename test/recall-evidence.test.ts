import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildEvidenceResponse } from "../src/functions/recall-evidence.js";
import type { SearchResult } from "../src/types.js";

const transformers = await vi.importActual<typeof import("@huggingface/transformers")>("@huggingface/transformers").catch(() => null);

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

  it("ranks equivalent keywords but quotes the original source text and offsets", async () => {
    const quote = "Ｚｅｐｈｙｒ Ｇａｔｅｗａｙ approved.";
    const prefix = "ﬃ".repeat(80) + " notes. ";
    const rows = [
      note("mem_log", "Log", "Old meeting notes."),
      note("mem_other", "File", "Other meeting notes."),
      note("mem_decision", "Changes", prefix + quote),
    ];
    const result = await buildEvidenceResponse(rows, "Zephyr Gateway", 100);
    expect(result.evidence[0]).toEqual(["mem_decision", prefix.length, quote]);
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

  it.each(["Assigned to Plan A.", "Use Option B.", "See section C."])("keeps a complete label in %s before a long sentence", async quote => {
    for (const size of [100, 4300]) {
      const row = note("mem_ok", "Assignment", quote + " Next sentence " + "x".repeat(size) + ".");
      expect((await buildEvidenceResponse([row], "Which plan or option?", 64)).evidence)
        .toEqual([["mem_ok", 0, quote]]);
    }
  });

  it.each([
    "Deployment is blocked until the security team finishes reviewing the external dependencies.",
    "Wait for the last stage of the rollout to finish before switching the production traffic.",
  ])("preserves a label before an independent instruction or statement: %s", async next => {
    const quote = "Use Option B.";
    const row = note("mem_123456789012", "Options", quote + " " + next);
    expect((await buildEvidenceResponse([row], "option", 75)).evidence).toEqual([[row.observation.id, 0, quote]]);
  });

  it.each(["for", "in"])("keeps a phase reference after %s before an independent sentence", async preposition => {
    const quote = `The rollout is on track ${preposition} Phase B.`;
    const next = "Deployment is blocked until the security team finishes reviewing the external dependencies.";
    const row = note("mem_ok", "Rollout", quote + " " + next);
    expect((await buildEvidenceResponse([row], "rollout", 75)).evidence).toEqual([["mem_ok", 0, quote]]);
  });

  it("keeps a completed grade before an independent sentence outside the scan", async () => {
    const quote = "The result received grade A.";
    const row = note("mem_ok", "Grade", quote + " Students must " + "x".repeat(5000) + ".");
    expect((await buildEvidenceResponse([row], "grade", 75)).evidence).toEqual([["mem_ok", 0, quote]]);
  });

  it.each([
    ["Use Option B.", "Friday’s deployment depends on the security review."],
    ["Use Option B.", "Alice's team must wait for the rollback drill."],
    ["We rolled back to Version B.", "Deployment will stay paused until the team reviews the logs."],
    ["Approved by J.", "The team will deploy tomorrow."],
    ["The office is on Main St.", "Bring the printed confirmation to reception."],
    ["The office is on Main St.", "Parking is available behind the building."],
    ["Meet at 24 North St.", "Refreshments are available in the lobby."],
    ["Contact Alex J.", "The deployment checklist includes a rollback plan."],
    ["I emailed Alex J.", "He will confirm the change window tomorrow morning."],
    ["The production release was approved by Mei J.", "He will confirm the schedule after the rollback drill."],
    ["The contact worked with Alex J.", "He will confirm the schedule after the rollback drill."],
    ["The lead of the team emailed Alex J.", "He will confirm the schedule after the rollback drill."],
    ["The team with you emailed Alex J.", "He will confirm the schedule after the rollback drill."],
    ["The lead near the office emailed Alex J.", "He will confirm the schedule after the rollback drill."],
    ["The team under the manager emailed Alex J.", "He will confirm the schedule after the rollback drill."],
    ["The manager and the lead emailed Alex J.", "He will confirm the schedule on Monday."],
    ["The lead or the coordinator contacted Alex J.", "Visitors plan to check in tomorrow."],
    ["After review, approved by Mei J.", "He will confirm the schedule after the rollback drill."],
    ["The engineering team contacted Alex J.", "Visitors plan to check in before the meeting."],
    ["By noon, the email was sent by Dana K.", "Visitors need to check in at the desk."],
    ["We contacted Alex J.", "They will check the schedule tomorrow."],
    ["Contact Alex J.", "Visitors need to check in at reception before the morning briefing."],
    ["The note was written by Mei J.", "He will send it tomorrow."],
    ["The report has been reviewed by Dana K.", "Visitors must check in at the front desk."],
    ["I called Alex J.", "Visitors plan to check in at reception before the morning briefing."],
    ["Contact Alex J.", "He will confirm the change window tomorrow."],
    ["I work with Alex J.", "The team still needs the signed plan."],
    ["We work with Alex J.", "Deployment will start on Monday."],
  ])("keeps %s when only the next sentence is over budget or outside the scan", async (quote, next) => {
    for (const end of [quote.length, 4090, 4096]) {
      const prefix = end === quote.length ? "" : "x".repeat(end - quote.length - 2) + ". ";
      const row = note("mem_ok", "Decision", prefix + quote + " " + next);
      const expected = { evidence: [["mem_ok", prefix.length, quote]] };
      const budget = Math.max(48, Buffer.byteLength(JSON.stringify(expected)));
      expect(await buildEvidenceResponse([row], quote, budget)).toEqual(expected);
    }
  });

  it("distinguishes a surname before a condition from a pronoun starting a new sentence", async () => {
    const id = "mem_123456789012";
    const quote = "The release was approved by Mei J.";
    for (const condition of [
      "He only after the rollback drill.",
      "He provided that the rollback drill passes.",
      "He provided the team completes the drill.",
      "He conditioned on written approval from the security team.",
      "He without any additional review.",
      "He on the condition that ops will run the rollback drill.",
      "He, pending review, only after the rollback drill.",
    ]) {
      const row = note(id, "Release", quote + " " + condition);
      const full = { evidence: [[id, 0, row.observation.narrative]] };
      const exact = Buffer.byteLength(JSON.stringify(full));
      for (let budget = 48; budget < exact; budget++) {
        expect((await buildEvidenceResponse([row], "release", budget)).evidence).toEqual([]);
      }
      expect(await buildEvidenceResponse([row], "release", exact)).toEqual(full);
    }
    for (const followUp of [
      "He notified the team.",
      "He then notified the team.",
      "We in engineering will wait for the rollback drill.",
      "We, however, need to check the logs first.",
    ]) {
      const row = note(id, "Release", quote + " " + followUp);
      expect((await buildEvidenceResponse([row], "release", 75)).evidence).toEqual([[id, 0, quote]]);
    }
  });

  it.each(["Dr.", "Prof.", "J.", "J. K.", "Dana K."])("drops an incomplete claim after %s, preserving earlier evidence", async abbreviation => {
    const prefix = "Confirmed. X" + "x".repeat(3987) + ". ";
    const partial = note("mem_ok", "Approval", prefix + "Approved by " + abbreviation + " James ".repeat(100) + "Lee.");
    expect((await buildEvidenceResponse([partial], "Who approved?", 64)).evidence)
      .toEqual([["mem_ok", 0, "Confirmed."]]);
  });

  it.each([
    "Approved by J. K. Martin only after the rollback drill.",
    "Approved by J. He provided that the review passes.",
    "The office is on St. Charles Avenue near the park.",
    "The office moved to St. Louis before the launch.",
    "The office moved to East St. Louis last year.",
    "The note written by Mei J. Smith is attached to the release checklist.",
    "The proposal reviewed by Alex J. He was filed on Friday.",
    "The letter sent by Alex J. Smith will be available tomorrow.",
    "We emailed Alex J. Smith’s plan to the operations team.",
    "The manager who contacted Alex J. Smith will confirm the plan later.",
    "The email A. Smith sent is attached to the ticket.",
    "We reviewed the message A. Smith had sent last week.",
    "I doubt Mei J. He will approve the release after the review tomorrow.",
    "The team suspected Mei J. He had approved the change.",
    "We reviewed the report A. Smith had submitted for the quarterly audit.",
    "We reviewed A. Smith's plan for Tuesday's production rollout.",
    "We moved to Bay St. Louis last year after the factory closed.",
    "We moved to East St. Louis May 3 after the lease ended.",
    "I emailed Alex J. Smith plans, drawings, and cost estimates for the new office.",
    "I emailed Alex J. Smith plans for the new office and the project timeline.",
    "The proposal that was reviewed by Alex J. He was filed on Friday.",
    "After review, the proposal reviewed by Alex J. He was filed on Friday.",
    "The production team who contacted Alex J. Smith will confirm the plan later.",
    "The plan to contact Alex J. Smith will expire tomorrow.",
    "The team reviewed the message A. Smith had sent last week.",
    "The file I emailed Alex J. Smith will be reviewed tomorrow.",
    "The draft she had emailed Mei J. He was filed in the archive.",
    "The files they emailed Alex J. Smith are due on Monday.",
    "The files the team emailed Alex J. Smith are outdated.",
    "The files near the office the team emailed Alex J. Smith are outdated.",
    "The memo with the attachment you emailed Alex J. Smith was confidential.",
    "The files John and you emailed Alex J. Smith are outdated.",
    "The file Maria or I emailed Alex J. Smith is outdated.",
    "The office is on 123 Main St. NW near the park.",
    "The office is on 123 Main St. S.E. near the park.",
    "The office is on 123 Main St. Northeast near the park.",
    "The office moved to West St. Paul in Minnesota.",
    "We walked to Mount St. Helens before the storm.",
    "The review by A. Smith will be ready this week.",
    "Mei J. He reviewed the proposal and approved the release.",
    "Mohamed J. He will review the proposal tomorrow.",
    "At lunch, Mei J. He reviewed the proposal and approved the release.",
    "The proposal by Mei J. He was a success.",
    "We need to grade A. Smith's submission before Friday.",
    "We need to route B. Chen's request to the support team.",
    "We granted access to Mei J. He with permissions limited to the staging environment.",
    "The release was approved by Jun J. An only after the rollback drill.",
    "The release was approved by Mei J. He, only after the rollback drill, without exceptions.",
    "Please grade A. Smith’s submission before Friday.",
    "Please route B. Chen's request to the appropriate team.",
    "The plan A. Smith proposed needs security and operations approval.",
    "The plan J. K. Martin proposed needs security and operations approval.",
    "The rollout was approved by Dana K. James only after review.",
  ])("budgets the whole claim across an initial in %s", async narrative => {
    const row = note("mem_ok", "Approval", narrative);
    const evidence = [["mem_ok", 0, narrative]];
    const exact = Buffer.byteLength(JSON.stringify({ evidence }));
    for (let budget = 48; budget < exact; budget++) {
      expect((await buildEvidenceResponse([row], "plan", budget)).evidence).toEqual([]);
    }
    expect((await buildEvidenceResponse([row], "plan", exact)).evidence).toEqual(evidence);
  });

  it.each([" Background ", " The next step ", " However, ", "\n\nOther ", "\r\n \r\nOther ", "\u2029Other "])(
    "keeps a complete sentence ending in an initial before %j", async gap => {
      const quote = "The rollout was approved by Dana K.";
      for (const size of [30, 5000]) {
        const row = note("mem_ok", "Approval", quote + gap + "x".repeat(size) + ".");
        expect((await buildEvidenceResponse([row], "Who approved the rollout?", 72)).evidence)
          .toEqual([["mem_ok", 0, quote]]);
      }
    },
  );

  it("combines adjacent spans verbatim and keeps session hints when citing an observation", async () => {
    const text = "A change was proposed.\n  Dana approved the change.";
    const row = note("obs_a", "Proposal", text);
    row.layer = "observation";
    row.sessionId = row.observation.sessionId = "ses_1";
    const packet = await buildEvidenceResponse([row], "Who approved?", 200, true);
    expect(packet).toEqual({ evidence: [[{ obsId: "obs_a", sessionId: "ses_1" }, 0, text]], graph_skipped: true });
    expect(await buildEvidenceResponse([row], "Who approved?", 48, true)).toEqual({ evidence: [], graph_skipped: true });
  });

  it("preserves graph timeout reporting when the limit metadata cannot fit", async () => {
    const row = note("mem_1", "Policy", "The change was approved.");
    const full = { evidence: [], graph_skipped: true, applied_limit: 100 };
    const size = Buffer.byteLength(JSON.stringify(full));
    for (let budget = 48; budget < size; budget++) {
      const packet = await buildEvidenceResponse([row], "policy", budget, true, undefined, 500);
      expect(packet).toEqual({ evidence: [], graph_skipped: true });
      expect(Buffer.byteLength(JSON.stringify(packet))).toBeLessThanOrEqual(budget);
    }
    expect(await buildEvidenceResponse([], "policy", size, true, undefined, 500)).toEqual(full);
    expect(await buildEvidenceResponse([], "policy", 48, true, () => 20, 500)).toEqual(full);
    await expect(buildEvidenceResponse([], "policy", 48, true, () => 49, 500)).rejects.toThrow("token_budget");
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

  it.skipIf(!transformers)("recovers local token counting after missing and malformed files are repaired", async () => {
    const dir = mkdtempSync(join(tmpdir(), "evidence-tokenizer-"));
    const load = vi.spyOn(transformers!.AutoTokenizer, "from_pretrained");
    try {
      vi.stubEnv("AGENTMEMORY_EVIDENCE_TOKENIZER_DIR", dir);
      const recall = () => buildEvidenceResponse([note("mem_id", "Test", "word ".repeat(20) + "end.")], "word", 48);
      const config = join(dir, "tokenizer_config.json");
      writeFileSync(join(dir, "tokenizer.json"), JSON.stringify({
        model: { type: "WordLevel", vocab: { "[UNK]": 0, word: 1 }, unk_token: "[UNK]" },
        pre_tokenizer: { type: "Whitespace" }, added_tokens: [], decoder: null, normalizer: null, post_processor: null,
      }));
      await expect(recall()).rejects.toThrow("Unable to load");
      expect(load).not.toHaveBeenCalled();
      writeFileSync(config, "{");
      const attempts = await Promise.allSettled([recall(), recall()]);
      expect(attempts.map(r => r.status)).toEqual(["rejected", "rejected"]);
      expect(load).toHaveBeenCalledOnce();
      writeFileSync(config, JSON.stringify({ tokenizer_class: "PreTrainedTokenizer", unk_token: "[UNK]" }));
      expect((await recall()).evidence).toHaveLength(1);
      expect((await recall()).evidence).toHaveLength(1);
      expect(load).toHaveBeenCalledTimes(2);
      expect(load).toHaveBeenLastCalledWith(dir, { local_files_only: true });
    } finally {
      load.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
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
