import { describe, expect, it } from "vitest";
import { ownWordsFirst } from "../src/capture/editor-notes.js";
import { buildSyntheticCompression } from "../src/functions/compress-synthetic.js";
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

  it("stays as it is without a note in front or without words behind it", () => {
    const note = "<ide_opened_file>The user opened the file /src/cart.ts in the IDE.</ide_opened_file>";
    for (const prompt of [request, `What does ${note} mean?`, note, note.slice(0, 40), ""]) expect(ownWordsFirst(prompt), prompt).toBe(prompt);
    expect(ownWordsFirst(`[Image #1] ${note}\n${request}`)).toBe(`[Image #1] ${request}\n${note}`);
    const opening = "<ide_selection> shows up in my requests, why?";
    expect(ownWordsFirst(`${note}\n${opening}`)).toBe(`${opening}\n${note}`);
    expect(ownWordsFirst(`${note}\n<ide_selection>x</ide_selection>\n${request}`)).toBe(`${request}\n${note}\n<ide_selection>x</ide_selection>`);
  });
});
