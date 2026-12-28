import { describe, expect, it } from "vitest";
import { ownWordsFirst } from "../src/capture/editor-notes.js";
import { buildSyntheticCompression } from "../src/functions/compress-synthetic.js";
import { isTypedPromptOf, takeFromPrompt } from "../src/functions/session-title.js";
import { rawFromCompressed } from "../src/functions/replay.js";
import { normalizeObservationSource, OBSERVATION_SOURCE_MAX_BYTES, rawFromObservationSource, sourcePromptCut } from "../src/functions/observation-source.js";
import { buildCompressionPrompt } from "../src/prompts/compression.js";
import { projectTimeline } from "../src/replay/timeline.js";
import { SearchIndex } from "../src/state/search-index.js";
import type { RawObservation } from "../src/types.js";

const request = "repair the zeppelin redirect";

function submitted(userPrompt: string): RawObservation {
  return { id: "o1", sessionId: "s1", timestamp: "2026-12-19T10:00:00.000Z", hookType: "prompt_submit", userPrompt, raw: {} };
}

describe("a prompt behind a long note of an editor", () => {
  for (const tag of ["browser_instruction", "ide_selection"]) {
    // Longer than every cut below.
    const note = `<${tag}>ledger ${"some words of a note ".repeat(220)}</${tag}>`;
    const prompt = `${note}\n${request}`;

    it(`is found by its own words and by those of the note (${tag})`, () => {
      const row = buildSyntheticCompression(submitted(prompt));
      const index = new SearchIndex();
      // An LLM can have written the narrative, so the prompt has to be found without it.
      index.add({ ...row, narrative: "" });
      expect(index.search("zeppelin").map((hit) => hit.obsId)).toEqual(["o1"]);
      expect(index.search("ledger").map((hit) => hit.obsId)).toEqual(["o1"]);
    });

    it(`starts the short texts with its own words and is kept as it was sent (${tag})`, () => {
      const question = `<${tag}> is paired with </${tag}> when exactly?`;
      const longNote = `<${tag}>\r\n# Browser tools\n${"ledger ".repeat(3000)}</${tag}>`;
      for (const [sent, own] of [[prompt, request], [`${longNote}\n${question}`, question]]) {
        const row = buildSyntheticCompression(submitted(sent));
        expect(row.narrative.startsWith(own)).toBe(true);
        if (sent === prompt) {
          expect(row.source?.userPrompt).toBe(sent);
        } else {
          expect(row.source?.truncated).toBe(true);
          expect(row.source?.userPrompt).toMatch(new RegExp(`^<${tag}>`));
          expect(sent.startsWith(row.source!.userPrompt!)).toBe(true);
        }
        expect(buildCompressionPrompt(submitted(sent))).toContain(`User prompt:\n${own}`);
        const [event] = projectTimeline([submitted(sent)]).events;
        expect(event.label.startsWith(own)).toBe(true);
        expect(event.body).toBe(sent);
      }
    });
  }

  it("keeps searchable words and the original prefix when the source budget cuts a note", () => {
    const note = `<ide_selection>ledger ${"界😀".repeat(4000)}</ide_selection>`;
    const sent = `${note}\n${request} <private>narwhal</private> ${"detail ".repeat(100)} lighthouse`;
    const row = buildSyntheticCompression(submitted(sent));
    const cleaned = sent.replace("<private>narwhal</private>", "[REDACTED]");
    const originalBytes = Buffer.byteLength(JSON.stringify({ hookType: "prompt_submit", userPrompt: cleaned }));
    for (const budget of [OBSERVATION_SOURCE_MAX_BYTES, 4096]) {
      const source = normalizeObservationSource(JSON.parse(JSON.stringify(row.source)), budget)!;
      expect(source.originalBytes).toBe(originalBytes);
      expect(sourcePromptCut(source)).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(source))).toBeLessThanOrEqual(budget);
      expect(JSON.stringify(source)).not.toContain("narwhal");
      expect(source.userPrompt).toMatch(/^<ide_selection>ledger/);
      expect(sent.startsWith(source.userPrompt!)).toBe(true);
      expect(rawFromObservationSource({ ...row, source })?.userPrompt).toBe(source.userPrompt);
      const index = new SearchIndex();
      index.add({ ...row, source, narrative: "" });
      for (const query of ["zeppelin", "lighthouse", "ledger"]) {
        expect(index.search(query).map((hit) => hit.obsId), query).toEqual(["o1"]);
      }
      expect(index.search("narwhal")).toEqual([]);
    }
  });

  it("can still verify the original words after the source and the summary lose them", () => {
    const note = `<browser_instruction>${"ledger ".repeat(3000)}</browser_instruction>`;
    const row = buildSyntheticCompression(submitted(`${note}\n${request}`));
    expect(row.source?.userPrompt).not.toContain(request);
    expect(isTypedPromptOf([row], request)).toBe(true);
    const summarized = { ...row, narrative: "An unrelated summary", facts: ["fact"] };
    expect(isTypedPromptOf([summarized], request)).toBe(true);
    expect(isTypedPromptOf([summarized], "repair the zeppelin")).toBe(false);
    expect(isTypedPromptOf([summarized], `<browser_instruction>another page</browser_instruction> ${request}`)).toBe(false);
  });

  it("keeps the request as the replay label without replacing the original event body", () => {
    const sent = "<ide_selection>" + "ledger ".repeat(3000) + "</ide_selection>\n" + request;
    const row = buildSyntheticCompression(submitted(sent));
    const [event] = projectTimeline([rawFromCompressed(row)]).events;
    expect(event.body).toBe(row.source!.userPrompt);
    expect(event.body).not.toContain(request);
    expect(event.label).toBe(request);
  });

  it("verifies the exact shortened quotation after a note exceeds the source budget", () => {
    const quote = "<ide_selection>const total = 42; Explain this tag. " + "More context. ".repeat(150);
    const sent = "<ide_selection>" + "ledger ".repeat(3000) + "</ide_selection>\n" + quote;
    const row = buildSyntheticCompression(submitted(sent));
    const saved = takeFromPrompt({}, sent, row.timestamp).firstPrompt!;
    expect(saved).toBe(quote.slice(0, 199).trimEnd());
    expect(isTypedPromptOf([row], saved)).toBe(true);
    expect(isTypedPromptOf([row], saved.slice(0, 150))).toBe(false);
  });

  it("redacts imported search text and preserves Unicode boundaries under smaller budgets", () => {
    const sent = `<ide_selection>${"ledger ".repeat(3000)}</ide_selection>\n${"a".repeat(1999)}😀 outsidecap`;
    const { source } = buildSyntheticCompression(submitted(sent));
    expect(source?.searchPrompt).toBe("a".repeat(1999));
    const imported = { ...source, searchPrompt: `zeppelin <private>narwhal</private> ${"😀".repeat(2000)}` };
    for (const budget of [OBSERVATION_SOURCE_MAX_BYTES, 900, 100]) {
      const bounded = normalizeObservationSource(imported, budget)!;
      expect(Buffer.byteLength(JSON.stringify(bounded))).toBeLessThanOrEqual(budget);
      expect(bounded.userPrompt).toMatch(/^</);
      expect(JSON.stringify(bounded)).not.toContain("narwhal");
      if (budget === 100) {
        expect(bounded.searchPrompt).toBeUndefined();
      } else {
        expect(bounded.searchPrompt).toMatch(/^zeppelin \[REDACTED\] (?:😀)+$/u);
        expect(bounded.searchPrompt!.length).toBeLessThanOrEqual(2000);
      }
    }
  });

  it("stays as it is without a note in front or without words behind it", () => {
    const note = "<ide_opened_file>The user opened the file /src/cart.ts in the IDE.</ide_opened_file>";
    for (const prompt of [request, `What does ${note} mean?`, note, note.slice(0, 40), ""]) expect(ownWordsFirst(prompt), prompt).toBe(prompt);
    expect(ownWordsFirst(`[Image #1] ${note}\n${request}`)).toBe(`[Image #1] ${request}\n${note}`);
    const opening = "<ide_selection> shows up in my requests, why?";
    expect(ownWordsFirst(`${note}\n${opening}`)).toBe(`${opening}\n${note}`);
    expect(ownWordsFirst(`${note}\n<ide_selection>x</ide_selection>\n${request}`)).toBe(`${request}\n${note}\n<ide_selection>x</ide_selection>`);
  });
});
