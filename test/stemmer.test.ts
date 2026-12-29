import { expect, it } from "vitest";
import { stem } from "../src/state/stemmer.js";

it("preserves existing index keys across overlapping suffixes and vowel groups", () => {
  const words = {
    ai: "ai", feed: "feed", agreed: "agre", glass: "glass", glassed: "glass", ponies: "poni",
    running: "run", meetings: "meet", relational: "relat", rationalization: "ration",
    conditional: "condition", nationalisation: "nation", alize: "aliz", formative: "form",
    triplicate: "triplic", hopeful: "hope", dreadfulness: "dread", stabilisation: "stabil",
    creativity: "creativ", insertion: "inser", judge: "judg", rate: "rate", coöperation: "coöper",
  };
  for (const [word, expected] of Object.entries(words)) expect(stem(word), word).toBe(expected);
});
