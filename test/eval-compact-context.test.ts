import { describe, expect, it, vi } from "vitest";
import { compactContext } from "../eval/runner/qa/compact-context.js";
import { cachedInputCounter, countInput } from "../eval/runner/qa/compact-text.js";
import type { RetrievedContext } from "../eval/runner/qa/pipeline.js";

const count = (text: string) => text.length;
const user = (content: string) => ({ role: "user", content });
const assistant = (content: string) => ({ role: "assistant", content });

describe("compact reader context", () => {
  it("keeps dated updates in source order without exposing session IDs or unrelated metadata", () => {
    const sessions: RetrievedContext[] = [
      { sessionId: "answer_updated", timestamp: "2024/06/10", content: "", note: "unused note",
        turns: [user("My new rent is $900."), user("Correction, rent is now $950.")] },
      { sessionId: "older", timestamp: "2024/01/01", additionalTimestamps: ["2024/02/02"],
        content: "", turns: [user("My rent is $800.")] },
    ];
    const original = structuredClone(sessions);
    const pack = () => compactContext("How much is my rent?", sessions, count);
    const result = pack();
    expect(result.text).toBe([
      "[S2 2024/01/01, 2024/02/02] user: My rent is $800.",
      "[S1 2024/06/10] user: My new rent is $900.",
      "user: Correction, rent is now $950.",
    ].join("\n\n"));
    expect(result.tokens).toBe(count(result.text));
    result.passages.forEach(({ sessionId, turnIndex, role, text }) => {
      const source = sessions.find(session => session.sessionId === sessionId)!;
      expect(source.turns![turnIndex]).toEqual({ role, content: text });
    });
    expect(pack()).toEqual(result);
    expect(sessions).toEqual(original);
  });

  it("selects a verbatim preference late in a long turn and preserves Unicode", () => {
    const content = "X" + "𝒜".repeat(1007) + " Please send my invoices as text, never as images.";
    const session = { sessionId: "a", content: "", turns: [assistant("Here you go."), user(content)] };
    const { passages } = compactContext("How do I like to receive my invoice?", [session], count, 540, 1);
    expect(passages).toHaveLength(1);
    expect(passages[0]).toMatchObject({ sessionId: "a", turnIndex: 1, role: "user" });
    expect(passages[0].text).toContain("Please send my invoices as text");
    expect(content).toContain(passages[0].text);
    expect(passages[0].text).not.toMatch(/[\uD800-\uDFFF]/u);
  });

  it("prioritizes the user's preference over an earlier assistant suggestion for a new request", () => {
    const turns = [assistant("I recommend a pizza with olives."), user("Please only recommend pizza without olives.")];
    const sessions = [{ sessionId: "a", content: "", turns }];
    const { passages } = compactContext("Can you recommend a pizza?", sessions, count, 160, 1);
    expect(passages.map(p => p.text)).toEqual([turns[1].content]);
  });

  it.each([
    ["What was dying?", "My fern was dying."],
    ["What died?", "My fern was dying."],
    ["Where was I lying?", "I was lying on the sofa."],
    ["Where did I lie?", "I was lying on the sofa."],
    ["What was I tying?", "I was tying a knot."],
    ["What did I tie?", "I was tying a knot."],
    ["What was dying?", "My fern died."],
  ])("answers '%s' with '%s' when only one excerpt fits", (question, evidence) => {
    const sessions = [{ sessionId: "a", content: "Other plans." }, { sessionId: "b", content: evidence }];
    const { passages } = compactContext(question, sessions, count, 40, 1);
    expect(passages.map(p => p.text)).toEqual([evidence]);
  });

  it("retains an adjacent assistant answer even when it omits the query subject", () => {
    const turns = [user("Which violin teacher would you suggest?"), assistant("Try Daria on 12th Street.")];
    const sessions = [{ sessionId: "a", content: "", turns }, { sessionId: "b", content: "Other plans." }];
    const { passages } = compactContext("Which violin teacher did you recommend?", sessions, count, 180, 2);
    expect(passages.map(p => p.text)).toEqual(turns.map(t => t.content));
  });

  it("prefers a complete opening statement over a similar fragment without changing session order mode", () => {
    const topic = "Maya reserved the blue cabin near Pine Lake on this date";
    const fact = topic + " in June.";
    const sessions = [
      { sessionId: "long", content: "", turns: [user(topic + ". " + "Background details. ".repeat(40))] },
      { sessionId: "short", content: "", turns: [user(fact)] },
    ];
    const question = "What date did Maya reserve the blue cabin near Pine Lake?";
    expect(compactContext(question, sessions, count, 600, 1).passages[0].text).toBe(fact);
    expect(compactContext(question, sessions, count, 600, 1, "session").passages[0].sessionId).toBe("long");
  });

  it("preserves independent repeated events across sessions when space is scarce", () => {
    const text = "I attended a workshop.";
    const sessions = ["2024/06/10", "2024/06/11"].map((timestamp, i) => ({
      sessionId: String(i), timestamp, content: "",
      turns: i ? [user(text)] : [user(text), user("The workshop was fun."), user("A helpful workshop.")],
    }));
    const { passages } = compactContext("How many workshops did I attend?", sessions, count, 120, 2);
    expect(passages.map(p => p.sessionId)).toEqual(["0", "1"]);
  });

  it("brings a separate age into elapsed-time prompts while preserving the direct answer", () => {
    const turns = [
      user("My cousin will get married next spring."), assistant("Wonderful!"),
      user("I can hardly wait."), assistant("Nice."), user("I’m 32."),
    ];
    const pack = (q: string) => compactContext(q, [{ sessionId: "a", content: "", turns }], count, 300, 2);
    expect(pack("How old will I be when my cousin gets married?").passages.map(p => p.turnIndex)).toEqual([0, 4]);
    expect(pack("Where will my cousin get married?").passages.map(p => p.turnIndex)).toEqual([0, 2]);
  });

  it("counts dates, role labels and separators, including non-additive tokenizer costs", () => {
    const sessions = [{ sessionId: "a", content: "Alpha" }, { sessionId: "b", content: "Beta" }];
    const joint = (text: string) => text.length + (text.includes("Alpha") && text.includes("Beta") ? 8 : 0);
    const full = compactContext("Beta", sessions, joint);
    const limited = compactContext("Beta", sessions, joint, full.tokens - 1);
    expect(full.passages).toHaveLength(2);
    expect(limited.passages.map(p => p.text)).toEqual(["Beta"]);
    expect(limited.tokens).toBe(joint(limited.text));
    expect(compactContext("Beta", sessions, count, 2)).toEqual({ text: "", tokens: 0, passages: [] });
  });

  it("matches whole-input tokenization around punctuation, whitespace and slashes after cache reuse", () => {
    const counter = cachedInputCounter();
    for (const end of ["ü", "🧵", "...", "3%", "//", "\r", "<|endoftext|>"]) {
      for (const start of ["/path", "\n/", " \t\n", "\u0085", "新", "Next", "\r\n·"]) {
        const a = "Speaker: " + end + "\n", b = start + "\n";
        expect(counter.count(a)).toBe(countInput(a));
        expect(counter.count(b)).toBe(countInput(b));
        expect(counter.recount(a + b)).toBe(countInput(a + b));
        expect(counter.count(a + b)).toBe(countInput(a + b));
      }
    }
  });

  it("stops reading once the session or follow-up candidate window is full", () => {
    const head = { sessionId: "one", content: "", turns: [user("one"), assistant("two"), user("three")] };
    const tail = { sessionId: "two", get content(): string { throw new Error("read outside candidate window"); } };
    for (const order of ["session", "relevance"] as const) {
      const query = order === "session" ? "Which messages?" : "What did you suggest?";
      const result = compactContext(query, [head, tail], count, 1000, 1, order);
      expect(result.passages.map(p => p.text)).toEqual(["one"]);
    }
  });

  it("uses a bounded set of tokenizer calls for 30 sessions and caps passages", () => {
    const sessions = Array.from({ length: 30 }, (_, i) => ({
      sessionId: String(i),
      turns: Array.from({ length: 20 }, (_, j) => user("I visited city " + i + " on day " + j + ".")),
      content: "",
    }));
    const counter = vi.fn(count);
    const result = compactContext("How many cities did I visit?", sessions, counter);
    expect(result.passages).toHaveLength(30);
    expect(new Set(result.passages.map(p => p.sessionId)).size).toBe(30);
    expect(result.tokens).toBeLessThanOrEqual(4400);
    expect(counter.mock.calls.length).toBeLessThanOrEqual(31);
    counter.mockClear();
    const small = compactContext("How many cities did I visit?", sessions, counter, 300);
    expect(small.tokens).toBeLessThanOrEqual(300);
    expect(counter.mock.calls.length).toBeLessThanOrEqual(91);
  });

  it("fails closed if a counter is broken or a limit is invalid", () => {
    const sessions = [{ sessionId: "s", content: "Hello" }];
    expect(() => compactContext("Hi", sessions, () => NaN)).toThrow(/token count/);
    expect(() => compactContext("Hi", sessions, count, -1)).toThrow(/limits/);
    expect(() => compactContext("Hi", sessions, count, 30, 0.4)).toThrow(/limits/);
  });
});

