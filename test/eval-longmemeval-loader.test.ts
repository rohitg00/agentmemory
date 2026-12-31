import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { loadLongMemEval, opaqueSessionId } from "../eval/runner/load.js";

const dir = mkdtempSync(join(tmpdir(), "longmemeval-loader-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function file(text: string) {
  const path = join(dir, "rows.json");
  writeFileSync(path, text);
  return path;
}

function row(id: string, content: string, marked = true) {
  return {
    question_id: id, question_type: "single-session-user", question: "Which one?", answer: 42,
    answer_session_ids: ["shared"], haystack_session_ids: ["shared"],
    haystack_sessions: [[{ role: " user ", content, has_answer: marked, extra: "private" }]],
    ignored: { nested: [[1, 2], { punctuation: "], [", values: [null, true, false] }] },
  };
}

describe("LongMemEval JSON loading", () => {
  it.each([0, 2])("keeps complete values and isolated labels with %i-space indentation", indent => {
    const text = "a".repeat(65535) + '東京 \\\" ],{ " { }, [\n café ' + "\\".repeat(4);
    const rows = [row("first", text), row("second", "other", false), row("third", text, false)];
    const labels = new Map<string, Set<string>>();
    const questions = loadLongMemEval(file(" \r\n\t" + JSON.stringify(rows, null, indent) + "\t\n "), undefined, labels);
    expect(questions).toEqual(rows.map(r => loadLongMemEval(file(JSON.stringify([r])))[0]));
    expect(labels).toEqual(new Map([
      ["first", new Set([opaqueSessionId("first", "shared") + ":0"])],
      ["second", new Set<string>()], ["third", new Set<string>()],
    ]));
    const [first, second, third] = questions.map(q => q.haystack[0]);
    expect(first.id).not.toBe(third.id);
    expect(first.turns).toEqual([{ role: "user", content: text }]);
    expect(second.content).toBe("[user] other");
    first.turns![0].content = "edited";
    expect(third.turns![0].content).toBe(text);
  });

  it("validates every row before applying a limit or publishing labels", () => {
    const labels = new Map<string, Set<string>>();
    const good = row("first", "ok");
    const bad = { ...row("second", "also ok"), haystack_sessions: [[{ role: "user", content: 1 }]] };
    expect(() => loadLongMemEval(file(JSON.stringify([good, bad])), 1, labels)).toThrow(ZodError);
    expect(labels.size).toBe(0);
    expect(() => loadLongMemEval(file(JSON.stringify([good, good])), 1)).toThrow(/Duplicate question ID/);
    expect(loadLongMemEval(file("[ \r\n\t]"))).toEqual([]);
  });

  it("preserves individual turns even with empty text and embedded transcript delimiters", () => {
    const sample = row("one", "");
    const text = 'first\n\n[user] second 𝄞 東京 "quoted" \\';
    sample.haystack_sessions[0].push(
      { role: " assistant ", content: text, has_answer: false, extra: "ignored" },
      { role: "user", content: "last", has_answer: true, extra: "" },
    );
    const [q] = loadLongMemEval(file(JSON.stringify([sample, row("two", "ok")])), 1);
    const [s] = q.haystack;
    expect(s.content).toBe("[user] \n\n[assistant] " + text + "\n\n[user] last");
    expect(s.turns).toEqual([
      { role: "user", content: "" }, { role: "assistant", content: text }, { role: "user", content: "last" },
    ]);
  });

  it("publishes labels only after every question passes validation, including rows past the limit", () => {
    const existing = new Map([["first", new Set(["untouched"])]]);
    const first = row("first", "one");
    const missing = { ...row("late", "two"), answer_session_ids: ["missing"] };
    expect(() => loadLongMemEval(file(JSON.stringify([first, missing])), 1, existing)).toThrow(/absent/);
    expect(existing).toEqual(new Map([["first", new Set(["untouched"])]]));
    const qs = loadLongMemEval(file(JSON.stringify([first, row("late", "ok")])), 1, existing);
    expect(qs.map(q => q.id)).toEqual(["first"]);
    for (const id of ["first", "late"]) expect(existing.get(id)).toEqual(new Set([opaqueSessionId(id, "shared") + ":0"]));
  });

  it.each(["true", "{}", '"[]"', "[1, false, null, [], {}]"])("preserves schema errors for %s", raw => {
    expect(() => loadLongMemEval(file(raw))).toThrow(ZodError);
  });

  it.each(["[{},]", "[,{}]", "[{},,{}]", "[{}, {} {}]", "[{}, {]", '[{}, "unterminated]', "[{}] []", "\uFEFF[{},{}]"])(
    "preserves native syntax errors for %s", raw => {
      let expected: unknown;
      try { JSON.parse(raw); } catch (error) { expected = error; }
      expect(expected).toBeInstanceOf(SyntaxError);
      expect(() => loadLongMemEval(file(raw))).toThrow(expected as SyntaxError);
    },
  );
});
