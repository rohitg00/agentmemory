import { describe, expect, it, vi } from "vitest";
import { registerObserveFunction } from "../src/functions/observe.js";
import { registerRememberFunction } from "../src/functions/remember.js";
import { givenTitle, nameOlderSessions, nameSession, nextFirstPrompt, promptPreview, promptTitle as title, sessionTitle, takeFromPrompt, titleFromPrompt } from "../src/functions/session-title.js";
import { withKeyedLock } from "../src/state/keyed-mutex.js";
import { KV } from "../src/state/schema.js";
import type { StateKV } from "../src/state/kv.js";
import { registerApiTriggers } from "../src/triggers/api.js";
import { registerEventTriggers } from "../src/triggers/events.js";
import type { CompressedObservation, RawObservation, Session, SessionSummary } from "../src/types.js";
import { mockKV, mockSdk } from "./helpers/mocks.js";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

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

  it("skips the open file and the selected text that an editor puts in front", () => {
    const file = "<ide_opened_file>The user opened the file /src/cart.ts in the IDE. This may or may not be related to the current task.</ide_opened_file>";
    const selection = "<ide_selection>The user selected the lines 3 to 5 from /src/cart.ts:\nexport const salary = 120000;\n</ide_selection>";
    for (const note of [file, selection, `${file}\n${selection}`]) {
      expect(title(`${note}\nfix the login redirect`), note).toBe("fix the login redirect");
      expect(nextFirstPrompt({}, `${note}\nfix the login redirect`, "2026-12-19T10:00:00.000Z")?.firstPrompt, note).toBe("fix the login redirect");
      expect(promptPreview(note), note).toBe("");
    }
    expect(title(selection.slice(0, 90))).toBeUndefined();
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
    expect(title("https://x.com/ada/status/1234567890123456789 write a reply")).toBe("x.com write a reply");
    expect(title("https://acme.slack.com/archives/C024BE91L/p1734567890123456 summarize this thread")).toBe("acme.slack.com summarize this thread");
  });

  it("does not turn a pasted key into a heading", () => {
    const key = "fixture0Value1That2Is3Long4And5Mixed6";
    expect(title(`does this key work? ${key}`)).toBe("does this key work?");
    expect(title(`use ${key} for the deploy`)).toBe("use … for the deploy");
    expect(title("rename fix/first-run-session-titles to main")).toBe("rename fix/first-run-session-titles to main");
    const letters = `hf_${"Qw".repeat(17)}`;
    expect(title(`use ${letters} to pull the model`)).toBe("use … to pull the model");
    expect(title("refund order 123456789012345678 before noon")).toBe("refund order … before noon");
    expect(givenTitle(`Pull the model with ${letters}`)).toBe("Pull the model with …");
    expect(givenTitle("019a2b3c-4d5e-7f80-9a1b-2c3d4e5f6a7b")).toBeUndefined();
  });

  it("cuts long prompts at a word and never reads past the start of a huge one", () => {
    const long = title(`explain ${"every module of the checkout service ".repeat(20)}`)!;
    expect(long.length).toBeLessThanOrEqual(80);
    expect(long).toMatch(/ \w+…$/);
    const started = performance.now();
    title("a".repeat(400_000));
    title("<pasted_content ".repeat(25_000));
    title("[Image #1".repeat(45_000));
    title("<ide_selection>".repeat(25_000));
    givenTitle("a".repeat(400_000));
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
  const at = (minute: number): string => `2026-12-19T10:0${minute}:00.000Z`;

  it("is the earliest one a person typed, and a harness notice only until then", () => {
    const notice = "<task-notification>\n<summary>Build finished</summary>";
    const first = nextFirstPrompt({}, notice, at(3))!;
    expect(first).toEqual({ firstPrompt: "<task-notification> <summary>Build finished</summary>", firstPromptAt: at(3) });
    expect(nextFirstPrompt(first, "<task-notification> another", at(4))).toBeNull();
    expect(nextFirstPrompt(first, "[Image #1] status?", at(4))).toEqual({ firstPrompt: "status?", firstPromptAt: at(4) });

    const typed = { firstPrompt: "status?", firstPromptAt: at(4) };
    expect(nextFirstPrompt(typed, "fix the login redirect", at(5))).toBeNull();
    expect(nextFirstPrompt(typed, notice, at(1))).toBeNull();
    expect(nextFirstPrompt(typed, "fix the login redirect", at(1))).toEqual({ firstPrompt: "fix the login redirect", firstPromptAt: at(1) });
    expect(nextFirstPrompt({ firstPrompt: "Login work" }, "fix the login redirect", at(1))).toBeNull();
    expect(promptPreview("```\nnpm test\n```")).toBe("``` npm test ```");
  });

  it("does not name the session when it is only a paste, however long its tag is", () => {
    const paste = `<pasted_content file="${"a very long name ".repeat(20)}">TypeError: x is not a function</pasted_content>`;
    const first = nextFirstPrompt({}, paste, at(1))!;
    expect(first.firstPrompt).toMatch(/^<pasted_content file="a very long/);
    expect(sessionTitle(session(first))).toBeUndefined();
    expect(titleFromPrompt(first, "fix the login redirect", at(2))?.title).toBe("fix the login redirect");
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

  it("goes by the time of a prompt, not by how that time is written", () => {
    const named = { title: "add a cart page", titleAt: "2026-12-19T10:00:00+02:00" };
    expect(titleFromPrompt(named, "fix the login redirect", "2026-12-19T09:00:00Z")).toBeNull();
    expect(titleFromPrompt(named, "fix the login redirect", "2026-12-19T07:00:00Z")?.title).toBe("fix the login redirect");
    expect(titleFromPrompt(named, "fix the login redirect", "yesterday")).toBeNull();
  });

  it("gives way to any prompt with a time when its own time cannot be read, unless it is the agent's own title", () => {
    const valid = "2026-12-19T10:00:00.000Z";
    const prompted = { title: "add a cart page", titleAt: "yesterday", firstPrompt: "add a cart page", firstPromptAt: "yesterday" };
    expect(takeFromPrompt(prompted, "fix the login redirect", "today")).toEqual({});
    expect(takeFromPrompt(prompted, "fix the login redirect", valid)).toEqual({
      title: "fix the login redirect", titleAt: valid, firstPrompt: "fix the login redirect", firstPromptAt: valid,
    });
    expect(takeFromPrompt({ title: "Cart work", firstPrompt: "Cart work" }, "fix the login redirect", valid)).toEqual({});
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
    expect(sessionTitle(session({ firstPrompt: 42 as never }))).toBeUndefined();
    expect(sessionTitle(session())).toBeUndefined();
  });

  it("is not taken from a summary that was written before something was forgotten", () => {
    const row = session({ title: "add a cart page", titleAt: "2026-12-19T10:03:00.000Z", forgottenAt: "2026-12-19T12:00:00.000Z" });
    const summary = (createdAt?: string) => ({ title: "Call with Ada", createdAt }) as SessionSummary;
    for (const before of [undefined, "a while ago", "2026-12-19T11:00:00.000Z", row.forgottenAt]) {
      expect(sessionTitle(row, summary(before)), before).toBe("add a cart page");
    }
    expect(sessionTitle(row, summary("2026-12-19T13:30:00.000+01:00"))).toBe("Call with Ada");
    expect(sessionTitle({ ...row, forgottenAt: undefined }, summary())).toBe("Call with Ada");
    expect(sessionTitle({ ...row, titleAt: undefined }, summary())).toBe("add a cart page");
  });
});

const observation = (over: Partial<CompressedObservation>): CompressedObservation =>
  ({ id: "o", sessionId: "s1", timestamp: "2026-12-19T10:00:00.000Z", type: "other", title: "Bash", facts: [], narrative: "", concepts: [], files: [], importance: 5, ...over });
const prompt = (text: string, timestamp: string): CompressedObservation =>
  observation({ id: timestamp, title: "prompt_submit", type: "conversation", narrative: text, timestamp });
const edit = (id: string, file: string): CompressedObservation => observation({ id, type: "file_edit", files: [file] });
const renamed = (name: string, timestamp: string): CompressedObservation => observation({
  id: name, timestamp, title: "session_updated",
  source: { hookType: "session_updated" as never, originalBytes: 1, truncated: false, payload: { title: name } },
});
// What a failed compression left behind up to 0.9.30.
const raw = (hookType: string, data: { prompt?: string; title?: string }, timestamp: string): RawObservation =>
  ({ id: timestamp, sessionId: "s1", timestamp, hookType: hookType as never, userPrompt: data.prompt, raw: data });

async function store(rows: Record<string, (CompressedObservation | RawObservation)[]>, over: Partial<Session> = {}): Promise<StateKV> {
  const kv = mockKV() as unknown as StateKV;
  for (const [id, observations] of Object.entries(rows)) {
    await kv.set(KV.sessions, id, session({ id, observationCount: observations.length, firstPrompt: "<task-notification> <task-id>b9</task-id>", ...over }));
    for (const row of observations) await kv.set(KV.observations(id), row.id, row);
  }
  return kv;
}

describe("sessions recorded before titles existed", () => {
  const at = (minute: number): string => `2026-12-19T10:0${minute}:00.000Z`;
  const read = (kv: StateKV, id = "s1") => kv.get<Session>(KV.sessions, id);

  it("get a name from their prompts, or from the files they edited, once per store", async () => {
    const kv = await store({
      prompts: [prompt("status?", "2026-12-19T10:00:00.000Z"), { ...prompt("fix the login redirect", "2026-12-19T10:02:00.000Z"), confidence: 0.8 }],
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

  it("keep the name of their first prompt when a full session has dropped it", async () => {
    const later = prompt("pull the latest main", "2026-12-19T12:00:00.000Z");
    const kv = await store({ dropped: [later], kept: [prompt("add a cart page\n\nLog:\nline one", "2026-12-19T10:00:00.000Z"), later] });
    await kv.update(KV.sessions, "dropped", [{ type: "set", path: "firstPrompt", value: "fix the login redirect" }]);
    await kv.update(KV.sessions, "kept", [{ type: "set", path: "firstPrompt", value: "add a cart page Log: line one" }]);
    await nameOlderSessions(kv);
    expect((await kv.get<Session>(KV.sessions, "dropped"))?.title).toBe("fix the login redirect");
    expect((await kv.get<Session>(KV.sessions, "kept"))?.title).toBe("add a cart page");
  });

  it("are named after the prompt itself when the first prompt was kept with its tags, and keep that text", async () => {
    const sent = "<user_query>\nfix the login redirect\nthen write a test for it\n</user_query>";
    const firstPrompt = "<user_query> fix the login redirect then write a test for it </user_query>";
    for (const row of [prompt(sent, at(1)), raw("prompt_submit", { prompt: sent }, at(1))]) {
      const kv = await store({ s1: [row] }, { firstPrompt });
      await nameOlderSessions(kv);
      expect(await read(kv)).toMatchObject({ title: "fix the login redirect", titleAt: at(1), firstPrompt });
      expect(await read(kv)).not.toHaveProperty("firstPromptAt");
    }
  });

  it("keep the name that the agent gave them, from its last event or else from the start", async () => {
    const asked = prompt("have a look at the thing we discussed", at(1));
    const kv = await store({
      event: [asked, renamed("Cart tax", at(4)), observation({ id: "tool", timestamp: "yesterday" }), renamed("Cart", at(3)), renamed("New session - 2026-12-19T10:00:00.000Z", at(5))],
      raw: [asked, raw("session_updated", { title: "Cart tax" }, at(4))],
    });
    await kv.set(KV.sessions, "start", session({ id: "start", firstPrompt: "Cart tax", summary: "Cart tax" }));
    await kv.set(KV.observations("start"), asked.id, asked);
    expect(await nameOlderSessions(kv)).toBe(3);
    for (const id of ["event", "raw", "start"]) {
      expect((await read(kv, id))?.title, id).toBe("Cart tax");
      expect((await read(kv, id))?.titleAt, id).toBeUndefined();
    }
  });

  it("list edited files without ids, within the length of a title, and by folder when they share a name", async () => {
    const named = async (...files: string[]): Promise<string | undefined> => {
      const kv = await store({ s1: files.map((file, i) => edit(String(i), file)) });
      await nameSession(kv, "s1");
      return (await read(kv))?.fallbackTitle;
    };
    expect(await named("/tmp/tasks/019a2b3c-4d5e-7f80-9a1b-2c3d4e5f6a7b.output")).toBe("Edited ….output");
    expect(await named(`/src/${"quarterly-report-".repeat(12)}.md`)).toMatch(/^Edited quarterly-report-.{40,61}…$/);
    expect(await named("/src/cart/index.ts", "C:\\shop\\tax\\index.ts")).toBe("Edited cart/index.ts and tax/index.ts");
    expect(await named("/src/cart/index.ts", "/src/total.ts", "/src/tax/index.ts", "src/total.ts")).toBe("Edited cart/index.ts, src/total.ts and 1 more file");
  });

  it("list only files that are text, whatever an import brought", async () => {
    for (const [files, expected] of [[[null, { path: "/a/b.ts" }, 7, "/", "", "/a/cart.ts"], "Edited cart.ts"], ["src/cart.ts", undefined], [{ 0: "/a/cart.ts" }, undefined]] as const) {
      const odd = observation({ id: "odd", type: "file_edit", files: files as never });
      const kv = await store({ s1: [odd, prompt("status?", at(1))] });
      await nameSession(kv, "s1");
      expect((await read(kv))?.fallbackTitle, JSON.stringify(files)).toBe(expected);
    }
  });

  it("get their names although one of them cannot be read", async () => {
    const kv = await store({ newest: [prompt("add a cart page", at(1))], broken: [prompt("pull the latest main", at(1))], oldest: [prompt("fix the login redirect", at(1))] });
    const list = kv.list.bind(kv);
    kv.list = async <T>(scope: string): Promise<T[]> => {
      if (scope === KV.observations("broken")) throw new Error("the response is too large");
      return list<T>(scope);
    };
    expect(await nameOlderSessions(kv)).toBe(2);
    expect((await read(kv, "oldest"))?.title).toBe("fix the login redirect");
    expect((await read(kv, "broken"))?.title).toBeUndefined();
  });

  it("take no name from a prompt that is forgotten while they wait for it", async () => {
    const at = "2026-12-19T10:00:00.000Z";
    const kv = await store({ s1: [prompt("call Ada on 555-0100", at)] });
    let naming: Promise<boolean> | undefined;
    await withKeyedLock("obs:s1", async () => {
      naming = nameSession(kv, "s1");
      await kv.delete(KV.observations("s1"), at);
    });
    expect(await naming).toBe(false);
    expect((await kv.get<Session>(KV.sessions, "s1"))?.title).toBeUndefined();
  });
});

describe("a session after one of its observations is forgotten", () => {
  const at = (minute: number): string => `2026-12-19T10:0${minute}:00.000Z`;
  const read = (kv: StateKV) => kv.get<Session>(KV.sessions, "s1");

  function forget(kv: StateKV, observationId: string): Promise<unknown> {
    const sdk = mockSdk();
    registerRememberFunction(sdk as never, kv);
    return sdk.trigger("mem::forget", { sessionId: "s1", observationIds: [observationId] });
  }

  it("shows nothing of the forgotten prompt, and the next one instead", async () => {
    const secret = "call Ada on 555-0100";
    const kv = await store({ s1: [prompt(secret, at(0)), prompt("add a cart page", at(2))] }, { title: secret, titleAt: at(0), firstPrompt: secret, firstPromptAt: at(0) });
    expect(await forget(kv, at(0))).toMatchObject({ success: true, deleted: 1 });
    expect(await read(kv)).toMatchObject({ title: "add a cart page", titleAt: at(2), firstPrompt: "add a cart page", firstPromptAt: at(2) });
    await forget(kv, at(2));
    expect(JSON.stringify(await read(kv))).not.toMatch(/Ada|cart/);
    expect((await read(kv))?.firstPromptAt).toBeUndefined();
    expect(sessionTitle((await read(kv))!)).toBeUndefined();
  });

  it("shows nothing of a prompt whose stored copy ends before the words that named the session", async () => {
    const kv = mockKV() as unknown as StateKV;
    const sdk = mockSdk();
    registerObserveFunction(sdk as never, kv);
    registerRememberFunction(sdk as never, kv);
    const { observationId } = await sdk.trigger("mem::observe", {
      sessionId: "s1", project: "app", cwd: "/src/app", hookType: "prompt_submit", timestamp: at(0),
      data: { prompt: `<pasted_content id="a1">\n${"one more line of the build log\n".repeat(800)}</pasted_content id="a1">\ncall Ada on 555-0100` },
    }) as { observationId: string };
    expect(JSON.stringify(await kv.list(KV.observations("s1")))).not.toContain("Ada");
    expect(await read(kv)).toMatchObject({ title: "call Ada on 555-0100", titleAt: at(0), firstPrompt: "call Ada on 555-0100", firstPromptAt: at(0) });
    expect(await sdk.trigger("mem::forget", { sessionId: "s1", observationIds: [observationId] })).toMatchObject({ success: true, deleted: 1 });
    expect(JSON.stringify(await read(kv))).not.toContain("Ada");
  });

  const cut = (userPrompt?: string) => observation({
    id: at(0), timestamp: at(0), type: "conversation", title: "prompt_submit",
    source: { hookType: "prompt_submit", originalBytes: 20_000, truncated: true, userPrompt },
  });
  const rewritten = (over: Partial<CompressedObservation> = {}) => observation({
    id: at(0), timestamp: at(0), type: "task", title: "Ask for a call", narrative: "Somebody wants a call.", facts: ["A call is needed"], ...over,
  });

  it("goes by the time of a prompt whose text was not stored", async () => {
    const words = { title: "call Ada on 555-0100", titleAt: at(0), firstPrompt: "call Ada on 555-0100", firstPromptAt: at(0) };
    for (const row of [cut(), rewritten()]) {
      const kv = await store({ s1: [row, prompt("add a cart page", at(2))] }, words);
      await forget(kv, at(2));
      expect(await read(kv)).toMatchObject(words);
      await forget(kv, at(0));
      expect(JSON.stringify(await read(kv))).not.toContain("Ada");
    }
  });

  it.each([
    ["as it was sent", (sent: string) => prompt(sent, at(0))],
    ["as a raw row", (sent: string) => raw("prompt_submit", { prompt: sent }, at(0))],
    ["cut after a few letters", (sent: string) => cut(sent.slice(0, 16))],
    ["cut inside a long gap", (sent: string) => prompt(`${sent.replace(/\n.*/, " ".repeat(350))}…`, at(0))],
    ["in the words of an LLM", () => rewritten()],
    ["in other words without a fact", () => rewritten({ type: "conversation", facts: [] })],
    ["in other words and as another type, without a fact", () => rewritten({ facts: [], confidence: 0.45 })],
  ])("shows nothing of the first prompt of an older session that was stored %s", async (_, row) => {
    const sent = "[Image #1] call Ada about her salary\nher number is 555-0100";
    const kv = await store({ s1: [row(sent), prompt("add a cart page", at(2))] }, { startedAt: "2026-12-19T09:59:59.000Z", firstPrompt: sent.replace("\n", " ") });
    await nameSession(kv, "s1");
    expect((await read(kv))?.title).toContain("call Ada about her salary");
    expect(await forget(kv, at(0))).toMatchObject({ success: true, deleted: 1 });
    expect(JSON.stringify(await read(kv))).not.toMatch(/Ada|555-/);
    expect(await read(kv)).toMatchObject({ title: "add a cart page", firstPrompt: "add a cart page" });
  });

  it("shows nothing of a first prompt that was redacted only in its observation", async () => {
    const key = "abcdefghij0123456789";
    const asked = `call Ada on 555-0100 with api_key="${key}" and tell her`;
    const long = `call Ada on 555-0100 ${"and go through the cart with her ".repeat(5)} api_key="${key}"`;
    const source = (userPrompt: string) => ({ hookType: "prompt_submit" as const, originalBytes: 100, truncated: false, userPrompt });
    const redacted = (sent: string) => sent.replace(`api_key="${key}"`, "[REDACTED_SECRET]");
    for (const sent of [asked, long, `<task-notification> Ada left api_key="${key}"`]) {
      const plain = { ...prompt(sent, at(0)), source: source(redacted(sent)) };
      for (const row of [plain, rewritten({ source: source(redacted(sent)) })]) {
        for (const isNamed of [true, false]) {
          const kv = await store({ s1: [row, prompt("add a cart page", at(2))] }, { startedAt: "2026-12-19T09:59:59.000Z", firstPrompt: sent.slice(0, 200) });
          if (isNamed) await nameSession(kv, "s1");
          expect(await forget(kv, at(0))).toMatchObject({ success: true, deleted: 1 });
          expect(JSON.stringify(await read(kv))).not.toMatch(/Ada|abcdefghij/);
          expect((await read(kv))?.firstPrompt).toBe("add a cart page");
        }
      }
    }
  });

  it("shows nothing of a first prompt that was kept with other tags than its observation", async () => {
    const note = "<ide_opened_file>The user opened the file /src/cart.ts in the IDE.</ide_opened_file>";
    const kv = await store({ s1: [prompt(`[Image #1] ${note}\ncall Ada on 555-0100`, at(0)), prompt("add a cart page", at(2))] }, { firstPrompt: `${note} call Ada on 555-0100` });
    await forget(kv, at(0));
    expect(JSON.stringify(await read(kv))).not.toContain("Ada");
  });

  it("loses a title that an earlier version made from the forgotten first prompt in another way", async () => {
    const startedAt = "2026-12-19T09:59:59.000Z";
    const kv = await store({ s1: [prompt("call Ada on 555-0100 about order 123456789012345678\nand tell her", at(0)), prompt("add a cart page", at(2))] },
      { startedAt, title: "call Ada on 555-0100 about order 123456789012345678", titleAt: startedAt, firstPrompt: "call Ada on 555-0100 about order 123456789012345678 and tell her" });
    await forget(kv, at(0));
    expect(await read(kv)).toMatchObject({ title: "add a cart page", firstPrompt: "add a cart page" });
    const own = { startedAt: undefined, title: "Cart tax", firstPrompt: "call Ada on 555-0100" };
    const named = await store({ s1: [prompt("call Ada on 555-0100", at(0))] }, own);
    await forget(named, at(0));
    expect(await read(named)).toMatchObject({ title: "Cart tax" });
    expect((await read(named))?.firstPrompt).toBeUndefined();
  });

  it("keeps the text of an older session that cannot have come from the forgotten observation", async () => {
    const words = { title: "fix the login redirect", titleAt: "2026-12-19T09:00:00.000Z", firstPrompt: "fix the login redirect" };
    const tool = rewritten({ origin: { channel: "tool", capturedAt: at(0) } });
    for (const row of [tool, prompt("pull the latest main", at(0)), observation({ id: at(0) })]) {
      const kv = await store({ s1: [row] }, words);
      await forget(kv, at(0));
      expect(await read(kv)).toMatchObject(words);
    }
  });

  it("lists only the edited files that are left, also when an LLM rewrote the edit after it named the session", async () => {
    for (const row of [edit("1", "/a/salaries.ts"), rewritten({ id: "1", files: ["/a/salaries.ts"] }), rewritten({ id: "1", type: "file_edit" }), rewritten({ id: "1", facts: [], confidence: 0.6 })]) {
      const kv = await store({ s1: [row, edit("2", "/a/cart.ts")] }, { fallbackTitle: "Edited salaries.ts and cart.ts" });
      await forget(kv, "1");
      expect((await read(kv))?.fallbackTitle).toBe("Edited cart.ts");
      await forget(kv, "2");
      expect((await read(kv))?.fallbackTitle).toBeUndefined();
    }
  });

  it("loses a forgotten text even when the rest of it cannot be read or its row has no id", async () => {
    const secret = "call Ada on 555-0100";
    const words = { title: secret, titleAt: at(0), firstPrompt: secret, firstPromptAt: at(0) };
    const large = await store({ s1: [prompt(secret, at(0)), prompt("add a cart page", at(2))] }, words);
    large.list = async () => { throw new Error("the response is too large"); };
    const odd = await store({ s1: [prompt(secret, at(0)), raw("prompt_submit", { prompt: [{ type: "text", text: "status?" }] as never }, at(1))] }, words);
    const unnamed = await store({ s1: [prompt(secret, at(0))] }, { ...words, id: undefined });
    const strange = await store({ s1: [prompt(secret, at(0))] }, { ...words, firstPrompt: { text: "from another tool" } as never, firstPromptAt: undefined });
    for (const kv of [large, odd, unnamed, strange]) {
      expect(await forget(kv, at(0))).toMatchObject({ success: true, deleted: 1 });
      expect(JSON.stringify(await read(kv))).not.toContain("Ada");
    }
  });

  it("does not take a forgotten title back from the first prompt", async () => {
    const kv = await store({ s1: [prompt("call Ada on 555-0100. Her key is [REDACTED_SECRET]", at(0)), prompt("add a cart page", at(2))] }, { firstPrompt: "call Ada on 555-0100. Her key is 1234" });
    await nameSession(kv, "s1");
    expect((await read(kv))?.title).toBe("call Ada on 555-0100");
    await forget(kv, at(0));
    expect(JSON.stringify(await read(kv))).not.toContain("Ada");
  });

  it("takes the time of its first prompt along when that names it again", async () => {
    const kv = await store({ s1: [renamed("Cart tax", at(3)), cut("<pasted_content>one more line")] }, { startedAt: "2026-12-19T09:59:59.000Z", title: "Cart tax", firstPrompt: "add a cart page", firstPromptAt: at(0) });
    await forget(kv, "Cart tax");
    expect(await read(kv)).toMatchObject({ title: "add a cart page", titleAt: at(0), firstPrompt: "add a cart page", firstPromptAt: at(0) });
  });

  describe("when the delete reports an error", () => {
    const words = { title: "call Ada on 555-0100", titleAt: at(0), firstPrompt: "call Ada on 555-0100", firstPromptAt: at(0) };

    async function failing(fail: (kv: StateKV, remove: () => Promise<void>) => Promise<void>) {
      const kv = await store({ s1: [prompt("call Ada on 555-0100", at(0)), prompt("add a cart page", at(2))] }, words);
      const remove = kv.delete.bind(kv);
      kv.delete = async (scope: string, key: string) => {
        if (scope !== KV.observations("s1")) return remove(scope, key);
        await fail(kv, () => remove(scope, key));
        throw new Error("the store did not answer");
      };
      const result = await forget(kv, at(0));
      kv.delete = remove;
      return { kv, result };
    }

    it("keeps its text while the observation is still there, and loses it with the next try", async () => {
      const { kv, result } = await failing(async () => {});
      expect(result).toMatchObject({ success: false, deleted: 0, failed: 1 });
      expect(await read(kv)).toMatchObject(words);
      expect((await read(kv))?.forgottenAt).toBeUndefined();
      expect(await forget(kv, at(0))).toMatchObject({ success: true, deleted: 1 });
      expect(await read(kv)).toMatchObject({ title: "add a cart page", titleAt: at(2) });
    });

    it("keeps its text when only the reply to the change of the session got lost", async () => {
      const kv = await store({ s1: [prompt("call Ada on 555-0100", at(0)), prompt("add a cart page", at(2))] }, words);
      const update = kv.update.bind(kv);
      let isLost = true;
      kv.update = async <T>(scope: string, key: string, ops: Parameters<typeof update>[2]): Promise<T> => {
        const result = await update<T>(scope, key, ops);
        if (isLost && scope === KV.sessions) {
          isLost = false;
          throw new Error("the store did not answer");
        }
        return result;
      };
      expect(await forget(kv, at(0))).toMatchObject({ success: false, deleted: 0, failed: 1 });
      expect(await kv.get(KV.observations("s1"), at(0))).not.toBeNull();
      expect(await read(kv)).toMatchObject(words);
      expect((await read(kv))?.forgottenAt).toBeUndefined();
      expect(await forget(kv, at(0))).toMatchObject({ success: true, deleted: 1 });
      expect(JSON.stringify(await read(kv))).not.toContain("Ada");
    });

    it("does not bring the text back when the observation is gone", async () => {
      const { kv, result } = await failing((_, remove) => remove());
      expect(result).toMatchObject({ success: true, deleted: 1 });
      expect(JSON.stringify(await read(kv))).not.toContain("Ada");
    });

    it("does not bring the text back when nobody can tell", async () => {
      const { kv, result } = await failing(async (broken) => {
        const get = broken.get.bind(broken);
        broken.get = (async (scope: string, key: string) => {
          if (scope === KV.observations("s1")) throw new Error("the store did not answer");
          return get(scope, key);
        }) as typeof broken.get;
      });
      expect(result).toMatchObject({ success: false, deleted: 0, failed: 1 });
      expect(JSON.stringify(await read(kv))).not.toContain("Ada");
    });
  });

  it("loses a name the agent gave it in the forgotten event, but none that came from elsewhere", async () => {
    const agent = await store({ s1: [renamed("Call Ada", at(4)), renamed("Cart tax", at(3)), renamed("Cart", at(1)), prompt("add a cart page", at(2))] }, { title: "Call Ada" });
    await forget(agent, "Call Ada");
    expect(await read(agent)).toMatchObject({ title: "Cart tax" });
    expect((await read(agent))?.titleAt).toBeUndefined();
    await forget(agent, "Cart tax");
    await forget(agent, "Cart");
    expect(await read(agent)).toMatchObject({ title: "add a cart page", titleAt: at(2) });

    const dropped = { title: "fix the login redirect", titleAt: at(0), firstPrompt: "fix the login redirect" };
    const kept = await store({ s1: [observation({ id: "tool" }), prompt("pull the latest main", at(5))] }, dropped);
    await forget(kept, "tool");
    await forget(kept, at(5));
    expect(await read(kept)).toMatchObject(dropped);
  });

  it("loses a name whose event no longer holds it", async () => {
    const event = observation({ id: "event", title: "session_updated", narrative: '{"title":"Call Ada"}' });
    const kv = await store({ s1: [event, prompt("add a cart page", at(2))] }, { title: "Call Ada" });
    await forget(kv, "event");
    expect(await read(kv)).toMatchObject({ title: "add a cart page", titleAt: at(2) });
  });

  it("keeps the title that the agent sent at the start, unless the forgotten prompt says the same", async () => {
    const start = { title: "call Ada about her salary", summary: "call Ada about her salary", firstPrompt: "call Ada about her salary" };
    const kv = await store({ s1: [cut("<pasted_content>one more line"), prompt("pull the latest main", at(1)), prompt("call Ada about her salary", at(2))] }, start);
    await forget(kv, at(0));
    expect(await read(kv)).toMatchObject(start);
    await forget(kv, at(1));
    expect(await read(kv)).toMatchObject(start);
    await forget(kv, at(2));
    expect(JSON.stringify(await read(kv))).not.toContain("Ada");
  });

  it("is not listed or found under a summary from before, until a newer one is written", async () => {
    const kv = await store({ s1: [observation({ id: "tool" }), prompt("add a cart page", at(2))] }, { title: "add a cart page", titleAt: at(2) });
    const sdk = mockSdk();
    registerApiTriggers(sdk as never, kv);
    const titles = async (q?: string) => {
      const { body } = await sdk.trigger("api::sessions", { headers: {}, query_params: q ? { q } : {} }) as { body: { sessions: Session[] } };
      return body.sessions.map((row) => row.title);
    };
    const summarize = (title: string) => kv.set(KV.summaries, "s1", { sessionId: "s1", title, createdAt: new Date().toISOString() });
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-19T11:00:00.000Z") });
    try {
      await summarize("Call with Ada");
      expect(await titles("with ada")).toEqual(["Call with Ada"]);
      vi.setSystemTime(new Date("2026-12-19T11:05:00.000Z"));
      await forget(kv, "tool");
      expect((await read(kv))?.forgottenAt).toBe("2026-12-19T11:05:00.000Z");
      expect(await titles()).toEqual(["add a cart page"]);
      expect(await titles("with ada")).toEqual([]);
      vi.setSystemTime(new Date("2026-12-19T11:10:00.000Z"));
      await summarize("Cart page added");
      expect(await titles("page added")).toEqual(["Cart page added"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not come back when it stops while somebody forgets all of it, or later", async () => {
    const sdk = mockSdk({ looseTrigger: true });
    const kv = await store({ s1: [prompt("fix the login redirect", at(0))] });
    // Slow enough that one could write what it read before the other deleted it.
    const list = kv.list.bind(kv);
    kv.list = async <T>(scope: string): Promise<T[]> => {
      const rows = await list<T>(scope);
      await new Promise((resolve) => setTimeout(resolve, 5));
      return rows;
    };
    registerRememberFunction(sdk as never, kv);
    registerEventTriggers(sdk as never, kv);
    const forgetAll = () => sdk.trigger("mem::forget", { sessionId: "s1" });
    const stop = () => sdk.trigger("event::session::stopped", { sessionId: "s1" });
    await Promise.all([stop(), forgetAll(), stop()]);
    await kv.set(KV.observations("s1"), at(1), prompt("add a cart page", at(1)));
    await stop();
    expect(await forget(kv, at(1))).toMatchObject({ success: true, deleted: 1 });
    expect(await read(kv)).toBeNull();
  });
});