describe("semantic exchange selection", () => {
  function pack(turns: ReturnType<typeof user>[], question = "Ferry terminal tickets") {
    const other = Array.from({ length: 20 }, (_, i) => ({
      sessionId: String(i + 1), content: "",
      turns: Array.from({ length: 4 }, (_, j) => user("Ferry " + i + " plans " + j)),
    }));
    const rank = (s: string) => /terminal/i.test(s) ? 2 : /Ferry/.test(s) ? 1 : -1;
    return compactContext(question, [{ sessionId: "trip", content: "", turns }, ...other],
      count, 30_000, 34, "relevance", text => text, rank);
  }

  it("fills a single omitted report between matches without expanding a longer gap", () => {
    const before = [user("Early ferry from terminal"), assistant("OK")];
    const after = [assistant("Noted"), user("Late ferry from terminal")];
    const aside = user("Boarding is by reservation.");
    expect(pack([...before, aside, ...after]).text).toContain(aside.content);
    expect(pack([...before, aside, user("Another aside"), ...after]).text).not.toContain(aside.content);
  });

  it("completes short opening replies but leaves long replies and elapsed-time queries bounded", () => {
    const turns = (length: number) => [
      user("Trip plans"), assistant("Ferry terminal tickets. " + "a".repeat(length) + " Last stop at sunset."),
    ];
    const reply = (length: number, question?: string) => pack(turns(length), question).passages
      .filter(p => p.sessionId === "trip" && p.turnIndex === 1).map(p => p.text).join(" ");
    expect(reply(480)).toBe(turns(480)[1].content);
    expect(reply(4100)).not.toContain("sunset.");
    expect(reply(480, "How many days until ferry terminal tickets?")).not.toContain("sunset.");
  });
});
