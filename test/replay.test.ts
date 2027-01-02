import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseJsonlText } from "../src/replay/jsonl-parser.js";
import { projectTimeline } from "../src/replay/timeline.js";
import { rawFromCompressed } from "../src/functions/replay.js";

const fx = (name: string) =>
  readFileSync(join(__dirname, "fixtures/jsonl", name), "utf-8");

describe("parseJsonlText", () => {
  it("parses basic user/assistant exchange", () => {
    const out = parseJsonlText(fx("basic.jsonl"));
    expect(out.sessionId).toBe("sess-basic");
    expect(out.project).toBe("project");
    expect(out.cwd).toBe("/Users/alice/project");
    expect(out.observations).toHaveLength(2);
    expect(out.observations[0].hookType).toBe("prompt_submit");
    expect(out.observations[0].userPrompt).toBe("Fix the login bug");
    expect(out.observations[1].hookType).toBe("stop");
    expect(out.observations[1].assistantResponse).toBe("Looking into it now.");
  });

  it("parses tool_use + tool_result pairs", () => {
    const out = parseJsonlText(fx("tool-use.jsonl"));
    expect(out.sessionId).toBe("sess-tool");
    const kinds = out.observations.map((o) => o.hookType);
    expect(kinds).toEqual([
      "prompt_submit",
      "pre_tool_use",
      "post_tool_use",
      "stop",
    ]);
    const toolCall = out.observations[1];
    expect(toolCall.toolName).toBe("Bash");
    expect((toolCall.toolInput as { command: string }).command).toBe("ls");
    const toolResult = out.observations[2];
    expect(toolResult.toolOutput).toBe("README.md\nsrc\n");
  });

  it("tolerates malformed lines and marks tool errors", () => {
    const out = parseJsonlText(fx("errors.jsonl"));
    const errObs = out.observations.find((o) => o.hookType === "post_tool_failure");
    expect(errObs).toBeDefined();
    expect(errObs?.toolOutput).toBe("exit 1");
  });

  it("falls back to generated sessionId when missing", () => {
    const text = JSON.stringify({
      type: "user",
      timestamp: "2026-01-01T00:00:00.000Z",
      message: { role: "user", content: [{ type: "text", text: "hi" }] },
    });
    const out = parseJsonlText(text);
    expect(out.sessionId).toMatch(/^sess_/);
  });

  it("returns empty observations for blank input", () => {
    const out = parseJsonlText("");
    expect(out.observations).toHaveLength(0);
  });

  it("prefers the file's sessionId over the fallback", () => {
    const text = [
      JSON.stringify({
        type: "user",
        sessionId: "real-session-from-file",
        timestamp: "2026-01-01T00:00:00.000Z",
        message: { role: "user", content: [{ type: "text", text: "hi" }] },
      }),
    ].join("\n");
    const out = parseJsonlText(text, "fallback-should-be-ignored");
    expect(out.sessionId).toBe("real-session-from-file");
    for (const obs of out.observations) {
      expect(obs.sessionId).toBe("real-session-from-file");
    }
  });

  it("returns the same sessionId across repeated parses of one file", () => {
    const text = JSON.stringify({
      type: "user",
      sessionId: "stable-id",
      timestamp: "2026-01-01T00:00:00.000Z",
      message: { role: "user", content: [{ type: "text", text: "hi" }] },
    });
    const a = parseJsonlText(text, "fb-1");
    const b = parseJsonlText(text, "fb-2");
    expect(a.sessionId).toBe("stable-id");
    expect(b.sessionId).toBe("stable-id");
  });

  it("uses the fallback only when the file has no sessionId", () => {
    const text = JSON.stringify({
      type: "user",
      timestamp: "2026-01-01T00:00:00.000Z",
      message: { role: "user", content: [{ type: "text", text: "hi" }] },
    });
    const out = parseJsonlText(text, "fb-used");
    expect(out.sessionId).toBe("fb-used");
  });
});

