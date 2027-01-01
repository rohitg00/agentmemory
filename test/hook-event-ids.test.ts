import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mockKV, mockSdk } from "./helpers/mocks.js";
import { KV } from "../src/state/schema.js";
import { codexEvent } from "../src/capture/event-id.js";
import { safeSessionId } from "../src/utils/utf16.js";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const HOOKS_DIR = join(import.meta.dirname, "..", "plugin", "scripts");
const SESSION = "ses_hook_ids";

const turn = {
  session_id: SESSION,
  prompt_id: "6f1c2a4e-0b7d-4c22-9e83-5a4b3c2d1e0f",
  transcript_path: `/home/u/.claude/projects/p/${SESSION}.jsonl`,
  cwd: "/work/hook-ids",
};

function subagentStop(agentId: string, message: string, extra: Record<string, unknown> = {}) {
  return {
    ...turn,
    hook_event_name: "SubagentStop",
    stop_hook_active: false,
    agent_id: agentId,
    agent_type: "Explore",
    agent_transcript_path: `/home/u/.claude/projects/p/${SESSION}/subagents/agent-${agentId}.jsonl`,
    last_assistant_message: message,
    ...extra,
  };
}

function subagentStart(agentId: string) {
  return { ...turn, hook_event_name: "SubagentStart", agent_id: agentId, agent_type: "Explore" };
}

function taskCompleted(taskId: string, subject: string) {
  return { ...turn, hook_event_name: "TaskCompleted", task_id: taskId, task_subject: subject };
}

function permissionPrompt(message: string) {
  return { ...turn, hook_event_name: "Notification", notification_type: "permission_prompt", title: "Permission needed", message };
}

