import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { createWriteStream, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripPrivateData } from "../src/functions/privacy.js";
import { BACKFILL_PROMPT_LIMIT, backfillPromptProof } from "../src/capture/event-id.js";

let server: Server;
let port: number;
const posts: Array<{ path: string; body: Record<string, unknown> }> = [];
let observeDelayMs = 0;

function runHook(
  payload: Record<string, unknown>,
  script = "plugin/scripts/session-end.mjs",
  extraEnv: Record<string, string> = {},
): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn("node", [script], {
      env: { ...process.env, AGENTMEMORY_URL: `http://127.0.0.1:${port}`, ...extraEnv },
    });
    child.on("exit", (code) => resolve(code ?? 1));
    child.stdin.write(JSON.stringify(payload));
    child.stdin.end();
  });
}

describe("session-end transcript prompt backfill", () => {
  let dir: string;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "am-transcript-"));
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        try {
          posts.push({ path: req.url ?? "", body: JSON.parse(body || "{}") });
        } catch {
          posts.push({ path: req.url ?? "", body: {} });
        }
        setTimeout(() => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end("{}");
        }, (req.url ?? "").includes("/observe") ? observeDelayMs : 0);
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as { port: number }).port;
  });

  afterAll(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("posts each user_query from a Cursor transcript before session end", async () => {
    posts.length = 0;
    const transcript = join(dir, "t1.jsonl");
    writeFileSync(
      transcript,
      [
        JSON.stringify({
          role: "user",
          message: {
            content: [
              {
                type: "text",
                text: "<timestamp>Sunday</timestamp>\n<user_query>\nfirst prompt here\n</user_query>",
              },
            ],
          },
        }),
        JSON.stringify({
          role: "assistant",
          message: { content: [{ type: "text", text: "answer" }] },
        }),
        JSON.stringify({
          role: "user",
          message: {
            content: [{ type: "text", text: "bare second prompt" }],
          },
        }),
        JSON.stringify({
          role: "user",
          message: { content: [{ type: "text", text: "<user_query>\nBase directory for this skill: /skills/cart\n\nrun it on the cart page\n</user_query>" }] },
        }),
        "",
      ].join("\n"),
    );

    const code = await runHook({
      session_id: "ses_t1",
      hook_event_name: "sessionEnd",
      workspace_roots: ["/tmp"],
      reason: "completed",
      transcript_path: transcript,
    });
    expect(code).toBe(0);

    const observes = posts.filter((p) => p.path.includes("/observe"));
    expect(observes.map((p) => (p.body.data as { prompt: string }).prompt)).toEqual([
      "first prompt here",
      "bare second prompt",
      "Base directory for this skill: /skills/cart\n\nrun it on the cart page",
    ]);
    for (const p of observes) {
      expect(p.body.hookType).toBe("prompt_submit");
      expect(p.body.sessionId).toBe("ses_t1");
      expect((p.body.data as { backfill?: unknown }).backfill).toBe(true);
    }
    const endIndex = posts.findIndex((p) => p.path.includes("/session/end"));
    expect(endIndex).toBeGreaterThanOrEqual(0);
    for (let i = 0; i < posts.length; i++) {
      if (posts[i].path.includes("/observe")) expect(i).toBeLessThan(endIndex);
    }
  });

  it("hands the work to a detached worker so the hook exits inside the 1.5 s SessionEnd budget", async () => {
    posts.length = 0;
    const transcript = join(dir, "handoff.jsonl");
    writeFileSync(transcript, JSON.stringify({ type: "user", message: { role: "user", content: "handoff prompt" } }) + "\n");
    observeDelayMs = 2500;
    const started = Date.now();
    const code = await runHook({ session_id: "ses_handoff", hook_event_name: "SessionEnd", transcript_path: transcript });
    expect(code).toBe(0);
    expect(Date.now() - started).toBeLessThan(1500);
    const deadline = Date.now() + 10_000;
    while (!posts.some((p) => p.path.includes("/session/end")) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    observeDelayMs = 0;
    const prompts = posts.filter((p) => p.path.includes("/observe")).map((p) => (p.body.data as { prompt: string }).prompt);
    expect(prompts).toEqual(["handoff prompt"]);
    const end = posts.find((p) => p.path.includes("/session/end"));
    expect(end?.body).toMatchObject({ sessionId: "ses_handoff", final: true });
  }, 20_000);

  it("runs the Claude Code SessionEnd work inline inside the detached worker", async () => {
    posts.length = 0;
    const transcript = join(dir, "worker.jsonl");
    writeFileSync(transcript, JSON.stringify({ type: "user", message: { role: "user", content: "worker prompt" } }) + "\n");
    const code = await runHook(
      { session_id: "ses_worker", hook_event_name: "SessionEnd", transcript_path: transcript },
      undefined,
      { AGENTMEMORY_SESSION_END_WORKER: "1", AGENTMEMORY_PROJECT_NAME: "alpha", CLAUDE_PLUGIN_OPTION_AGENT_ID: "claude" },
    );
    expect(code).toBe(0);
    expect(posts.filter((p) => p.path.includes("/observe")).map((p) => (p.body.data as { prompt: string }).prompt)).toEqual(["worker prompt"]);
    for (const post of posts) {
      expect(post.body).toMatchObject({ sessionId: "ses_worker", project: "alpha", agentId: "claude" });
    }
    expect(posts.find((p) => p.path.includes("/session/end"))?.body.final).toBe(true);
  });

  it("posts prompts from a Claude Code transcript, skipping tool results", async () => {
    posts.length = 0;
    const transcript = join(dir, "t-cc.jsonl");
    writeFileSync(
      transcript,
      [
        JSON.stringify({
          type: "user",
          message: { role: "user", content: "bare claude code prompt" },
        }),
        JSON.stringify({
          message: { role: "user", content: "nested role only" },
        }),
        JSON.stringify({
          type: "assistant",
          message: { role: "assistant", content: [{ type: "text", text: "answer" }] },
        }),
        JSON.stringify({
          type: "user",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                content: [{ type: "text", text: "tool output, not a prompt" }],
              },
            ],
          },
        }),
        JSON.stringify({
          type: "user",
          message: { role: "user", content: "follow-up after the tool" },
        }),
        JSON.stringify({
          type: "user",
          isSidechain: true,
          message: { role: "user", content: "subagent instruction" },
        }),
        "",
      ].join("\n"),
    );

    const code = await runHook({
      session_id: "ses_cc",
      hook_event_name: "sessionEnd",
      reason: "completed",
      transcript_path: transcript,
    });
    expect(code).toBe(0);

    const observes = posts.filter((p) => p.path.includes("/observe"));
    expect(observes.map((p) => (p.body.data as { prompt: string }).prompt)).toEqual([
      "bare claude code prompt",
      "nested role only",
      "follow-up after the tool",
    ]);
  });

  it("skips Claude Code records the user did not type", async () => {
    posts.length = 0;
    const transcript = join(dir, "t-cc-harness.jsonl");
    const userLine = (content: string, extra: Record<string, unknown> = {}) =>
      JSON.stringify({ type: "user", ...extra, message: { role: "user", content } });
    writeFileSync(
      transcript,
      [
        userLine("typed by the user"),
        userLine("Base directory for this skill: /tmp/skill", { isMeta: true }),
        userLine("This session is being continued from a previous conversation.", {
          isCompactSummary: true,
        }),
        userLine("<command-name>/clear</command-name>"),
        userLine("<command-message>review</command-message>"),
        userLine("<local-command-stdout>done</local-command-stdout>"),
        userLine("<local-command-caveat>Caveat: generated locally</local-command-caveat>"),
        userLine("<task-notification><task-id>b1</task-id></task-notification>"),
        userLine("<system-reminder>context</system-reminder>"),
        userLine("<ci-monitor-event>build passed</ci-monitor-event>"),
        userLine("[Request interrupted by user]"),
        userLine("<bash-input>export API_TOKEN=secret && ls</bash-input>"),
        userLine("<bash-stdout>file.txt</bash-stdout><bash-stderr></bash-stderr>"),
        userLine("<bash-stderr>ls: no such file</bash-stderr>"),
        userLine('<cross-session-message from="other-session">status?</cross-session-message>'),
        userLine('<scheduled-task name="daily-check">run the check</scheduled-task>'),
        userLine('Another Claude session sent a message:\n<agent-message from="a1">\nstatus?\n</agent-message>'),
        userLine("Another Claude session sent a message: <example> is the tag to document"),
        "",
      ].join("\n"),
    );

    await runHook({
      session_id: "ses_cc_harness",
      hook_event_name: "sessionEnd",
      reason: "completed",
      transcript_path: transcript,
    });

    const observes = posts.filter((p) => p.path.includes("/observe"));
    expect(observes.map((p) => (p.body.data as { prompt: string }).prompt).sort()).toEqual([
      "Another Claude session sent a message: <example> is the tag to document",
      "typed by the user",
    ]);
  });

  it("takes a message sent mid-turn from its queued record, not from the replayed API request", async () => {
    posts.length = 0;
    const transcript = join(dir, "t-cc-queued.jsonl");
    const long = `${"pasted log line\n".repeat(600)}the end`;
    const queued = (prompt: unknown, extra: Record<string, unknown> = {}, line: Record<string, unknown> = {}) =>
      JSON.stringify({
        type: "attachment",
        timestamp: "2026-12-20T10:00:05.000Z",
        ...line,
        attachment: { type: "queued_command", commandMode: "prompt", origin: { kind: "human" }, prompt, ...extra },
      });
    writeFileSync(
      transcript,
      [
        JSON.stringify({
          type: "user",
          promptId: "8f1d2c3b-0000-4000-8000-000000000003",
          message: { role: "user", content: "refactor the cart page" },
        }),
        queued("also update the cart tests"),
        queued([{ type: "text", text: "match this screenshot" }, { type: "image", source: {} }]),
        queued("<task-notification><task-id>b1</task-id></task-notification>", {
          commandMode: "task-notification",
          origin: { kind: "task-notification" },
        }),
        queued("<command-name> is the tag to document"),
        queued([{ type: "text", text: "keep this <private>alpha" }, { type: "text", text: "beta</private> and this" }]),
        queued(long),
        queued("queued by a tool", { origin: { kind: "tool" } }),
        queued("queued inside a subagent", {}, { isSidechain: true }),
        queued("compaction summary", {}, { isCompactSummary: true }),
        queued("tool request", { origin: { kind: "tool" } }, {
          message: { role: "user", content: "tool attachment wrapper" },
        }),
        JSON.stringify({ type: "attachment", attachment: { type: "hook_additional_context", content: ["recalled text"] } }),
        JSON.stringify({
          type: "api-request-blob",
          message: {
            role: "user",
            content: [
              { type: "tool_result", content: "ok" },
              {
                type: "text",
                text: "The user sent a new message while you were working:\nalso update the cart tests\n\nAddress the message above as you continue this turn.",
              },
            ],
          },
        }),
        JSON.stringify({ type: "api-request-blob", message: { role: "user", content: "refactor the cart page" } }),
        "",
      ].join("\n"),
    );

    await runHook({
      session_id: "ses_cc_queued",
      hook_event_name: "sessionEnd",
      reason: "completed",
      transcript_path: transcript,
    });

    const observes = posts.filter((p) => p.path.includes("/observe"));
    expect(observes.map((p) => stripPrivateData((p.body.data as { prompt: string }).prompt)).sort()).toEqual([
      "<command-name> is the tag to document",
      "also update the cart tests",
      "keep this [REDACTED] and this",
      "match this screenshot",
      long.slice(0, BACKFILL_PROMPT_LIMIT),
      "refactor the cart page",
    ]);
    const cut = observes.find((p) => (p.body.data as { prompt_truncated?: boolean }).prompt_truncated);
    expect(cut?.body.data).toMatchObject({ prompt_proof: backfillPromptProof(long) });
    const midTurn = observes.find((p) => (p.body.data as { prompt: string }).prompt === "also update the cart tests");
    expect(midTurn?.body.timestamp).toBe("2026-12-20T10:00:05.000Z");
  });

  it("gives a backfilled Claude Code prompt the event id of its live capture", async () => {
    posts.length = 0;
    const transcript = join(dir, "t-cc-live.jsonl");
    writeFileSync(
      transcript,
      [
        JSON.stringify({
          type: "user",
          promptId: "8f1d2c3b-0000-4000-8000-000000000001",
          timestamp: "2026-10-03T10:00:00.000Z",
          message: { role: "user", content: "same prompt twice" },
        }),
        "",
      ].join("\n"),
    );

    await runHook(
      {
        session_id: "ses_cc_live",
        hook_event_name: "UserPromptSubmit",
        prompt: "same prompt twice",
        prompt_id: "8f1d2c3b-0000-4000-8000-000000000001",
        transcript_path: transcript,
      },
      "plugin/scripts/prompt-submit.mjs",
    );
    await runHook({
      session_id: "ses_cc_live",
      hook_event_name: "sessionEnd",
      reason: "completed",
      transcript_path: transcript,
    });

    const observes = posts.filter((p) => p.path.includes("/observe"));
    expect(observes).toHaveLength(2);
    expect(observes[0].body.eventId).toBeTruthy();
    expect(observes[1].body.eventId).toBe(observes[0].body.eventId);
    expect(observes[1].body.timestamp).toBe("2026-10-03T10:00:00.000Z");
  });

  it("pairs each backfilled message under a shared prompt id with its own live capture", async () => {
    posts.length = 0;
    const transcript = join(dir, "t-cc-shared-id.jsonl");
    const promptId = "8f1d2c3b-0000-4000-8000-000000000002";
    const texts = ["Refactor the parser module.", "Also keep the public API unchanged.", "x".repeat(9000)];
    writeFileSync(
      transcript,
      texts
        .map((text, i) => JSON.stringify({ type: "user", promptId, timestamp: `2026-10-03T10:00:0${i}.000Z`, message: { role: "user", content: text } }))
        .concat("")
        .join("\n"),
    );

    for (const text of texts) {
      await runHook(
        { session_id: "ses_cc_shared", hook_event_name: "UserPromptSubmit", prompt: text, prompt_id: promptId, transcript_path: transcript },
        "plugin/scripts/prompt-submit.mjs",
      );
    }
    await runHook({ session_id: "ses_cc_shared", hook_event_name: "sessionEnd", reason: "completed", transcript_path: transcript });

    const observes = posts.filter((p) => p.path.includes("/observe"));
    expect(observes).toHaveLength(6);
    const liveIds = observes.slice(0, 3).map((p) => p.body.eventId);
    expect(new Set(liveIds).size).toBe(3);
    const backfills = new Map(observes.slice(3).map((p) => [p.body.eventId, p.body.data as Record<string, unknown>]));
    expect([...backfills.keys()].sort()).toEqual([...liveIds].sort());
    expect(liveIds.map((id) => backfills.get(id)?.prompt_truncated)).toEqual([undefined, undefined, true]);
  });

  it("does not flag a long prompt as truncated when redaction alone brings it under the limit", async () => {
    posts.length = 0;
    const transcript = join(dir, "t-cc-redacted.jsonl");
    const promptId = "8f1d2c3b-0000-4000-8000-000000000004";
    const text = `keep this <private>${"secret ".repeat(1500)}</private> and this`;
    expect(text.length).toBeGreaterThan(8000);
    writeFileSync(
      transcript,
      JSON.stringify({ type: "user", promptId, timestamp: "2026-10-03T10:00:00.000Z", message: { role: "user", content: text } }) + "\n",
    );

    await runHook({ session_id: "ses_cc_redacted", hook_event_name: "sessionEnd", reason: "completed", transcript_path: transcript });

    const observes = posts.filter((p) => p.path.includes("/observe"));
    expect(observes).toHaveLength(1);
    expect((observes[0].body.data as { prompt: string }).prompt.length).toBeLessThan(8000);
    expect(observes[0].body.data).not.toHaveProperty("prompt_truncated");
  });

  it("keeps literal user_query markup in a Claude Code prompt so the back-fill matches its live capture", async () => {
    posts.length = 0;
    const transcript = join(dir, "t-cc-markup.jsonl");
    const promptId = "8f1d2c3b-0000-4000-8000-000000000003";
    const text = "Review this template: <user_query>question</user_query>";
    writeFileSync(
      transcript,
      JSON.stringify({ type: "user", promptId, timestamp: "2026-10-03T10:00:00.000Z", message: { role: "user", content: text } }) + "\n",
    );

    await runHook(
      { session_id: "ses_cc_markup", hook_event_name: "UserPromptSubmit", prompt: text, prompt_id: promptId, transcript_path: transcript },
      "plugin/scripts/prompt-submit.mjs",
    );
    await runHook({ session_id: "ses_cc_markup", hook_event_name: "sessionEnd", reason: "completed", transcript_path: transcript });

    const observes = posts.filter((p) => p.path.includes("/observe"));
    expect(observes).toHaveLength(2);
    expect(observes[1].body.eventId).toBe(observes[0].body.eventId);
    expect(observes[1].body.data).toMatchObject({ prompt: text, backfill: true, prompt_id: promptId });
  });

  it("caps backfill at 50 prompts even within a single transcript record", async () => {
    posts.length = 0;
    const transcript = join(dir, "t-cap.jsonl");
    const blocks = Array.from({ length: 60 }, (_, i) => ({
      type: "text",
      text: `<user_query>\nprompt number ${i}\n</user_query>`,
    }));
    writeFileSync(
      transcript,
      JSON.stringify({ role: "user", message: { content: blocks } }) + "\n",
    );

    const code = await runHook({
      session_id: "ses_cap",
      hook_event_name: "sessionEnd",
      reason: "completed",
      transcript_path: transcript,
    });
    expect(code).toBe(0);
    expect(posts.filter((p) => p.path.includes("/observe"))).toHaveLength(50);
  });

  it("caps a single record with far more text blocks than the argument limit", async () => {
    posts.length = 0;
    const transcript = join(dir, "t-wide.jsonl");
    const blocks = Array.from({ length: 150_000 }, (_, i) => ({ type: "text", text: `wide ${i}` }));
    writeFileSync(transcript, JSON.stringify({ role: "user", message: { content: blocks } }) + "\n");
    expect(
      await runHook({ session_id: "ses_wide", hook_event_name: "sessionEnd", transcript_path: transcript }),
    ).toBe(0);
    const prompts = posts
      .filter((p) => p.path.includes("/observe"))
      .map((p) => (p.body.data as { prompt: string }).prompt)
      .sort((a, b) => Number(a.split(" ")[1]) - Number(b.split(" ")[1]));
    expect(prompts).toEqual(Array.from({ length: 50 }, (_, i) => `wide ${i}`));
  }, 15000);

  async function backfilled(name: string, contents: string | Buffer): Promise<string[]> {
    posts.length = 0;
    const transcript = join(dir, name);
    writeFileSync(transcript, contents);
    expect(
      await runHook({ session_id: `ses_${name}`, hook_event_name: "sessionEnd", transcript_path: transcript }),
    ).toBe(0);
    return posts
      .filter((p) => p.path.includes("/observe"))
      .map((p) => (p.body.data as { prompt: string }).prompt)
      .sort();
  }

  it("keeps a prompt that holds literal U+2028 and U+2029 inside the JSON string", async () => {
    const record = JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", content: "first\u2028second\u2029third" });
    expect(record).toContain("\u2028");
    expect(await backfilled("t-sep.jsonl", record + "\n")).toEqual(["first\u2028second\u2029third"]);
  });

  it("keeps every prompt when an earlier record splits into a null fragment at U+2028", async () => {
    const lines = [
      JSON.stringify({ role: "assistant", message: { content: "x\u2028null\u2028y" } }),
      JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", content: "after one" }),
      JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", content: "after two" }),
    ];
    expect(await backfilled("t-null.jsonl", lines.join("\n") + "\n")).toEqual(["after one", "after two"]);
  });

  it("keeps a multibyte character that straddles a read chunk boundary", async () => {
    const userPrefix = '{"type":"USER_INPUT","source":"USER_EXPLICIT","content":"';
    const wrapper = JSON.stringify({ role: "assistant", message: { content: "" } }) + "\n";
    const pad = 65536 - 2 - Buffer.byteLength(wrapper) - Buffer.byteLength(userPrefix);
    const first = JSON.stringify({ role: "assistant", message: { content: "a".repeat(pad) } }) + "\n";
    const contents = first + userPrefix + "\u{1F642} straddle" + '"}\n';
    expect(Buffer.from(contents).subarray(65534, 65538).toString("utf8")).toBe("\u{1F642}");
    expect(await backfilled("t-straddle.jsonl", contents)).toEqual(["\u{1F642} straddle"]);
  });

  it("reads CRLF transcripts and a final record without a newline", async () => {
    const lines = [
      JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", content: "crlf one" }),
      JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", content: "crlf two" }),
    ];
    expect(await backfilled("t-crlf.jsonl", lines.join("\r\n"))).toEqual(["crlf one", "crlf two"]);
  });

  it("keeps the first 50 prompts in transcript order", async () => {
    posts.length = 0;
    const transcript = join(dir, "t-order.jsonl");
    writeFileSync(
      transcript,
      Array.from({ length: 60 }, (_, i) =>
        JSON.stringify({ type: "user", promptId: `p${i}`, message: { role: "user", content: `prompt ${i}` } }),
      ).join("\n"),
    );
    expect(
      await runHook({ session_id: "ses_order", hook_event_name: "sessionEnd", transcript_path: transcript }),
    ).toBe(0);
    const prompts = posts
      .filter((p) => p.path.includes("/observe"))
      .map((p) => (p.body.data as { prompt: string }).prompt)
      .sort((a, b) => Number(a.split(" ")[1]) - Number(b.split(" ")[1]));
    expect(prompts).toEqual(Array.from({ length: 50 }, (_, i) => `prompt ${i}`));
  });

  it.skipIf(process.platform === "win32")("stops reading the transcript once 50 prompts are collected", async () => {
    posts.length = 0;
    const transcript = join(dir, "t-stream.jsonl");
    execFileSync("mkfifo", [transcript]);
    const hook = runHook({ session_id: "ses_stream", hook_event_name: "sessionEnd", transcript_path: transcript });
    const writer = createWriteStream(transcript);
    writer.on("error", () => {});
    for (let i = 0; i < 50; i++) {
      writer.write(JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", content: `streamed ${i}` }) + "\n");
    }
    writer.write(JSON.stringify({ role: "assistant", message: { content: "x".repeat(65536) } }) + "\n");
    try {
      const code = await Promise.race([
        hook,
        new Promise<string>((r) => setTimeout(() => r("still reading"), 8000)),
      ]);
      expect(code).toBe(0);
      expect(posts.filter((p) => p.path.includes("/observe"))).toHaveLength(50);
    } finally {
      writer.destroy();
    }
  }, 15000);

  it("skips backfill cleanly when transcript_path is absent or unreadable", async () => {
    posts.length = 0;
    expect(
      await runHook({
        session_id: "ses_t2",
        hook_event_name: "sessionEnd",
        reason: "completed",
      }),
    ).toBe(0);
    expect(
      await runHook({
        session_id: "ses_t3",
        hook_event_name: "sessionEnd",
        reason: "completed",
        transcript_path: join(dir, "missing.jsonl"),
      }),
    ).toBe(0);
    expect(posts.filter((p) => p.path.includes("/observe"))).toHaveLength(0);
    expect(
      posts.filter((p) => p.path.includes("/session/end")),
    ).toHaveLength(2);
  });
});
