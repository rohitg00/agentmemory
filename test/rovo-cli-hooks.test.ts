import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { parse } from "yaml";
import { capturesFor, lastAssistantText } from "../src/hooks/rovo-bridge.js";
import { mergeRovoEventHooks, ROVO_HOOK_EVENTS, rovoBridgeCommand } from "../src/cli/connect/rovo-cli.js";
import { findPluginRoot } from "../src/cli/connect/codex-hooks.js";

const exec = promisify(execFile);

// Payloads Rovo CLI 202612.18.1 sent to a hook command for one
// `rovo run "Run the shell command: echo zzprobe"`. Local paths and ids are
// replaced; the shape is as captured.
const SESSION = "0b6c2f1e-3d4a-4f5b-8c6d-7e8f9a0b1c2d";
const CWD = "/work/demo";
const envelope = (hook_event_name: string, attributes: object, transcript_path: string | null = null) => ({
  session_id: SESSION,
  transcript_path,
  cwd: CWD,
  timestamp: "2026-12-20T18:44:51.743871+00:00",
  hook_event_name,
  attributes,
});
const TEMP_TRANSCRIPT = "/tmp/rovodev_hook_transcript_x/message_history.json";
const captured = {
  on_session_start: envelope("on_session_start", {}, TEMP_TRANSCRIPT),
  on_user_prompt: envelope("on_user_prompt", { user_prompt: "Run the shell command: echo zzprobe" }, TEMP_TRANSCRIPT),
  on_tool_start: envelope("on_tool_start", {
    tool_calls: [
      {
        tool_name: "bash",
        tool_args: { command: "echo zzprobe", _intent: "Run the requested echo command" },
        tool_call_id: "toolu_bdrk_01Example",
      },
    ],
  }),
  on_tool_end: envelope("on_tool_end", {
    tool_results: [{ tool_name: "bash", tool_call_id: "toolu_bdrk_01Example" }],
  }),
  on_complete: envelope("on_complete", { status: "completed" }, TEMP_TRANSCRIPT),
  on_session_end: envelope(
    "on_session_end",
    {},
    `/home/u/.rovo/sessions/${SESSION}/session_end_transcripts/abc/session_end_transcript.json`,
  ),
};

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "am-rovo-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function writeTranscript(messages: unknown[]): string {
  const path = join(root, "message_history.json");
  writeFileSync(path, JSON.stringify({ message_history: messages }));
  return path;
}

describe("Rovo bridge payload mapping", () => {
  it("maps each captured Rovo event onto the bundled hook that records it", () => {
    const scripts = Object.fromEntries(
      Object.entries(captured).map(([event, raw]) => [event, capturesFor(raw).map((c) => c.script)]),
    );
    expect(scripts).toEqual({
      on_session_start: ["session-start.mjs"],
      on_user_prompt: ["prompt-submit.mjs"],
      on_tool_start: ["post-tool-use.mjs"],
      on_tool_end: [],
      on_complete: ["stop.mjs"],
      on_session_end: ["session-end.mjs"],
    });
  });

  it("lifts the prompt and the tool call out of attributes", () => {
    const [prompt] = capturesFor(captured.on_user_prompt);
    expect(prompt!.payload).toMatchObject({
      session_id: SESSION,
      cwd: CWD,
      prompt: "Run the shell command: echo zzprobe",
    });

    const [tool] = capturesFor(captured.on_tool_start);
    expect(tool!.payload).toMatchObject({
      session_id: SESSION,
      cwd: CWD,
      tool_name: "bash",
      native_tool_name: "bash",
      tool_use_id: "toolu_bdrk_01Example",
      tool_input: { command: "echo zzprobe" },
    });
  });

  it("captures every call when one event reports several", () => {
    const raw = envelope("on_tool_start", {
      tool_calls: [
        { tool_name: "open_files", tool_args: { file_paths: ["src/a.ts", "src/b.ts"] }, tool_call_id: "t1" },
        { tool_name: "find_and_replace_code", tool_args: { file_path: "src/a.ts", find: "x", replace: "y" }, tool_call_id: "t2" },
        { tool_name: "grep", tool_args: { content_pattern: "TODO", path_glob: "src/**" }, tool_call_id: "t3" },
        { tool_name: "expand_folder", tool_args: { folder_path: "src" }, tool_call_id: "t4" },
        { tool_name: "create_file", tool_args: { file_path: "src/c.ts", initial_content: "" }, tool_call_id: "t5" },
      ],
    });
    const payloads = capturesFor(raw).map((c) => c.payload);
    expect(payloads.map((p) => [p["tool_name"], p["native_tool_name"], p["tool_use_id"]])).toEqual([
      ["read", "open_files", "t1"],
      ["edit", "find_and_replace_code", "t2"],
      ["grep", "grep", "t3"],
      ["glob", "expand_folder", "t4"],
      ["write", "create_file", "t5"],
    ]);
    expect(payloads[0]!["tool_input"]).toMatchObject({ file_path: "src/a.ts", file_paths: ["src/a.ts", "src/b.ts"] });
    expect(payloads[2]!["tool_input"]).toMatchObject({ pattern: "TODO", path_glob: "src/**" });
    expect(payloads[3]!["tool_input"]).toMatchObject({ path: "src" });
  });

  it("keeps tool names that match built-in object keys", () => {
    const raw = envelope("on_tool_start", {
      tool_calls: ["constructor", "toString", "__proto__"].map((tool_name) => ({ tool_name, tool_args: {} })),
    });
    expect(capturesFor(raw).map((c) => c.payload["tool_name"])).toEqual(["constructor", "toString", "__proto__"]);
  });

  it("reads the reply for on_complete from the transcript Rovo passes", () => {
    const transcript_path = writeTranscript([
      { kind: "request", parts: [{ part_kind: "user-prompt", content: "Run the shell command: echo zzprobe" }] },
      { kind: "response", parts: [{ part_kind: "tool-call", tool_name: "bash" }] },
      { kind: "request", parts: [{ part_kind: "tool-return", content: "zzprobe" }] },
      { kind: "response", parts: [{ part_kind: "thinking", content: "hidden" }, { part_kind: "text", content: "It printed zzprobe." }] },
    ]);
    const [stop] = capturesFor({ ...captured.on_complete, transcript_path });
    expect(stop!.payload["last_assistant_message"]).toBe("It printed zzprobe.");
  });

  it("finds no reply when the turn ended before the model wrote text", () => {
    expect(
      lastAssistantText(
        writeTranscript([
          { kind: "response", parts: [{ part_kind: "text", content: "Earlier turn" }] },
          { kind: "request", parts: [{ part_kind: "user-prompt", content: "next" }] },
        ]),
      ),
    ).toBeUndefined();
    expect(lastAssistantText(join(root, "deleted.json"))).toBeUndefined();
    const [stop] = capturesFor(captured.on_complete);
    expect(stop!.payload).not.toHaveProperty("last_assistant_message");
  });
});

