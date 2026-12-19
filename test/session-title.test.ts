import { describe, expect, it } from "vitest";
import { nameOlderSessions, nextFirstPrompt, promptPreview, promptTitle as title, sessionTitle, titleFromPrompt } from "../src/functions/session-title.js";
import { KV } from "../src/state/schema.js";
import type { StateKV } from "../src/state/kv.js";
import type { CompressedObservation, Session, SessionSummary } from "../src/types.js";
import { mockKV } from "./helpers/mocks.js";

const session = (over: Partial<Session> = {}): Session => ({
  id: "s1",
  project: "app",
  cwd: "/src/app",
  startedAt: "2026-12-19T10:00:00.000Z",
  status: "completed",
  observationCount: 1,
  ...over,
});

describe("a title from a prompt", () => {
  it("keeps what the person typed and drops what their tools added", () => {
    expect(title("[Image #7] <pasted_content id=\"ac76\">\nstack trace\n</pasted_content id=\"ac76\"> why does login fail?")).toBe("why does login fail?");
    expect(title("<user_query>\nfix the parser bug\n</user_query>")).toBe("fix the parser bug");
    expect(title("# Fix the login redirect. Then write a test for it.")).toBe("Fix the login redirect");
  });

  it("is never made from text nobody typed", () => {
    for (const text of [
      "<task-notification>\n<task-id>b9pu</task-id>",
      "<agent-message from=\"a1\">[Subagent hand-back] The text below is the final report",
      "<command-name>/review</command-name>",
      "[Request interrupted by user]",
      "Base directory for this skill: /home/ada/.claude/skills/browse",
      "This session is being continued from a previous conversation that ran out of context.",
      "New session - 2026-12-19T10:00:00.000Z",
      "   ",
    ]) {
      expect(title(text), text).toBeUndefined();
      expect(promptPreview(text), text).toBe("");
    }
  });

  it("shortens links and paths to the part that names something", () => {
    expect(title("review https://github.com/acme/shop/pull/42 before the release")).toBe("review shop#42 before the release");
    expect(title("https://www.example.com/blog/agent-sandboxes/?utm=x find more posts like this")).toBe("agent-sandboxes find more posts like this");
    expect(title("read /Users/ada/code/shop/src/cart.ts and fix the total")).toBe("read cart.ts and fix the total");
    expect(title("read C:\\code\\shop\\cart.ts and fix the total")).toBe("read cart.ts and fix the total");
  });

  it("does not turn a pasted key into a heading", () => {
    const key = "fixture0Value1That2Is3Long4And5Mixed6";
    expect(title(`does this key work? ${key}`)).toBe("does this key work?");
    expect(title(`use ${key} for the deploy`)).toBe("use … for the deploy");
    expect(title("rename fix/first-run-session-titles to main")).toBe("rename fix/first-run-session-titles to main");
  });

  it("cuts long prompts at a word and never reads past the start of a huge one", () => {
    const long = title(`explain ${"every module of the checkout service ".repeat(20)}`)!;
    expect(long.length).toBeLessThanOrEqual(80);
    expect(long).toMatch(/ \w+…$/);
    const started = performance.now();
    title("a".repeat(400_000));
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("needs words that say something, in any script", () => {
    expect(title("status?")).toBeUndefined();
    expect(title("<pasted_content id=\"1\">TypeError: x is not a function at cart.ts</pasted_content id=\"1\">")).toBeUndefined();
    expect(title("```\nnpm test -- --run\n```")).toBeUndefined();
    expect(title("修复登录页面的重定向错误")).toBe("修复登录页面的重定向错误");
  });
});

describe("the first prompt of a session", () => {
  it("is the first one a person typed, and a harness notice only until then", () => {
    const notice = "<task-notification>\n<summary>Build finished</summary>";
    expect(nextFirstPrompt(undefined, notice)).toBe("<task-notification> <summary>Build finished</summary>");
    expect(nextFirstPrompt(notice, "<task-notification> another")).toBeUndefined();
    expect(nextFirstPrompt(notice, "[Image #1] status?")).toBe("status?");
    expect(nextFirstPrompt("status?", "fix the login redirect")).toBeUndefined();
    expect(promptPreview("```\nnpm test\n```")).toBe("``` npm test ```");
  });
});

describe("the title of a session", () => {
  it("comes from the earliest prompt that says something, in any order of arrival", () => {
    const prompts: [string, string][] = [
      ["status?", "2026-12-19T10:01:00.000Z"],
      ["fix the login redirect", "2026-12-19T10:05:00.000Z"],
      ["add a cart page", "2026-12-19T10:03:00.000Z"],
      ["write the release notes", "2026-12-19T10:09:00.000Z"],
    ];
    for (const order of [prompts, [...prompts].reverse()]) {
      let current: Partial<Session> = {};
      for (const [prompt, at] of order) current = { ...current, ...titleFromPrompt(current, prompt, at) };
      expect(current).toEqual({ title: "add a cart page", titleAt: "2026-12-19T10:03:00.000Z" });
    }
  });

  it("is not replaced by a later prompt when an older version kept only the first one", () => {
    expect(titleFromPrompt({ firstPrompt: "fix the login redirect" }, "add a cart page", "2026-12-19T10:03:00.000Z")).toBeNull();
    expect(titleFromPrompt({ firstPrompt: "status?" }, "add a cart page", "2026-12-19T10:03:00.000Z")?.title).toBe("add a cart page");
  });

  it("prefers the agent's own title, then the summary, the prompt and the edited files", () => {
    const summary = { title: "Login redirect fixed" } as SessionSummary;
    const all = { title: "Login work", fallbackTitle: "Edited login.ts", firstPrompt: "status?" };
    expect(sessionTitle(session(all), summary)).toBe("Login work");
    expect(sessionTitle(session({ ...all, titleAt: "2026-12-19T10:03:00.000Z" }), summary)).toBe("Login redirect fixed");
    expect(sessionTitle(session({ ...all, titleAt: "2026-12-19T10:03:00.000Z" }))).toBe("Login work");
    expect(sessionTitle(session({ ...all, title: undefined }))).toBe("Edited login.ts");
    expect(sessionTitle(session({ firstPrompt: "fix the login redirect", fallbackTitle: "Edited login.ts" }))).toBe("fix the login redirect");
    expect(sessionTitle(session({ firstPrompt: "status?" }))).toBeUndefined();
    expect(sessionTitle(session())).toBeUndefined();
  });
});

describe("sessions recorded before titles existed", () => {
  const observation = (over: Partial<CompressedObservation>): CompressedObservation =>
    ({ id: "o", sessionId: "s1", timestamp: "2026-12-19T10:00:00.000Z", type: "other", title: "Bash", facts: [], narrative: "", concepts: [], files: [], importance: 5, ...over });
  const prompt = (text: string, timestamp: string): CompressedObservation =>
    observation({ id: timestamp, title: "prompt_submit", type: "conversation", narrative: text, timestamp });
  const edit = (id: string, file: string): CompressedObservation => observation({ id, type: "file_edit", files: [file] });

  async function store(rows: Record<string, CompressedObservation[]>): Promise<StateKV> {
    const kv = mockKV() as unknown as StateKV;
    for (const [id, observations] of Object.entries(rows)) {
      await kv.set(KV.sessions, id, session({ id, observationCount: observations.length, firstPrompt: "<task-notification> <task-id>b9</task-id>" }));
      for (const row of observations) await kv.set(KV.observations(id), row.id, row);
    }
    return kv;
  }

  it("get a name from their prompts, or from the files they edited, once per store", async () => {
    const kv = await store({
      prompts: [prompt("status?", "2026-12-19T10:00:00.000Z"), prompt("fix the login redirect", "2026-12-19T10:02:00.000Z")],
      edits: [prompt("status?", "2026-12-19T10:00:00.000Z"), edit("1", "/a/cart.ts"), edit("2", "/a/cart.ts"), edit("3", "/a/total.ts"), edit("4", "/a/tax.ts")],
      nothing: [observation({ id: "1" })],
    });
    expect(await nameOlderSessions(kv)).toBe(2);
    const named = async (id: string) => sessionTitle((await kv.get<Session>(KV.sessions, id))!);
    expect(await named("prompts")).toBe("fix the login redirect");
    expect(await named("edits")).toBe("Edited cart.ts, total.ts and 1 more file");
    expect(await named("nothing")).toBeUndefined();
    await kv.set(KV.sessions, "late", session({ id: "late", observationCount: 1 }));
    await kv.set(KV.observations("late"), "1", prompt("add a cart page", "2026-12-19T10:00:00.000Z"));
    expect(await nameOlderSessions(kv)).toBe(0);
  });
});