describe("projectTimeline", () => {
  it("preserves ordering and computes offsets from real timestamps", () => {
    const parsed = parseJsonlText(fx("tool-use.jsonl"));
    const tl = projectTimeline(parsed.observations);
    expect(tl.eventCount).toBe(4);
    expect(tl.events[0].kind).toBe("prompt");
    expect(tl.events[1].kind).toBe("tool_call");
    expect(tl.events[2].kind).toBe("tool_result");
    expect(tl.events[3].kind).toBe("response");
    expect(tl.events[0].offsetMs).toBe(0);
    expect(tl.events[3].offsetMs).toBeGreaterThan(0);
  });

  it("orders mixed UTC offsets by instant and derives the replay end from the last instant", () => {
    const prompts = [
      ["2026-01-01T09:00:00-05:00", "First prompt"],
      ["2026-01-01T14:00:00.250Z", "Second prompt"],
      ["2026-01-01T10:00:01-04:00", "Third prompt"],
    ];
    const jsonl = prompts.map(([timestamp, content]) =>
      JSON.stringify({ type: "user", timestamp, message: { role: "user", content } }),
    ).join("\n");
    const tl = projectTimeline(parseJsonlText(jsonl).observations);

    expect(tl.events.map(({ label, offsetMs }) => [label, offsetMs])).toEqual([
      ["First prompt", 0],
      ["Second prompt", 250],
      ["Third prompt", 1000],
    ]);
    expect(tl.events.map(({ ts }) => ts)).toEqual(prompts.map(([timestamp]) => timestamp));
    expect(tl.startedAt).toBe(prompts[0][0]);
    expect(tl.endedAt).toBe(prompts[2][0]);
    expect(tl.totalDurationMs).toBe(1300);
  });

  it("synthesizes pacing when all timestamps identical", () => {
    const parsed = parseJsonlText(fx("basic.jsonl"));
    for (const obs of parsed.observations) obs.timestamp = "2026-04-17T10:00:00.000Z";
    const tl = projectTimeline(parsed.observations);
    expect(tl.events[0].offsetMs).toBe(0);
    expect(tl.events[1].offsetMs).toBeGreaterThanOrEqual(300);
  });

  it("preserves source order and synthetic pacing when different offsets represent the same instant", () => {
    const { observations } = parseJsonlText(fx("basic.jsonl"));
    observations[0].timestamp = "2026-01-01T14:00:00Z";
    observations[1].timestamp = "2026-01-01T09:00:00-05:00";
    const tl = projectTimeline(observations);

    expect(tl.events.map(({ id, offsetMs }) => [id, offsetMs])).toEqual([
      [observations[0].id, 0],
      [observations[1].id, tl.events[0].durationMs],
    ]);
  });

  it("paces invalid timestamps after chronological events and uses the parser fallback for missing timestamps", () => {
    const first = "2026-01-01T14:00:00Z";
    const last = "2026-01-01T14:00:05Z";
    const jsonl = [
      { timestamp: "not-a-date", content: "Invalid" },
      { timestamp: first, content: "First" },
      { content: "Missing" },
      { timestamp: last, content: "Last" },
      { timestamp: "also-invalid", content: "Also invalid" },
    ].map(({ timestamp, content }) =>
      JSON.stringify({ type: "user", timestamp, message: { role: "user", content } }),
    ).join("\n");
    const tl = projectTimeline(parseJsonlText(jsonl).observations);

    expect(tl.events.map(({ label, ts, offsetMs }) => [label, ts, offsetMs])).toEqual([
      ["First", first, 0],
      ["Missing", first, 0],
      ["Last", last, 5000],
      ["Invalid", "not-a-date", 5300],
      ["Also invalid", "also-invalid", 5600],
    ]);
    expect(tl.startedAt).toBe(first);
    expect(tl.endedAt).toBe(last);
    expect(tl.totalDurationMs).toBe(5900);
  });

  it("keeps synthetic pacing for equal valid instants alongside an invalid timestamp", () => {
    const { observations: [first, second] } = parseJsonlText(fx("basic.jsonl"));
    first.timestamp = "2026-01-01T14:00:00Z";
    second.timestamp = "2026-01-01T09:00:00-05:00";
    const invalid = { ...first, id: "invalid", timestamp: "not-a-date" };
    const tl = projectTimeline([invalid, first, second]);
    const [firstEvent, secondEvent] = tl.events;

    expect(tl.events.map(({ id, offsetMs }) => [id, offsetMs])).toEqual([
      [first.id, 0],
      [second.id, firstEvent.durationMs],
      [invalid.id, firstEvent.durationMs + secondEvent.durationMs],
    ]);
  });

  it("returns empty timeline for no observations", () => {
    const tl = projectTimeline([]);
    expect(tl.eventCount).toBe(0);
    expect(tl.totalDurationMs).toBe(0);
    expect(tl.events).toHaveLength(0);
  });

  it("marks errored tool results as tool_error kind", () => {
    const parsed = parseJsonlText(fx("errors.jsonl"));
    const tl = projectTimeline(parsed.observations);
    expect(tl.events.some((e) => e.kind === "tool_error")).toBe(true);
  });

  it("uses one shared fallback timestamp when metadata missing", () => {
    const text = JSON.stringify({
      type: "user",
      message: { role: "user", content: [{ type: "text", text: "hi" }] },
    });
    const out = parseJsonlText(text);
    expect(out.startedAt).toBe(out.endedAt);
  });
});