describe("mergeRovoEventHooks", () => {
  const command = 'node "/opt/agentmemory/plugin/scripts/rovo-bridge.mjs"';
  const eventsOf = (text: string) =>
    (parse(text).eventHooks.events as Array<{ name: string; commands: Array<{ command: string }> }>);

  it("adds one entry per captured event to an empty config", () => {
    const events = eventsOf(mergeRovoEventHooks("", command));
    expect(events.map((e) => e.name)).toEqual([...ROVO_HOOK_EVENTS]);
    for (const e of events) expect(e.commands).toEqual([{ command }]);
  });

  it("joins the first entry for an event, which is the only one Rovo runs", () => {
    const text = [
      "agent:",
      "  modelId: example",
      "eventHooks:",
      "  logFile: hooks.log",
      "  events:",
      "  - name: on_tool_start",
      "    commands:",
      "    - command: ./mine.sh",
      "  - name: on_tool_start",
      "    commands:",
      "    - command: ./never-runs.sh",
      "",
    ].join("\n");
    const merged = mergeRovoEventHooks(text, command);
    const config = parse(merged);
    expect(config.agent).toEqual({ modelId: "example" });
    expect(config.eventHooks.logFile).toBe("hooks.log");
    const events = eventsOf(merged);
    expect(events[0]).toEqual({ name: "on_tool_start", commands: [{ command: "./mine.sh" }, { command }] });
    expect(events[1]).toEqual({ name: "on_tool_start", commands: [{ command: "./never-runs.sh" }] });
    expect(events.filter((e) => e.commands.some((c) => c.command === command))).toHaveLength(ROVO_HOOK_EVENTS.length);
  });

  it("replaces commands from an earlier install instead of adding more", () => {
    const first = mergeRovoEventHooks(
      "eventHooks:\n  events:\n  - name: on_complete\n    commands:\n    - command: ./mine.sh\n",
      'node "/old/node_modules/@agentmemory/agentmemory/plugin/scripts/rovo-bridge.mjs"',
    );
    const merged = mergeRovoEventHooks(first, command);
    expect(merged).not.toContain("/old/");
    expect(mergeRovoEventHooks(merged, command)).toBe(merged);
    const complete = eventsOf(merged).find((e) => e.name === "on_complete")!;
    expect(complete.commands).toEqual([{ command: "./mine.sh" }, { command }]);
  });

  it("keeps the first entry for an event when it held only the old bridge", () => {
    const text = [
      "eventHooks:",
      "  events:",
      "  - name: on_tool_start",
      "    commands:",
      '    - command: node "/old/plugin/scripts/rovo-bridge.mjs"',
      "  - name: on_tool_start",
      "    commands:",
      "    - command: ./never-runs.sh",
      "",
    ].join("\n");
    const toolStart = eventsOf(mergeRovoEventHooks(text, command)).filter((e) => e.name === "on_tool_start");
    expect(toolStart).toEqual([
      { name: "on_tool_start", commands: [{ command }] },
      { name: "on_tool_start", commands: [{ command: "./never-runs.sh" }] },
    ]);
  });

  it("removes only commands that run the bridge", () => {
    const mentions = [
      'echo "/opt/agentmemory/plugin/scripts/rovo-bridge.mjs"',
      'node "/opt/agentmemory/plugin/scripts/rovo-bridge.mjs.backup"',
    ];
    const text = [
      "eventHooks:",
      "  events:",
      "  - name: on_error",
      "    commands:",
      ...mentions.map((m) => `    - command: '${m}'`),
      "  - name: on_complete",
      "    commands:",
      "    - command: node /old/plugin/scripts/rovo-bridge.mjs",
      "    - command: /usr/local/bin/node '/old two/plugin/scripts/rovo-bridge.mjs'",
      "",
    ].join("\n");
    const events = eventsOf(mergeRovoEventHooks(text, command));
    expect(events.find((e) => e.name === "on_error")!.commands).toEqual(mentions.map((m) => ({ command: m })));
    expect(events.find((e) => e.name === "on_complete")!.commands).toEqual([{ command }]);
  });

  it("keeps the list style Rovo writes", () => {
    const merged = mergeRovoEventHooks("eventHooks:\n  events:\n  - name: on_error\n    commands:\n    - command: ./mine.sh\n", command);
    expect(merged).toMatch(/^ {2}events:\n {2}- name: on_error$/m);
  });

  it("refuses a config Rovo could not read", () => {
    expect(() => mergeRovoEventHooks("eventHooks: [\n", command)).toThrow();
    expect(() => mergeRovoEventHooks("eventHooks:\n  events: on_complete\n", command)).toThrow(/not a list/);
    expect(() =>
      mergeRovoEventHooks("eventHooks:\n  events:\n  - name: on_complete\n    commands: ./mine.sh\n", command),
    ).toThrow(/commands is not a list/);
  });
});

