import { describe, expect, it } from "vitest";
import { createEvidenceLocal } from "../eval/runner/adapters/evidence-local.js";
import { indexConversation } from "../eval/runner/conversation.js";

const adapter = createEvidenceLocal(async texts => texts.map(() => new Float32Array(384)));
const tied = async (_: string, texts: string[]) => texts.map(() => 0);

describe("conversation evidence", () => {
  it("finds a speaker across sessions without treating quoted names as authors", async () => {
    const turns = [
      [{ id: "a", speaker: "Carlos", content: "Ada Li: a review" }],
      [{ id: "b", speaker: "Ada Li", content: "Zoned the park." }],
    ];
    const search = await indexConversation(turns, adapter, tied);
    turns[1][0].speaker = "Carlos";
    expect((await search("ADA LI’s decision")).map(row => row.sessionId)).toEqual(["b", "a"]);
    for (const query of ["Ada Lin", "Carlos and Ada Li", "nobody"]) {
      expect((await search(query)).map(row => row.sessionId)).toEqual(["a", "b"]);
    }
  });

  it("distinguishes overlapping names from two separately named speakers", async () => {
    const search = await indexConversation([[
      { id: "a", speaker: "Ada", content: "First." },
      { id: "b", speaker: "Ada Li", content: "Second." },
    ]], adapter, tied);
    expect((await search("Where did Ada Li move?"))[0].sessionId).toBe("b");
    expect((await search("Ada and Ada Li"))[0].sessionId).toBe("a");
    expect((await search("Ada Li with Ada"))[0].sessionId).toBe("a");
  });

  it("passes question support to a direct reply once, within its session", async () => {
    const turns = [
      { id: "a", speaker: "Rin", content: "A?" },
      { id: "b", speaker: "Kim", content: "B?" },
      { id: "c", speaker: "Rin", content: "C" },
    ];
    const rows = await (await indexConversation([turns], adapter, tied))("subject");
    const second = rows.find(row => row.sessionId === "b")!;
    const third = rows.find(row => row.sessionId === "c")!;
    expect(second.score).toBeCloseTo((1 + 0.15) / 1.19);
    expect(third.score).toBeCloseTo((1 + 0.15 / 1.19) / 1.38);
    const split = await indexConversation([turns.slice(0, 1), turns.slice(1)], adapter, tied);
    expect((await split("subject")).find(row => row.sessionId === "b")!.score).toBeCloseTo(1 / 1.19);
  });

  it("rejects missing names and never boosts a speaker answering themselves", async () => {
    const turn = { id: "a", speaker: "Ren", content: "A?" };
    await expect(indexConversation([[{ ...turn, speaker: "  " }]], adapter, tied)).rejects.toThrow("speaker");
    const search = await indexConversation([[turn, { ...turn, id: "b", content: "B" }]], adapter, tied);
    expect((await search("subject"))[1].score).toBeCloseTo(1 / 1.19);
    expect(await search(" ")).toEqual([]);
  });
});