describe("hook event ids for distinct events under one prompt", () => {
  let server: Server;
  let received: Array<Record<string, unknown>>;
  let env: Record<string, string>;

  beforeAll(async () => {
    received = [];
    server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        try {
          received.push(JSON.parse(raw));
        } catch {}
        res.writeHead(201, { "content-type": "application/json" });
        const event = received.at(-1);
        const eventId = event?.hookType === "stop"
          ? codexEvent(String(event.project).trim(), String(event.sessionId).trim(), "stop", event.data as Record<string, unknown>)?.eventId
          : event?.eventId;
        res.end(JSON.stringify({ status: "accepted", eventId }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const home = mkdtempSync(join(tmpdir(), "am-hook-ids-"));
    env = {
      PATH: process.env["PATH"] ?? "",
      HOME: home,
      USERPROFILE: home,
      AGENTMEMORY_URL: `http://127.0.0.1:${port}`,
      AGENTMEMORY_CAPTURE_SPOOL_DIR: join(home, "spool"),
    };
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(env.HOME!, { recursive: true, force: true });
  });

  async function send(script: string, payload: Record<string, unknown>, childEnv = env): Promise<Record<string, unknown>> {
    const before = received.length;
    await new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, [join(HOOKS_DIR, script)], { env: childEnv, stdio: ["pipe", "ignore", "ignore"] });
      child.on("error", reject);
      child.on("close", () => resolve());
      child.stdin.end(JSON.stringify(payload));
    });
    expect(received).toHaveLength(before + (script === "stop.mjs" ? 2 : 1));
    return received[before]!;
  }

  function sendCodex(script: string, payload: Record<string, unknown>) {
    return send(script, payload, { ...env, AGENTMEMORY_CODEX_TURNS: "true" });
  }

  it("gives two subagents that stop in the same prompt different ids", async () => {
    const a = await send("subagent-stop.mjs", subagentStop("a1c4e7f0b2d5a8c13", "Done"));
    const b = await send("subagent-stop.mjs", subagentStop("b9d2f5a8c1e4b7d06", "Done"));
    expect(a.eventId).not.toBe(b.eventId);
  });

  it.each(["post-tool-use.mjs", "post-tool-failure.mjs"])("%s preserves the executing subagent without inventing one for other calls", async (script) => {
    const payload = {
      ...turn, tool_use_id: "toolu_subagent", tool_name: "Bash",
      tool_input: { command: "npm test" }, tool_response: "ok", error: "exit 1",
    };
    const captured = await send(script, { ...payload, agent_id: "agent-a", agent_type: "Explore" });
    expect(captured.data).toMatchObject({ agent_id: "agent-a", agent_type: "Explore" });
    expect((await send(script, { ...payload, agent_id: "agent-a", agent_type: "Explore" })).eventId)
      .toBe(captured.eventId);
    const { tool_use_id: _tool, prompt_id: _prompt, ...withoutHostId } = payload;
    const fallback = { ...withoutHostId, timestamp: "2026-11-19T00:00:00Z" };
    const a = await send(script, { ...fallback, agent_id: "agent-a" });
    const b = await send(script, { ...fallback, agent_id: "agent-b" });
    expect(a.eventId).not.toBe(b.eventId);
    for (const extra of [{}, { agent_id: 42, agent_type: { name: "Explore" } }, { agent_id: "", agent_type: "" }]) {
      const legacy = await send(script, { ...payload, ...extra });
      expect(legacy.data).not.toHaveProperty("agent_id");
      expect(legacy.data).not.toHaveProperty("agent_type");
    }
  });

  it("gives two subagents that start in the same prompt different ids", async () => {
    const a = await send("subagent-start.mjs", subagentStart("a1c4e7f0b2d5a8c13"));
    const b = await send("subagent-start.mjs", subagentStart("b9d2f5a8c1e4b7d06"));
    expect(a.eventId).not.toBe(b.eventId);
  });

  it("gives two tasks completed in the same prompt different ids", async () => {
    const a = await send("task-completed.mjs", taskCompleted("task-001", "Add the endpoint"));
    const b = await send("task-completed.mjs", taskCompleted("task-002", "Add the endpoint"));
    expect(a.eventId).not.toBe(b.eventId);
  });

  it("gives two permission prompts in the same prompt different ids", async () => {
    const a = await send("notification.mjs", permissionPrompt("Claude needs your permission to use Bash"));
    const b = await send("notification.mjs", permissionPrompt("Claude needs your permission to use Edit"));
    expect(a.eventId).not.toBe(b.eventId);
  });

  it("gives the same permission prompt from two subagents different ids", async () => {
    const message = "Claude needs your permission to use Bash";
    const a = await send("notification.mjs", { ...permissionPrompt(message), agent_id: "a1c4e7f0b2d5a8c13" });
    const b = await send("notification.mjs", { ...permissionPrompt(message), agent_id: "b9d2f5a8c1e4b7d06" });
    expect(a.eventId).not.toBe(b.eventId);
  });

  it("gives the same permission prompt in two prompts different ids", async () => {
    const message = "Claude needs your permission to use Bash";
    const a = await send("notification.mjs", permissionPrompt(message));
    const b = await send("notification.mjs", { ...permissionPrompt(message), prompt_id: "9d3e5b7a-1c2f-4e6a-8b0d-2f4a6c8e0b1d" });
    expect(a.eventId).not.toBe(b.eventId);
  });

  it("keeps permission prompts apart when the host sends no prompt id", async () => {
    const { prompt_id: _omit, ...payload } = permissionPrompt("Claude needs your permission to use Bash");
    const a = await send("notification.mjs", payload);
    const b = await send("notification.mjs", payload);
    expect(a.eventId).not.toBe(b.eventId);
  });

  it("removes private attributes before control characters are normalized in Codex prompts", async () => {
    const submit = (prompt: string) => sendCodex("prompt-submit.mjs", {
      ...turn, hook_event_name: "UserPromptSubmit", turn_id: "private", prompt,
    });
    const live = await submit('keep <private\freason="x">CANARY</private> rest');
    expect(live.data).toEqual({ turn_id: "private", prompt: "keep [REDACTED] rest" });
    expect(live.eventId).toEqual((await submit("keep [REDACTED] rest")).eventId);
  });

  // Send the canonical spelling once per group, then check every variant
  // against that real hook delivery and its content-addressed event ID.
  it.each([
    {
      expected: 'show [REDACTED] ok',
      prompts: [
        'show <private reason=x<y>CANARY</private> ok',
        'show <private>5" display, print("</private>") CANARY</private> ok',
        'show <private>"mixed code: "</private>"token CANARY <private>nested</private> hidden</private> ok',
        `show <private>"data"</private>"CANARY and '<private a=demo' when a > b</private> ok`,
        'show <private>say "here "</private>" CANARY and "<private a=demo" when a > b</private> ok',
      ],
    },
    {
      expected: "show '[REDACTED]' ok",
      prompts: [
        "show '<private reason=users'-only>CANARY</private>' ok",
        "show '<private don't-share>CANARY</private>' ok",
        "show '<private reason=users.' >CANARY <private>nested</private> hidden</private>' ok",
        "show '<private reason=ops.' flag extra>CANARY</private>' ok",
        `show '<private name=ops.' > CANARY and "<private x=demo" when x>y</private>' ok`,
      ],
    },
    { expected: 'show "[REDACTED]" ok', prompts: ['show "<private reason=team."-only>CANARY</private>" ok'] },
    { expected: 'show [REDACTED]"public"', prompts: ['show <private>"CANARY"</private>"public"'] },
    { expected: 'show "<private reason=test" when x > y', prompts: ['show "<private reason=test" when x > y'] },
    { expected: 'show [REDACTED]"?" ok', prompts: ['show <private>"!"</private>"?" ok'] },
    {
      expected: 'show [REDACTED]"visible" and "</private>" ok',
      prompts: [
        'show <private>"CANARY"</private>"visible" and "</private>" ok',
      ],
    },
    {
      expected: 'show "<private flag=value" then set x=1 and test x > y',
      prompts: [
        'show "<private flag=value" then set x=1 and test x > y',
      ],
    },
    {
      expected: `show '[REDACTED]"visible"' ok`,
      prompts: [
        `show '<private reason=ops.' >"CANARY"</private>"visible"' ok`,
        `show '<private reason=ops.' flag=ok>"CANARY"</private>"visible"' ok`,
      ],
    },
    {
      expected: "show '[REDACTED]",
      prompts: [
        `show '<private reason=ops.' >CANARY "</private>" tail`,
        `show '<private reason=ops.' > CANARY "</private>" tail`,
        `show '<private reason=ops.' other=ok > CANARY "</private>" tail`,
        `show '<private reason=ops.' > CANARY <private>nested</private> "</private>" tail`,
      ],
    },
    { expected: 'show [REDACTED]"<b>public</b>" ok', prompts: ['show <private>"CANARY"</private>"<b>public</b>" ok'] },
    {
      expected: 'show "<private flag=value", then set x=1 and test x > y',
      prompts: [
        'show "<private flag=value", then set x=1 and test x > y',
      ],
    },
    {
      expected: `show [REDACTED]"visible" and '[REDACTED]' ok`,
      prompts: [
        `show <private>"CANARY"</private>"visible" and '<private reason=ops.' flag=ok>CANARY</private>' ok`,
      ],
    },
    {
      expected: 'show [REDACTED]"<a href="foo">text</a>" ok',
      prompts: [
        'show <private>"CANARY"</private>"<a href="foo">text</a>" ok',
      ],
    },
    {
      expected: `show [REDACTED]"<b id="b">public</b>" and '[REDACTED]' ok`,
      prompts: [
        `show <private>"CANARY"</private>"<b id="b">public</b>" and '<private name=ops.' other=ok >CANARY</private>' ok`,
      ],
    },
    {
      expected: `show "<private x=demo" when a > b and '[REDACTED]' ok`,
      prompts: [
        `show "<private x=demo" when a > b and '<private reason=ops.' > CANARY</private>' ok`,
      ],
    },
    {
      expected: `show "<private x=demo" when a > b and '[REDACTED] ok`,
      prompts: [
        `show "<private x=demo" when a > b and '<private reason=ops.' > CANARY</private> ok`,
      ],
    },
    {
      expected: `show [REDACTED]"PUBLIC" then '[REDACTED] ok`,
      prompts: [
        `show <private>"data"</private>"PUBLIC" then '<private name=ops.' more=1 > CANARY</private> ok`,
        `show <private>"data"</private>"PUBLIC" then '<private name=ops.' flag extra>CANARY</private> ok`,
      ],
    },
    {
      expected: 'show [REDACTED]" ok',
      prompts: [
        'show <private>say "x "</private>" CANARY "<private note=demo" when x > y</private>" ok',
        'show <private>say "x "</private>" CANARY" with "<private note=demo" when x > y</private>" ok',
      ],
    },
    {
      expected: 'Summarize "[REDACTED]',
      prompts: [
        'Summarize "<private>show "literal </private>" CANARY',
        'Summarize "<private>The customer said "no "</private>" in the first report.',
      ],
    },
    {
      expected: "keep [REDACTED]",
      prompts: [
        'keep <private note="C:\\tmp\\"> </private> CANARY "flag>hidden"',
        "keep <private label='\\\\host\\share\\'>example </private> CANARY",
        'keep <private path="C:\\tmp\\"> </private> CANARY "flag',
      ],
    },
    {
      expected: "[REDACTED] public",
      prompts: [
        '<private note="C:\\tmp\\"></private> CANARY" <private>hidden</private></private> public',
        '<private path="C:\\tmp\\">example</private> CANARY" <private>hidden</private></private> public',
        String.raw`<private note="C:\tmp\"></private> CANARY" flag>hidden</private> public`,
        String.raw`<private note='C:\tmp\'> </private> CANARY' owner=a"b>hidden</private> public`,
        String.raw`<private note="C:\tmp\"> </private> CANARY" owner=x 用户'标>hidden</private> public`,
      ],
    },
  ])("protects the packaged prompt across ambiguous quotes (%#)", async ({ expected, prompts }) => {
    const submit = (prompt: string) => sendCodex("prompt-submit.mjs", {
      ...turn, hook_event_name: "UserPromptSubmit", turn_id: "private", prompt,
    });
    const canonical = await submit(expected);
    expect(canonical.eventId).toEqual(expect.any(String));
    expect(canonical.data).toEqual({ turn_id: "private", prompt: expected });
    for (const input of prompts) {
      const live = await submit(input);
      expect(JSON.stringify(live), input).not.toContain("CANARY");
      expect(live.data, input).toEqual(canonical.data);
      expect(live.eventId, input).toEqual(canonical.eventId);
    }
  }, 30_000);

  it("keeps follow-up identities across paired code examples without exposing a private marker", async () => {
    const ids = new Set();
    for (const tail of ["alpha", "beta"]) {
      const prompt = 'Compare "<private note=demo" > 5 before <private>CANARY</private> then "</private>" in ' + tail;
      const body = await sendCodex("prompt-submit.mjs", {
        ...turn, hook_event_name: "UserPromptSubmit", turn_id: "quote-pair", prompt,
      });
      expect(body.data).toEqual({ turn_id: "quote-pair", prompt: prompt.replace("<private>CANARY</private>", "[REDACTED]") });
      expect(body.eventId).toEqual(expect.any(String));
      ids.add(body.eventId);
    }
    expect(ids.size).toBe(2);
    for (const prompt of [
      'show <private>"data"</private>"CANARY" and "<private note=demo" when x > y</private> ok',
      'show <private>"data"</private>"CANARY" and "<private note=demo" > 5</private> ok',
    ]) {
      const body = await sendCodex("prompt-submit.mjs", {
        ...turn, hook_event_name: "UserPromptSubmit", turn_id: "quote-pair", prompt,
      });
      expect(JSON.stringify(body)).not.toContain("CANARY");
      expect(body.data).toEqual({ turn_id: "quote-pair", prompt: "show [REDACTED] ok" });
    }
  });

  it("scrubs a flagged private block and keeps the preceding comparison in the published prompt", async () => {
    const prefix = 'Compare "<private name=ops." when x > 1 and "</private>" before ';
    const secret = '"<private name=user" hidden owner=ops  >CANARY "</private>" tail';
    for (const before of ["", prefix]) {
      const body = await sendCodex("prompt-submit.mjs", {
        ...turn, hook_event_name: "UserPromptSubmit", turn_id: "flags", prompt: before + secret,
      });
      expect(JSON.stringify(body)).not.toContain("CANARY");
      expect(body.data).toEqual({ turn_id: "flags", prompt: before + '"[REDACTED]' });
    }
  });

  it("keeps plausible openers out of packaged hook payloads regardless of the first body token", async () => {
    const example = 'Compare "<private note=demo" unless index > limit and "</private>" in file A. ';
    for (const [before, content] of [["", ' 5 CANARY "</private>" tail'], [example, " x CANARY"]] as const) {
      const body = await sendCodex("prompt-submit.mjs", {
        ...turn, hook_event_name: "UserPromptSubmit", turn_id: "ambiguous",
        prompt: before + "show '<private reason=ops.' >" + content,
      });
      expect(JSON.stringify(body)).not.toContain("CANARY");
      expect(body.data).toEqual({ turn_id: "ambiguous", prompt: before + "show '[REDACTED]" });
    }
  });

  const reports = ["first report.", "second report."] as const;
  const lines = ["in two lines", "in three lines"] as const;
  it.each([
    [`Summarize "<private>The customer said 'no '</private>" in the`, 'Summarize "[REDACTED]" in the', ...reports],
    ['Summarize "<private>The customer said "no"</private>" in the', 'Summarize "[REDACTED]" in the', ...reports],
    [String.raw`<private path="C:\work\">internal notes</private> summarize the`, "[REDACTED] summarize the", ...reports],
    [String.raw`<private note="C:\tmp\"> mentions <private> in docs" audit>internal notes</private>`,
      "[REDACTED]", "summarize the report", "summarize the notes"],
    ["Summarize '<private>Notes from the '90s archive</private>'", "Summarize '[REDACTED]'", ...lines],
    ["Summarize '<private>'tis the season</private>'", "Summarize '[REDACTED]'", ...lines],
    ['<private>notes with a " here</private>', "[REDACTED]", '"summarize the report"', '"summarize the notes"'],
    [String.raw`<private path="C:\work\">hidden</private> Run`, "[REDACTED] Run", '"git status > status.txt".', '"git status > changes.txt".'],
    ["<private>'42'</private>", "[REDACTED]", "'explain the number'", "'double the number'"],
  ])("keeps the public suffix in the ID after quoted private text (%#)", async (prefix, expected, first, second) => {
    const sendReport = async (suffix: string) => {
      const body = await sendCodex("prompt-submit.mjs", { ...turn, turn_id: "reports", prompt: prefix + " " + suffix });
      expect(body.data).toEqual({ turn_id: "reports", prompt: expected + " " + suffix });
      expect(body.eventId).toEqual(expect.any(String));
      return body.eventId;
    };
    expect(await sendReport(first)).not.toBe(await sendReport(second));
  });

  it("keeps JavaScript comparison thresholds distinct on the wire", async () => {
    const ids = [];
    for (const n of [10, 20, 10]) {
      const expression = 'function check() { return "<private note=demo" > ' + n + "; }";
      const body = await sendCodex("prompt-submit.mjs", {
        ...turn, hook_event_name: "UserPromptSubmit", turn_id: "threshold",
        prompt: expression + " <private>CANARY</private>",
      });
      expect(body.data).toEqual({ turn_id: "threshold", prompt: expression + " [REDACTED]" });
      expect(JSON.stringify(body)).not.toContain("CANARY");
      ids.push(body.eventId);
    }
    expect(ids[0]).toEqual(expect.any(String));
    expect(ids[0]).not.toBe(ids[1]);
    expect(ids[0]).toBe(ids[2]);
  });

  it.each([
    ["token: number", "token: boolean"],
    ["Change `token: Promise<string>`", "Change `token: Promise<number>`"],
  ])("keeps %s distinct across hook retries and transcript preview", async (first, second) => {
    const prompts = [first, second, first, second];
    const ids = [];
    for (const prompt of prompts) {
      const body = await sendCodex("prompt-submit.mjs", {
        ...turn, hook_event_name: "UserPromptSubmit", turn_id: "types", prompt,
      });
      expect(body.data).toEqual({ turn_id: "types", prompt });
      ids.push(body.eventId);
    }
    expect(ids[0]).not.toBe(ids[1]);
    expect(ids.slice(0, 2)).toEqual(ids.slice(2));
    const { reconcileTurns } = await import("../src/cli/import-conversations.js");
    const path = join(env.HOME!, "turns.jsonl");
    const from = "2026-10-01T00:00:00Z";
    writeFileSync(path, [
      { type: "session_meta", payload: { id: SESSION } },
      ...prompts.map(message => ({ type: "event_msg", timestamp: from, payload: { type: "user_message", turn_id: "types", message } })),
    ].map(row => JSON.stringify(row)).join("\n") + "\n");
    expect(await reconcileTurns({ path, session: SESSION, project: "hook-ids", from, to: "2026-10-02T00:00:00Z" }))
      .toMatchObject({ dryRun: true, candidates: 2 });
  });

  it("leaves a padded non-Codex prompt free of Codex address hints", async () => {
    const session_id = " " + SESSION + " ";
    const body = await send("prompt-submit.mjs", { ...turn, session_id, hook_event_name: "UserPromptSubmit", prompt: "note" });
    expect(body.sessionId).toBe(session_id);
    expect(body).not.toHaveProperty("legacySessionJson");
  });

  it("keeps the original address and the canonical ID on a padded Codex prompt", async () => {
    const prompt = { ...turn, hook_event_name: "UserPromptSubmit", turn_id: "padded", prompt: "follow up" };
    const original = await sendCodex("prompt-submit.mjs", prompt);
    const padded = await sendCodex("prompt-submit.mjs", { ...prompt, session_id: " " + SESSION + " ", cwd: "/work/ hook-ids " });
    expect(padded).toMatchObject({ sessionId: SESSION, project: " hook-ids ", legacySessionJson: JSON.stringify(" " + SESSION + " ") });
    expect(padded.eventId).toBe(original.eventId);
  });

  it("keeps the old address for a padded final but ends the canonical Codex session", async () => {
    const stop = { ...turn, hook_event_name: "Stop", turn_id: "padded", last_assistant_message: "done" };
    const original = await sendCodex("stop.mjs", stop);
    const padded = await sendCodex("stop.mjs", { ...stop, session_id: " " + SESSION + " ", cwd: "/work/ hook-ids " });
    expect(original.eventId).toBe(codexEvent("hook-ids", SESSION, "stop", stop)?.eventId);
    const sessionId = " " + SESSION + " ";
    const project = " hook-ids ";
    expect(padded).toMatchObject({ sessionId, project, eventId: codexEvent(project, sessionId, "stop", stop)?.eventId });
    expect(received.at(-1)).toMatchObject({ sessionId: SESSION, project: "hook-ids" });
  });

  it("binds a UTF-16 repaired turn and the stable session ID before sending", async () => {
    const submit = (session_id: string, turn_id: string) => sendCodex("prompt-submit.mjs", {
      ...turn, hook_event_name: "UserPromptSubmit", session_id, turn_id, prompt: "follow up",
    });
    const first = await submit(" s\ud800 ", "t\udc00");
    const canonical = await submit(safeSessionId("s\ud800"), "t\ufffd");
    expect(first).toMatchObject({ sessionId: canonical.sessionId, eventId: canonical.eventId, data: canonical.data });
    expect(first.legacySessionJson).toBe(JSON.stringify(" s\ud800 "));
    expect(first.sessionId).not.toBe((await submit("s\ud801", "t\udc00")).sessionId);
  });

  it("sends mask positions without disclosing credential labels or changing the prompt id", async () => {
    const prompt = (text: string) => ({ ...turn, hook_event_name: "UserPromptSubmit", turn_id: "codex", prompt: text });
    const original = await sendCodex("prompt-submit.mjs", prompt("inspect password=one then sample_token=canary"));
    const clean = "inspect [REDACTED_SECRET] then [REDACTED_SECRET]";
    expect(original.data).toEqual({ turn_id: "codex", prompt: clean, maskKinds: "bq" });
    expect(JSON.stringify(original)).not.toMatch(/sample_token|canary|\\u0000/);
    const replay = await sendCodex("prompt-submit.mjs", prompt(clean));
    expect(original.eventId).toBeTruthy();
    expect(replay.eventId).toBe(original.eventId);
    expect(replay.data).toEqual({ turn_id: "codex", prompt: clean, maskKinds: "??" });
    const bare = await sendCodex("prompt-submit.mjs", prompt("inspect password=canary"));
    expect(bare.data).toEqual({ turn_id: "codex", prompt: "inspect [REDACTED_SECRET]", maskKinds: "b" });
    const standalone = await sendCodex("prompt-submit.mjs", prompt("inspect sk-" + "x".repeat(25)));
    expect(standalone.data).toEqual({ turn_id: "codex", prompt: "inspect [REDACTED_SECRET]", maskKinds: "s" });
  });

  it("gives two different prompts submitted under one prompt id different ids and keeps a redelivery stable", async () => {
    const prompt = (text: string) => ({ ...turn, hook_event_name: "UserPromptSubmit", permission_mode: "default", prompt: text });
    const first = await send("prompt-submit.mjs", prompt("Refactor the parser module."));
    const followUp = await send("prompt-submit.mjs", prompt("Also keep the public API unchanged."));
    const redelivery = await send("prompt-submit.mjs", prompt("Refactor the parser module."));
    expect(followUp.eventId).not.toBe(first.eventId);
    expect(redelivery.eventId).toBe(first.eventId);
  });

  it("keeps one id when the same subagent, task or permission event is delivered twice", async () => {
    for (const [script, payload] of [
      ["subagent-stop.mjs", subagentStop("c3e6a9d2f5b8c1e47", "Done")],
      ["subagent-start.mjs", subagentStart("c3e6a9d2f5b8c1e47")],
      ["task-completed.mjs", taskCompleted("task-003", "Write the migration")],
      ["notification.mjs", permissionPrompt("Claude needs your permission to use Write")],
    ] as const) {
      const first = await send(script, payload);
      const again = await send(script, payload);
      expect(again.eventId).toBe(first.eventId);
    }
  });

  it("keeps subagents without a host agent id apart even when their reports match", async () => {
    const payload = { sessionId: SESSION, cwd: turn.cwd, agentName: "explore", last_assistant_message: "Done" };
    const a = await send("subagent-stop.mjs", payload);
    const b = await send("subagent-stop.mjs", payload);
    expect(a.eventId).not.toBe(b.eventId);
  });

  it("keeps subagent starts and tasks without a host id apart", async () => {
    for (const [script, payload] of [
      ["subagent-start.mjs", { sessionId: SESSION, cwd: turn.cwd, agentName: "explore" }],
      ["task-completed.mjs", { sessionId: SESSION, cwd: turn.cwd, task_subject: "Write the migration" }],
    ] as const) {
      const a = await send(script, payload);
      const b = await send(script, payload);
      expect(a.eventId, script).not.toBe(b.eventId);
    }
  });

  it("gives a subagent that stops again after a blocking stop hook a new id", async () => {
    const first = await send("subagent-stop.mjs", subagentStop("d4f7b0e3a6c9d2f58", "Draft ready"));
    const final = await send(
      "subagent-stop.mjs",
      subagentStop("d4f7b0e3a6c9d2f58", "Draft ready, tests added", { stop_hook_active: true }),
    );
    expect(final.eventId).not.toBe(first.eventId);
  });

  it("gives a subagent that stops again with the same reply after a blocking stop hook a new id", async () => {
    const first = await send("subagent-stop.mjs", subagentStop("a7c0e3b6d9f2a5c81", "Draft ready"));
    const again = await send(
      "subagent-stop.mjs",
      subagentStop("a7c0e3b6d9f2a5c81", "Draft ready", { stop_hook_active: true }),
    );
    expect(again.eventId).not.toBe(first.eventId);
  });

  it("stores both subagent reports when the server dedups by event id", async () => {
    const a = await send("subagent-stop.mjs", subagentStop("e5a8c1f4b7d0e3a69", "Report A"));
    const b = await send("subagent-stop.mjs", subagentStop("f6b9d2a5c8e1f4b70", "Report B"));
    const retry = await send("subagent-stop.mjs", subagentStop("e5a8c1f4b7d0e3a69", "Report A"));

    vi.resetModules();
    const kv = mockKV();
    const { registerObserveFunction } = await import("../src/functions/observe.js");
    const { registerCaptureFunctions } = await import("../src/functions/capture.js");
    const { DedupMap } = await import("../src/functions/dedup.js");
    const sdk = mockSdk({ looseTrigger: true });
    registerObserveFunction(sdk as never, kv as never, new DedupMap());
    registerCaptureFunctions(sdk as never, kv as never, {});
    const capture = ({ eventId, ...payload }: Record<string, unknown>) =>
      sdk.trigger("mem::capture", { payload, eventId }) as Promise<Record<string, unknown>>;

    expect(await capture(a)).toMatchObject({ status: "accepted" });
    expect(await capture(b)).toMatchObject({ status: "accepted" });
    expect(await capture(retry)).toMatchObject({ status: "duplicate" });
    expect(kv.store.get(KV.observations(SESSION))?.size).toBe(2);
  });
});