describe("connect rovo-cli", () => {
  const ORIG_HOME = process.env["HOME"];
  const ORIG_USERPROFILE = process.env["USERPROFILE"];
  let home: string;
  beforeEach(() => {
    home = join(root, "home");
    mkdirSync(join(home, ".rovo"), { recursive: true });
    vi.resetModules();
    process.env["HOME"] = home;
    process.env["USERPROFILE"] = home;
  });
  afterEach(() => {
    process.env["HOME"] = ORIG_HOME;
    if (ORIG_USERPROFILE === undefined) delete process.env["USERPROFILE"];
    else process.env["USERPROFILE"] = ORIG_USERPROFILE;
  });

  it("writes the MCP entry and, with --with-hooks, the event hooks", async () => {
    const config = join(home, ".rovo", "config.yml");
    writeFileSync(config, "agent:\n  modelId: example\n");
    const { adapter } = await import("../src/cli/connect/rovo-cli.js");
    expect(adapter.detect()).toBe(true);
    expect(adapter.autoCapture).toBe("with-hooks");

    expect((await adapter.install({ dryRun: true, force: false, withHooks: true })).kind).toBe("installed");
    expect(existsSync(join(home, ".rovo", "mcp.json"))).toBe(false);
    expect(readFileSync(config, "utf-8")).toBe("agent:\n  modelId: example\n");

    const result = await adapter.install({ dryRun: false, force: false, withHooks: true });
    expect(result).toMatchObject({ kind: "installed", hooks: "installed" });
    const mcp = JSON.parse(readFileSync(join(home, ".rovo", "mcp.json"), "utf-8"));
    expect(mcp.mcpServers.agentmemory).toMatchObject({ transport: "stdio" });
    expect(mcp.mcpServers.agentmemory.args).toContain("@agentmemory/mcp");
    const written = parse(readFileSync(config, "utf-8"));
    expect(written.agent).toEqual({ modelId: "example" });
    const expected = rovoBridgeCommand(findPluginRoot());
    expect(written.eventHooks.events).toEqual(
      ROVO_HOOK_EVENTS.map((name) => ({ name, commands: [{ command: expected }] })),
    );

    const again = await adapter.install({ dryRun: false, force: false, withHooks: true });
    expect(again).toMatchObject({ kind: "already-wired", hooks: "installed" });
  });

  it("leaves a config it cannot parse alone", async () => {
    const config = join(home, ".rovo", "config.yml");
    writeFileSync(config, "eventHooks: [\n");
    const { installRovoHooks } = await import("../src/cli/connect/rovo-cli.js");
    expect(installRovoHooks({ dryRun: false, force: false }).kind).toBe("skipped");
    expect(readFileSync(config, "utf-8")).toBe("eventHooks: [\n");
  });
});

