import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isPathDenied } from "../src/hooks/_capture-paths.js";

// post-commit ships in dist only.
const hookScript = (hook: string) =>
  join(__dirname, "..", ...(hook === "post-commit" ? ["dist", "hooks"] : ["plugin", "scripts"]), `${hook}.mjs`);
const HOOKS = [
  "notification", "post-commit", "post-tool-failure", "post-tool-use", "pre-compact", "pre-tool-use",
  "prompt-submit", "session-end", "session-start", "stop", "subagent-start", "subagent-stop", "task-completed",
];

let root: string;
let scratch: string;
let project: string;
let server: Server;
const requests = new Map<string, number>();

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "agentmemory-deny-"));
  scratch = join(root, "scratch");
  project = join(root, "project");
  mkdirSync(join(scratch, "run"), { recursive: true });
  mkdirSync(project);
  symlinkSync(scratch, join(root, "link"), "junction");
  mkdirSync(join(root, "aliases", "team", "src"), { recursive: true });
  symlinkSync(scratch, join(root, "aliases", "repo"), "junction");
  symlinkSync(scratch, join(root, "aliases", "team", "src", "member"), "junction");
  symlinkSync(project, join(root, "aliases", "team", "shortcut"), "junction");
  server = createServer((req, res) => {
    const run = (req.url ?? "").split("/")[1]!;
    requests.set(run, (requests.get(run) ?? 0) + 1);
    req.resume();
    req.on("end", () => {
      const status = req.url?.endsWith("/offline/agentmemory/observe") || req.url?.endsWith("/offline/agentmemory/codex/observe") ? 503 : 200;
      res.writeHead(status, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

let runs = 0;

async function requestsFrom(
  hook: string,
  cwd: string,
  extra: Record<string, string>,
  command = [hookScript(hook)],
  home = join(root, `home${runs}`),
  fields: Record<string, unknown> = {},
): Promise<number> {
  const run = `run${++runs}`;
  mkdirSync(join(home, ".agentmemory"), { recursive: true });
  const { envFile, offline, ...env } = extra;
  if (envFile) writeFileSync(join(home, ".agentmemory", ".env"), envFile);
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(AGENTMEMORY_|CLAUDE_|DEVIN_|CURSOR_|VSCODE_|XDG_|PWD$)/i.test(key)),
  );
  const child = spawn(process.execPath, command, {
    cwd: home,
    env: {
      ...inherited,
      HOME: home,
      USERPROFILE: home,
      APPDATA: home,
      AGENTMEMORY_DATA_DIR: join(home, ".agentmemory"),
      AGENTMEMORY_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/${run}${offline ? "/offline" : ""}`,
      AGENTMEMORY_INJECT_CONTEXT: "true",
      AGENTMEMORY_COMMIT_SHA: "0123456789abcdef0123456789abcdef01234567",
      ...env,
    },
  });
  child.stdin.end(JSON.stringify({
    session_id: "ses_deny",
    cwd,
    prompt: "hello",
    last_assistant_message: "done",
    notification_type: "permission_prompt",
    message: "needs permission",
    tool_name: "Read",
    tool_input: { file_path: join(cwd, "a.ts") },
    tool_response: "ok",
    error: "failed",
    ...fields,
  }));
  await new Promise((resolve) => child.on("close", resolve));
  return requests.get(run) ?? 0;
}

describe("isPathDenied", () => {
  it("denies nothing without patterns", () => {
    expect(isPathDenied("/srv/app", undefined)).toBe(false);
    expect(isPathDenied("/srv/app", " , ")).toBe(false);
  });

  it("matches a folder and everything below it, not its siblings", () => {
    for (const pattern of ["/srv/tmp", "/srv/tmp/", "/srv/tmp/**"]) {
      expect(isPathDenied("/srv/tmp", pattern)).toBe(true);
      expect(isPathDenied("/srv/tmp/a/b", pattern)).toBe(true);
      expect(isPathDenied("/srv/tmpfiles", pattern)).toBe(false);
      expect(isPathDenied("/srv", pattern)).toBe(false);
    }
  });

  it("supports globs within and across folders", () => {
    expect(isPathDenied("/srv/bench-1/x", "/srv/bench-*")).toBe(true);
    expect(isPathDenied("/srv/a/bench-1", "/srv/bench-*")).toBe(false);
    expect(isPathDenied("/srv/a/b/scratch/x", "**/scratch")).toBe(true);
    expect(isPathDenied("/srv/a/scratchpad", "**/scratch")).toBe(false);
  });

  it("reads several patterns, spaces in names and ~", () => {
    expect(isPathDenied("/srv/my notes/x", "/other, /srv/my notes")).toBe(true);
    expect(isPathDenied(join(homedir(), "scratch", "x"), "~/scratch/**")).toBe(true);
    expect(isPathDenied(join(homedir(), "work"), "~/scratch/**")).toBe(false);
  });

  it("resolves relative entries against the session folder", () => {
    expect(isPathDenied(project, ".")).toBe(true);
    expect(isPathDenied(project, "..")).toBe(true);
    expect(isPathDenied(project, "../project")).toBe(true);
    expect(isPathDenied(project, "../pro*")).toBe(true);
    expect(isPathDenied(project, "../scratch")).toBe(false);
    expect(isPathDenied(project, "./src")).toBe(false);
  });

  it("resolves relative entries from both ends of a link", () => {
    mkdirSync(join(root, "shortcuts"), { recursive: true });
    symlinkSync(join(scratch, "run"), join(root, "shortcuts", "demo"), "junction");
    const session = join(root, "shortcuts", "demo");
    expect(isPathDenied(session, "../../scratch")).toBe(true);
    expect(isPathDenied(session, "../run")).toBe(true);
    expect(isPathDenied(session, "../other")).toBe(false);
  });

  it("reads a star in the session folder's own name literally", () => {
    expect(isPathDenied("/srv/work*/a", "../a")).toBe(true);
    expect(isPathDenied("/srv/work*/a", "../b")).toBe(false);
    expect(isPathDenied("/srv/work*/a", "../../work-public")).toBe(false);
  });

  it("follows links on either side", () => {
    expect(isPathDenied(join(root, "link", "run"), scratch)).toBe(true);
    expect(isPathDenied(join(scratch, "run"), join(root, "link"))).toBe(true);
    expect(isPathDenied(join(scratch, "run"), join(root, "link", "r*"))).toBe(true);
  });

  it("follows a link matched by a wildcard without expanding it across folders", () => {
    const aliases = join(root, "aliases");
    const run = join(scratch, "run");
    expect(isPathDenied(run, join(aliases, "*", "run"))).toBe(true);
    expect(isPathDenied(run, join(aliases, "re*"))).toBe(true);
    expect(isPathDenied(run, join(aliases, "r*o", "r*"))).toBe(true);
    expect(isPathDenied(run, join(aliases, "*", "src", "m*", "run"))).toBe(true);
    expect(isPathDenied(join(scratch, "gone", "sub"), join(aliases, "*", "gone"))).toBe(true);
    expect(isPathDenied(run, join(aliases, "m*"))).toBe(false);
    expect(isPathDenied(run, join(aliases, "*", "runners"))).toBe(false);
    expect(isPathDenied(scratch, join(aliases, "*", "run"))).toBe(false);
    expect(isPathDenied(project, join(aliases, "*", "run"))).toBe(false);
  });

  it("resolves a fixed symlink inside a folder selected by a glob", () => {
    expect(isPathDenied(project, join(root, "aliases", "t*", "shortcut"))).toBe(true);
    expect(isPathDenied(scratch, join(root, "aliases", "t*", "shortcut"))).toBe(false);
    expect(isPathDenied(project, "../aliases/*/shortcut")).toBe(true);
  });

  it.runIf(process.platform !== "win32")("handles a link cycle and literal stars in a link target", () => {
    const dir = join(root, "special");
    const named = join(root, "repo*");
    mkdirSync(dir);
    mkdirSync(named);
    symlinkSync(named, join(dir, "repo"));
    symlinkSync(join(dir, "loop"), join(dir, "loop"));
    expect(isPathDenied(named, join(dir, "*"))).toBe(true);
    expect(isPathDenied(join(root, "repox"), join(dir, "*"))).toBe(false);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "skips capture if permissions hide a matching link behind a wildcard",
    async () => {
      const locked = join(root, "aliases", "locked");
      const pattern = join(root, "aliases", "lock*", "private");
      mkdirSync(locked);
      symlinkSync(scratch, join(locked, "private"), "dir");
      chmodSync(locked, 0);
      try {
        expect(isPathDenied(scratch, pattern)).toBe(true);
        expect(isPathDenied(scratch, join(locked, "private"))).toBe(true);
        expect(await requestsFrom("post-tool-use", scratch, { AGENTMEMORY_CAPTURE_DENY_PATHS: pattern })).toBe(0);
      } finally {
        chmodSync(locked, 0o700);
      }
      expect(isPathDenied(project, pattern)).toBe(false);
      expect(isPathDenied(scratch, pattern)).toBe(true);
    },
  );

  it("bounds wildcard lookups and does not enumerate recursive globs", () => {
    const wide = join(root, "wide");
    mkdirSync(wide);
    for (let i = 0; i < 130; i++) mkdirSync(join(wide, String(i)));
    expect(isPathDenied(project, join(wide, "*", "*", "private"))).toBe(true);
    expect(isPathDenied(project, join(wide, "**", "private"))).toBe(false);
    expect(isPathDenied(project, join(wide, "1*", "missing"))).toBe(false);
  });

  it("still follows links after the session folder is deleted", () => {
    const gone = join("gone", "run");
    expect(isPathDenied(join(root, "link", gone), scratch)).toBe(true);
    expect(isPathDenied(join(scratch, gone), join(root, "link", "gone"))).toBe(true);
    expect(isPathDenied(join(project, gone), scratch)).toBe(false);
  });

  it("matches folder names with line breaks", () => {
    expect(isPathDenied("/srv/private/a\nb", "/srv/private")).toBe(true);
    expect(isPathDenied("/srv/a\nb/scratch", "**/scratch")).toBe(true);
    expect(isPathDenied("/srv/private-other/a\nb", "/srv/private")).toBe(false);
  });

  it.runIf(process.platform === "win32")("ignores case and slash direction on Windows", () => {
    expect(isPathDenied("C:\\Scratch\\Run", "c:/scratch/**")).toBe(true);
    expect(isPathDenied("c:/scratch/run", "C:\\Scratch")).toBe(true);
  });
});

describe("hooks in a denied folder", () => {
  it.each(HOOKS)("%s sends nothing from it and still sends from other folders", async (hook) => {
    const env = { AGENTMEMORY_CAPTURE_DENY_PATHS: scratch };
    const [denied, allowed] = await Promise.all([
      requestsFrom(hook, join(scratch, "run"), env),
      requestsFrom(hook, project, env),
    ]);
    expect(denied).toBe(0);
    expect(allowed).toBeGreaterThan(0);
  });

  it.each(["prompt-submit", "stop"])("%s skips Codex capture, offline storage and session end in denied folders", async (hook) => {
    const denied = mkdtempSync(join(root, "denied-spool-"));
    const allowed = mkdtempSync(join(root, "allowed-spool-"));
    const fields = { source: "codex", turn_id: "turn-deny-paths", phase: "final_answer" };
    const run = (cwd: string, spool: string) => requestsFrom(hook, cwd, {
      offline: "true",
      AGENTMEMORY_CAPTURE_DENY_PATHS: scratch,
      AGENTMEMORY_CODEX_TURNS: "true",
      AGENTMEMORY_RETAIN_TURN_TEXT: "true",
      AGENTMEMORY_CAPTURE_SPOOL_DIR: spool,
    }, undefined, undefined, fields);
    expect(await run(join(scratch, "run"), denied)).toBe(0);
    expect(readdirSync(denied)).toEqual([]);
    expect(await run(project, allowed)).toBe(hook === "stop" ? 2 : 1);
    const suffix = hook === "stop" ? ".jsonl" : ".prompts.jsonl";
    const file = join(allowed, `local-${(server.address() as AddressInfo).port}${suffix}`);
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
      reason: "server-error",
      body: { hookType: hook === "stop" ? "stop" : "prompt_submit", data: { turn_id: fields.turn_id } },
    });
  });

  it.each(["post-tool-use", "session-end"])("%s honors a wildcard through an alias", async (hook) => {
    const env = { AGENTMEMORY_CAPTURE_DENY_PATHS: join(root, "aliases", "*", "run") };
    expect(await requestsFrom(hook, join(scratch, "run"), env)).toBe(0);
    expect(await requestsFrom(hook, project, env)).toBeGreaterThan(0);
  });

  it("goes by the folder the session started in, not a later cd", async () => {
    const env = { AGENTMEMORY_CAPTURE_DENY_PATHS: scratch };
    const [movedIn, movedOut] = await Promise.all([
      requestsFrom("post-tool-use", scratch, { ...env, CLAUDE_PROJECT_DIR: project }),
      requestsFrom("post-tool-use", project, { ...env, CLAUDE_PROJECT_DIR: scratch }),
    ]);
    expect(movedIn).toBeGreaterThan(0);
    expect(movedOut).toBe(0);
  });

  it("covers a Cursor session without a workspace, started in the home folder", async () => {
    const command = [join(__dirname, "..", "plugin", "scripts", "cursor", "run-hook.mjs"), "sessionStart"];
    const [home, otherHome] = [join(root, "cursor-denied"), join(root, "cursor-allowed")];
    const [denied, allowed] = await Promise.all([
      requestsFrom("session-start", home, { AGENTMEMORY_CAPTURE_DENY_PATHS: "~" }, command, home),
      requestsFrom("session-start", otherHome, { AGENTMEMORY_CAPTURE_DENY_PATHS: scratch }, command, otherHome),
    ]);
    expect(denied).toBe(0);
    expect(allowed).toBeGreaterThan(0);
  });

  it("keeps a Cursor session denied after its folder is deleted", async () => {
    const command = [join(__dirname, "..", "plugin", "scripts", "cursor", "run-hook.mjs"), "postToolUse"];
    const [home, otherHome] = [join(root, "cursor-gone"), join(root, "cursor-other")];
    const gone = join(project, "deleted");
    const [denied, allowed] = await Promise.all([
      requestsFrom("post-tool-use", gone, { AGENTMEMORY_CAPTURE_DENY_PATHS: gone }, command, home),
      requestsFrom("post-tool-use", gone, { AGENTMEMORY_CAPTURE_DENY_PATHS: scratch }, command, otherHome),
    ]);
    expect(denied).toBe(0);
    expect(allowed).toBeGreaterThan(0);
  });

  it.each([
    "workspace_roots", "workspace_folders", "workspace_folder", "workspaceFolder", "workspace", "root_path", "project_path",
  ])("keeps a deleted Cursor folder denied when only %s identifies it", async (key) => {
    const command = [join(__dirname, "..", "plugin", "scripts", "cursor", "run-hook.mjs"), "postToolUse"];
    const gone = join(project, "deleted");
    const fields = { cwd: undefined, [key]: key === "workspace_roots" || key === "workspace_folders" ? [gone] : gone };
    const env = { AGENTMEMORY_CAPTURE_DENY_PATHS: gone };
    expect(await requestsFrom("post-tool-use", gone, env, command, undefined, fields)).toBe(0);
    expect(await requestsFrom("post-tool-use", gone, { AGENTMEMORY_CAPTURE_DENY_PATHS: scratch }, command, undefined, fields)).toBeGreaterThan(0);
  });

  it("keeps recording a Cursor workspace when cwd is a missing folder outside it", async () => {
    const command = [join(__dirname, "..", "plugin", "scripts", "cursor", "run-hook.mjs"), "postToolUse"];
    const home = join(root, "cursor-metadata");
    const missing = join(home, ".cursor", "missing");
    const env = { AGENTMEMORY_CAPTURE_DENY_PATHS: missing };
    expect(await requestsFrom("post-tool-use", missing, env, command, home, { workspace_folder: project })).toBeGreaterThan(0);
  });

  it("applies a relative entry to the start folder after a later cd", async () => {
    const env = { AGENTMEMORY_CAPTURE_DENY_PATHS: "../run", CLAUDE_PROJECT_DIR: join(scratch, "run") };
    expect(await requestsFrom("post-tool-use", project, env)).toBe(0);
  });

  it("keeps a deleted Cursor folder denied when it was reached through a link", async () => {
    const command = [join(__dirname, "..", "plugin", "scripts", "cursor", "run-hook.mjs"), "postToolUse"];
    const env = { AGENTMEMORY_CAPTURE_DENY_PATHS: join(scratch, "deleted") };
    const reported = join(root, "link", "deleted");
    const home = join(root, "cursor-link");
    expect(await requestsFrom("post-tool-use", reported, env, command, home, { workspace_folder: scratch })).toBe(0);
  });

  it("reads the list from the env file", async () => {
    const envFile = `AGENTMEMORY_CAPTURE_DENY_PATHS=${scratch}\n`;
    expect(await requestsFrom("post-tool-use", join(scratch, "run"), { envFile })).toBe(0);
  });
});