describe("rawFromCompressed", () => {
  const base = { sessionId: "ses_1", facts: [], concepts: [], files: [], importance: 5 };

  it("replays hook-captured sessions with prompts, tool names, inputs and outputs", () => {
    const timeline = projectTimeline([
      rawFromCompressed({ ...base, id: "o1", timestamp: "2026-09-01T00:00:00Z", type: "conversation", title: "prompt_submit", narrative: "Fix the checkout total" } as never),
      rawFromCompressed({ ...base, id: "o2", timestamp: "2026-09-01T00:00:05Z", type: "file_read", title: "Read", narrative: '{"file_path":"src/a.ts"} | export const a = 1' } as never),
      rawFromCompressed({ ...base, id: "o3", timestamp: "2026-09-01T00:00:09Z", type: "error", title: "Bash", narrative: '{"command":"npm test"} | exit 1' } as never),
      rawFromCompressed({ ...base, id: "o4", timestamp: "2026-09-01T00:00:12Z", type: "decision", title: "Chose jose", narrative: "The API validates JWTs with jose." } as never),
    ]);
    expect(timeline.events.map((e) => [e.kind, e.label])).toEqual([
      ["prompt", "Fix the checkout total"],
      ["tool_result", "Read ▸ result"],
      ["tool_error", "Bash ▸ error"],
      ["tool_result", "Chose jose ▸ result"],
    ]);
    expect(timeline.events[0].body).toBe("Fix the checkout total");
    expect(timeline.events[1].toolInput).toEqual({ file_path: "src/a.ts" });
    expect(timeline.events[1].toolOutput).toBe("export const a = 1");
    expect(timeline.events[3].toolOutput).toBe("The API validates JWTs with jose.");
  });
});


describe("parseJsonlText metadata lines and re-import", () => {
  const jsonl = [
    { type: "last-prompt" },
    { type: "user", sessionId: "s1", timestamp: "2026-10-09T09:12:38Z", message: { role: "user", content: "hi" } },
    { type: "assistant", sessionId: "s1", timestamp: "2026-10-09T09:54:34Z", message: { role: "assistant", content: "hello" } },
    { type: "cost-state" },
  ].map((e) => JSON.stringify(e)).join("\n");

  it("ignores timestampless entries for startedAt/endedAt", () => {
    const out = parseJsonlText(jsonl);
    expect(out.startedAt).toBe("2026-10-09T09:12:38Z");
    expect(out.endedAt).toBe("2026-10-09T09:54:34Z");
  });

  it("derives the same ids on re-parse and distinct ids for files sharing a session", () => {
    const entry = (uuid: string, text: string) => JSON.stringify({
      type: "user", uuid, sessionId: "s1", timestamp: "2026-10-09T09:12:38Z", message: { role: "user", content: text },
    });
    const a = `${entry("a0", "one")}\n${entry("a1", "two")}`;
    const b = `${entry("b0", "three")}\n${entry("b1", "four")}`;
    const ids = (t: string) => parseJsonlText(t).observations.map((o) => o.id);
    expect(ids(a)).toEqual(ids(a));
    expect(new Set([...ids(a), ...ids(b)]).size).toBe(4);
  });

  it("gives a timestampless entry the previous entry's time", () => {
    const out = parseJsonlText([
      JSON.stringify({ type: "user", sessionId: "s1", timestamp: "2026-10-09T09:12:38Z", message: { role: "user", content: "a" } }),
      JSON.stringify({ type: "assistant", sessionId: "s1", message: { role: "assistant", content: "b" } }),
    ].join("\n"));
    expect(out.observations.map((o) => o.timestamp)).toEqual(["2026-10-09T09:12:38Z", "2026-10-09T09:12:38Z"]);
  });
});