describe("bundled Rovo bridge", () => {
  let server: Server | undefined;
  afterEach(async () => {
    if (server) await new Promise<void>((done) => server!.close(() => done()));
    server = undefined;
  });

  it("answers {} and records the session, prompt, tool calls and reply", async () => {
    const plugin = join(root, "plugin");
    symlinkSync(resolve(__dirname, "../plugin"), plugin, process.platform === "win32" ? "junction" : "dir");
    const posts: Array<{ path: string; body: any }> = [];
    server = createServer(async (req, res) => {
      let raw = "";
      req.setEncoding("utf8");
      for await (const chunk of req) raw += chunk;
      posts.push({ path: req.url!, body: JSON.parse(raw || "{}") });
      res.setHeader("content-type", "application/json");
      res.end("{}");
    });
    await new Promise<void>((done) => server!.listen(0, "127.0.0.1", done));
    const port = (server.address() as { port: number }).port;
    const transcript_path = writeTranscript([
      { kind: "request", parts: [{ part_kind: "user-prompt", content: "Run the shell command: echo zzprobe" }] },
      { kind: "response", parts: [{ part_kind: "text", content: "It printed zzprobe." }] },
    ]);

    // splitAt cuts stdin into two writes at that byte, the way a pipe can.
    const run = async (payload: object, opts: { raw?: string; splitAt?: number; env?: Record<string, string> } = {}) => {
      const child = exec(process.execPath, [join(plugin, "scripts/rovo-bridge.mjs")], {
        env: {
          ...process.env,
          AGENTMEMORY_URL: `http://127.0.0.1:${port}`,
          AGENTMEMORY_DATA_DIR: join(root, "capture"),
          ...opts.env,
        },
        timeout: 15_000,
      });
      const bytes = Buffer.from(opts.raw ?? JSON.stringify(payload));
      const stdin = child.child.stdin!;
      if (opts.splitAt === undefined) {
        stdin.end(bytes);
      } else {
        stdin.write(bytes.subarray(0, opts.splitAt));
        await new Promise((done) => setTimeout(done, 200));
        stdin.end(bytes.subarray(opts.splitAt));
      }
      return (await child).stdout;
    };

    // Long enough that the hook the bridge starts reads it in several chunks.
    // The space shifts the second run by one byte, so whatever the chunk
    // size, a boundary lands inside an "é" in one of the runs.
    const promptText = `Run the shell command: echo café ${"é".repeat(40_000)} ${"é".repeat(40_000)} 🙂`;
    const prompt = { ...captured.on_user_prompt, cwd: root, attributes: { user_prompt: promptText } };
    const promptBytes = Buffer.from(JSON.stringify(prompt));
    const openFiles = envelope("on_tool_start", {
      tool_calls: [{ tool_name: "open_files", tool_args: { file_paths: ["src/a.ts", "src/b.ts"] }, tool_call_id: "t-open" }],
    });

    expect(await run({ ...captured.on_session_start, cwd: root })).toBe("{}");
    expect(await run(prompt, { splitAt: promptBytes.indexOf(0xc3) + 1 })).toBe("{}");
    expect(await run({ ...captured.on_tool_start, cwd: root })).toBe("{}");
    expect(await run({ ...openFiles, cwd: root }, { env: { AGENTMEMORY_CAPTURE_ALLOW: "open_files" } })).toBe("{}");
    expect(await run({ ...captured.on_tool_end, cwd: root })).toBe("{}");
    expect(await run({ ...captured.on_complete, transcript_path, cwd: root })).toBe("{}");
    expect(await run({ ...captured.on_session_end, cwd: root })).toBe("{}");
    expect(await run({}, { raw: "not json" })).toBe("{}");

    expect(posts.filter((p) => p.path.endsWith("/session/start"))).toHaveLength(1);
    const observed = posts.filter((p) => p.path.endsWith("/observe")).map((p) => p.body);
    expect(observed.map((b) => b.hookType)).toEqual(["prompt_submit", "post_tool_use", "post_tool_use", "stop"]);
    expect(observed.every((b) => b.sessionId === SESSION)).toBe(true);
    expect(observed[0].data.prompt).toBe(promptText);
    expect(observed[1].data).toMatchObject({ tool_name: "bash", tool_input: { command: "echo zzprobe" } });
    expect(observed[2].data).toMatchObject({ tool_name: "read", tool_input: { file_paths: ["src/a.ts", "src/b.ts"] } });
    expect(observed[3].data.last_assistant_message).toBe("It printed zzprobe.");
    expect(posts.filter((p) => p.path.endsWith("/session/end")).map((p) => p.body.final)).toEqual([false, true]);
  }, 60_000);
});
