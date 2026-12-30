import { describe, expect, it, vi } from "vitest";

vi.mock("../src/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { answerBlocks, answerText, lastAnswerText } from "../src/prompts/xml.js";
import { readSummaryFields } from "../src/prompts/summary.js";
import { registerConsolidationPipelineFunction } from "../src/functions/consolidation-pipeline.js";
import { KV } from "../src/state/schema.js";
import type { SemanticMemory } from "../src/types.js";
import { mockKV, mockSdk } from "./helpers/mocks.js";

describe("answerText", () => {
  it.each([
    ["plain answer", "<facts>real</facts>"],
    ["reasoning", "<think><facts>draft</facts></think><facts>real</facts>"],
    ["reasoning whose opening tag the template swallowed", "maybe <facts>draft</facts></think>\n<facts>real</facts>"],
    ["an example in prose", "I will answer as <facts>draft</facts>. Now the answer: <facts>real</facts>"],
    ["the tag named in prose", "The <facts> block follows. <facts>real</facts>"],
    ["no wrapper", "<thought>draft</thought>real"],
  ])("reads the answer from %s", (_name, response) => {
    expect(answerText(response, "facts").trim()).toBe("real");
  });

  it("joins neighbouring blocks, such as one pair per observation", () => {
    const response = "<entities>a</entities>\n<relationships>b</relationships>\n<entities>c</entities>";
    expect(answerText(response, "entities", "relationships").split("\n")).toEqual(["a", "b", "c"]);
  });

  it("returns nothing for an empty or self-closing answer after a draft", () => {
    expect(answerText("<facts>draft</facts> None apply: <facts></facts>", "facts")).toBe("");
    expect(answerText("<facts>draft</facts> None apply: <facts/>", "facts")).toBe("");
  });

  it("takes content and completeness from the block that replaces an unclosed draft", () => {
    const last = (response: string) => answerBlocks(response, "facts").at(-1);
    expect(last("<facts>draft <facts/>")).toEqual({ name: "facts", content: "", complete: true });
    expect(last("<facts>draft <facts>real</facts>")).toEqual({ name: "facts", content: "real", complete: true });
    expect(last("<facts>draft <facts><fact>real")).toEqual({ name: "facts", content: "<fact>real", complete: false });
  });

  it("does not take a longer tag name for the wrapper", () => {
    expect(answerText("<skill-set>other</skill-set><skill>real</skill>", "skill")).toBe("real");
  });
});

describe("an answer whose text names its own format", () => {
  it.each([
    "Added a <summary> element to the page",
    "Handles a stray </summary> tag",
    "Cut the text before </think>",
    "Replaced <summary/> with <title>",
    "Named </think> or <summary> in the docs",
    "Turned <think> into </think>",
  ])("keeps a session summary that says %j", (narrative) => {
    const response = `Here it is:\n<summary><title>T</title><narrative>${narrative}</narrative><files><file>a.ts</file></files></summary>`;
    expect(readSummaryFields(response)).toMatchObject({ title: "T", narrative, filesModified: ["a.ts"] });
  });

  it("keeps a reasoning tag that is quoted across two fields", () => {
    const response = "<think>plan</think><summary><title>Strip <think> blocks</title><narrative>All before </think> goes</narrative></summary>";
    expect(readSummaryFields(response)).toMatchObject({ title: "Strip <think> blocks", narrative: "All before </think> goes" });
  });

  it.each([
    ["headings", "**Observation 1**\n<facts>a</facts>\n**Observation 2**\n<facts>b</facts>"],
    ["numbers", "[1]\n<facts>a</facts>\n[2]\n<facts>b</facts>"],
    ["labels", "Observation 1:\n<facts>a</facts>\nObservation 2: edits\n<facts>b</facts>"],
    ["fences", "```xml\n<facts>a</facts>\n```\n\n```xml\n<facts>b</facts>\n```"],
    ["outer tags", "<graph>\n<facts>a</facts>\n</graph>\n<graph>\n<facts>b</facts>\n</graph>"],
    ["outer result tags", "<result>\n<facts>a</facts>\n</result>\n<result>\n<facts>b</facts>\n</result>"],
    ["reasoning", "<facts>a</facts>\n<think>next</think>\n<facts>b</facts>"],
    ["the prompt's own labels", "[1] Type: file_edit\n<facts>a</facts>\n[2] Type: file_edit\n<facts>b</facts>"],
    ["labels with a note", "Observation 1 (final)\n<facts>a</facts>\n- Observation 2 - the answer page\n<facts>b</facts>"],
    ["format headings", "## Facts\n<facts>a</facts>\n## Facts\n<facts>b</facts>"],
    ["titles about an answer", "1. Final answer page\n<facts>a</facts>\n2. Corrected the draft parser\n<facts>b</facts>"],
    ["labels that present the block", "[1] Here are the facts:\n<facts>a</facts>\n[2] Here are the facts:\n<facts>b</facts>"],
    ["questions", "1. Is the output correct?\n<facts>a</facts>\n2. Are the facts correct?\n<facts>b</facts>"],
    ["bare headings", "## There\n<facts>a</facts>\n## Here\n<facts>b</facts>"],
    ["topic headings", "## Example tests\n<facts>a</facts>\n## Draft mode\n<facts>b</facts>"],
    ["format topic headings", "## XML\n<facts>a</facts>\n## JSON\n<facts>b</facts>"],
  ])("joins blocks that %s separate", (_name, response) => {
    expect(answerText(response, "facts").split("\n")).toEqual(["a", "b"]);
  });

  it.each(["**Final answer**", "### Final answer (XML)", "### Here is the XML", "### Here's the XML", "### Here’s the final list", "**Here are the facts:**", "### Here **are the facts**", "## Final XML", "## Output", "### Answer:", "Attempt 2:", "Draft 2", "Now the answer:",
    "Step 2: final answer", "2. Final version", "## Final facts", "### Revised list", "Fact 1 is wrong, so here is the corrected version:"])("starts over after %j", (line) => {
    expect(answerText(`<facts>a</facts>\n${line}\n<facts>b</facts>`, "facts")).toBe("b");
  });

  it("leaves out reasoning that stands inside the block", () => {
    expect(answerText("<facts><think><fact>draft</fact></think><fact>real</fact></facts>", "facts")).toBe("<fact>real</fact>");
    expect(answerText("<facts><fact>a</fact><think><fact>draft</fact></think><fact>b</fact></facts>", "facts")).toBe("<fact>a</fact><fact>b</fact>");
    expect(answerText("<facts><fact>draft</fact></think><fact>real</fact></facts>", "facts")).toBe("<fact>real</fact>");
  });

  it("does not go back to a draft when the final block was cut off at its first tag", () => {
    for (const cut of ["", "\n  ", "<", "<fa", "\nNo durable facts.", "\nNone of the", "\n```xml\n<fact>"]) {
      expect(answerBlocks(`<facts><fact>draft</fact></facts>\nFinal answer:\n<facts>${cut}`, "facts")).toEqual([{ name: "facts", content: cut, complete: false }]);
    }
  });

  it("takes nothing from reasoning that no answer follows", () => {
    expect(answerBlocks("Maybe this: <facts><fact>draft</fact></facts></think>\n", "facts")).toEqual([]);
    expect(answerBlocks("<think>plan</think> Maybe: <facts><fact>draft</fact></facts></think>\n", "facts")).toEqual([]);
  });

  it("keeps a complete answer after matched reasoning when a duplicate closing reasoning tag trails", () => {
    expect(
      answerText('<think>Planning</think><entities><entity type="library" name="JSON5"/></entities></think>', "entities"),
    ).toBe('<entity type="library" name="JSON5"/>');
    expect(
      answerText('<think><entities><entity name="draft"/></entities></think>\n<entities><entity name="real"/></entities>\n</think>', "entities"),
    ).toBe('<entity name="real"/>');
  });

  it("reads an answer that the token limit cut off", () => {
    expect(answerText("<facts><fact>draft</fact></facts> Final: <facts><fact>real", "facts")).toBe("<fact>real");
  });

  it.each([
    "The <facts> block above is complete.", "Both <facts> and <entities> are done.", "</think>",
    "The <facts> block only includes files < 1 KB.", "The <facts> block has count <10.",
    "I wrapped the result in <facts></facts> tags as requested.", "Everything is in `<facts></facts>`.",
    "Everything is inside <facts></facts> and <entities></entities>", "Note: <facts> holds one <fact> per item.",
    "There was nothing for <entities/>, so it is empty.", "It is all wrapped in <facts>",
  ])("keeps the answer when %j follows it", (after) => {
    expect(answerText(`<facts><fact>real</fact></facts>\n${after}`, "facts", "entities")).toBe("<fact>real</fact>");
  });

  it("does not take a tag in a comment or a CDATA section for the wrapper", () => {
    for (const quoted of ["<!-- not <facts/> -->", "<![CDATA[<facts/> and </think>]]>"]) {
      expect(answerText(`<facts><fact>a</fact>${quoted}</facts>`, "facts")).toBe(`<fact>a</fact>${quoted}`);
    }
  });

  it("reads the answer inside another element", () => {
    expect(answerText("<response><facts>real</facts></response>", "facts")).toBe("real");
  });

  it("still drops a draft that the reasoning left open", () => {
    expect(answerText("maybe <facts>draft </think><facts>real</facts>", "facts")).toBe("real");
    expect(answerText("maybe <facts>draft</facts></think> No facts.", "facts").trim()).toBe("No facts.");
  });

  it.each(["<facts><fact>", "<!--", "<![CDATA[", "<think>", "</think>", "<a "])("reads a long run of %j in one pass", (part) => {
    const response = part.repeat(200_000 / part.length);
    const started = performance.now();
    answerText(response, "facts");
    answerText(`<facts>${response}`, "facts");
    expect(performance.now() - started).toBeLessThan(2_000); // gstack-timing-ok: a quadratic parser takes far longer
  });
});

describe("lastAnswerText", () => {
  it.each(["## Summary", "**Corrected after checking the tests**", "[2]", "```", ""])("takes the last block when %j stands between two", (line) => {
    expect(lastAnswerText(`<summary><title>Draft</title></summary>\n${line}\n<summary><title>Final</title></summary>`, "summary")).toBe("<title>Final</title>");
  });

  it("returns a response without the wrapper whole, minus its reasoning", () => {
    expect(lastAnswerText("<think>plan</think><title>T</title>", "summary")).toBe("<title>T</title>");
  });
});

describe("parsers behind it", () => {
  it("does not store a fact quoted before the answer", async () => {
    const kv = mockKV();
    const sdk = mockSdk();
    for (let i = 0; i < 5; i++) {
      await kv.set(KV.summaries, `s${i}`, {
        sessionId: `s${i}`, project: "p", createdAt: `2026-12-2${i}T00:00:00Z`, title: `Session ${i}`,
        narrative: "n", keyDecisions: [], filesModified: [], concepts: ["build"], observationCount: 1,
      });
    }
    const provider = {
      name: "test", compress: vi.fn(),
      summarize: vi.fn(async () =>
        'Format: <facts><fact confidence="0.9">Example fact</fact></facts>\nAnswer:\n<facts><fact confidence="0.8">The build uses tsdown</fact></facts>'),
    };
    registerConsolidationPipelineFunction(sdk as never, kv as never, provider as never);
    await sdk.trigger("mem::consolidate-pipeline", { tier: "semantic", force: true });
    expect((await kv.list<SemanticMemory>(KV.semantic)).map((row) => row.fact)).toEqual(["The build uses tsdown"]);
  });

  it("reads a session summary from its last block", () => {
    const block = (title: string) => `<summary><title>${title}</title><narrative>n</narrative></summary>`;
    expect(readSummaryFields(`${block("Draft")} Better: ${block("Final")}`).title).toBe("Final");
  });
});
