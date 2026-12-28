import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import {
  copyFileSync,
  writeFileSync,
  readFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  existsSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import {
  buildMergedHooks,
  findPluginRoot,
  HOOK_SCRIPTS,
  type HookManifest,
} from "../src/cli/connect/codex-hooks.js";

const PLUGIN_ROOT = resolve(__dirname, "..", "plugin");
const COMMAND_ROOT = PLUGIN_ROOT.split(sep).join("/");

// A plugin folder somewhere else, with the manifest that buildMergedHooks reads.
function pluginAt(...folders: string[]): string {
  const root = join(...folders, "plugin");
  mkdirSync(join(root, "hooks"), { recursive: true });
  copyFileSync(join(PLUGIN_ROOT, "hooks", "hooks.codex.json"), join(root, "hooks", "hooks.codex.json"));
  return root;
}

describe("findPluginRoot", () => {
  it("locates the bundled plugin/ directory from src/cli/connect/", () => {
    const root = findPluginRoot();
    expect(root).toBe(PLUGIN_ROOT);
  });
});

describe("buildMergedHooks", () => {
  it("rewrites ${CLAUDE_PLUGIN_ROOT} to absolute pluginRoot in every command", () => {
    const merged = buildMergedHooks(null, PLUGIN_ROOT);
    for (const entries of Object.values(merged.hooks)) {
      for (const entry of entries) {
        for (const handler of entry.hooks) {
          expect(handler.command).not.toContain("${CLAUDE_PLUGIN_ROOT}");
          expect(handler.command).toContain(`${COMMAND_ROOT}/scripts/`);
        }
      }
    }
  });

  it("preserves matchers from the bundled manifest (e.g. PreToolUse)", () => {
    const merged = buildMergedHooks(null, PLUGIN_ROOT);
    const preToolUse = merged.hooks["PreToolUse"];
    expect(preToolUse).toBeDefined();
    expect(preToolUse!.length).toBeGreaterThan(0);
    expect(preToolUse![0].matcher).toBe("Edit|Write|Read|Glob|Grep");
  });

  it("keeps handler fields other than the command, such as statusMessage", () => {
    const merged = buildMergedHooks(null, PLUGIN_ROOT);
    expect(merged.hooks["SessionStart"]![0]!.hooks[0]!.statusMessage).toBe(
      "agentmemory: loading session context",
    );
  });

  it("keeps a pluginRoot containing $-replacement patterns literal", () => {
    const tmp = mkdtempSync(join(tmpdir(), "am-codex-hooks-"));
    try {
      const oddRoot = join(tmp, "plug$&$$in");
      mkdirSync(join(oddRoot, "hooks"), { recursive: true });
      copyFileSync(
        join(PLUGIN_ROOT, "hooks", "hooks.codex.json"),
        join(oddRoot, "hooks", "hooks.codex.json"),
      );
      const command = buildMergedHooks(null, oddRoot).hooks["Stop"]![0]!.hooks[0]!.command;
      expect(command).toContain(`${oddRoot.split(sep).join("/")}/scripts/`);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("includes all six expected lifecycle events", () => {
    const merged = buildMergedHooks(null, PLUGIN_ROOT);
    for (const event of [
      "SessionStart",
      "UserPromptSubmit",
      "PreToolUse",
      "PostToolUse",
      "PreCompact",
      "Stop",
    ]) {
      expect(Object.keys(merged.hooks)).toContain(event);
    }
  });

  it("appends to existing user hooks without dropping them", () => {
    const existing: HookManifest = {
      hooks: {
        SessionStart: [
          {
            hooks: [{ type: "command", command: "echo user-custom" }],
          },
        ],
        UserPromptSubmit: [
          {
            hooks: [{ type: "command", command: "echo another-user-hook" }],
          },
        ],
      },
    };
    const merged = buildMergedHooks(existing, PLUGIN_ROOT);
    const sessionStart = merged.hooks["SessionStart"]!;
    const userHook = sessionStart.find((e) =>
      e.hooks.some((h) => h.command === "echo user-custom"),
    );
    expect(userHook, "user's SessionStart hook should survive").toBeDefined();
    const ours = sessionStart.find((e) =>
      e.hooks.some((h) => h.command.includes(`${COMMAND_ROOT}/scripts/session-start.mjs`)),
    );
    expect(ours, "agentmemory SessionStart hook should be appended").toBeDefined();
  });

  it("re-install strips previous agentmemory entries (idempotent by script path)", () => {
    const first = buildMergedHooks(null, PLUGIN_ROOT);
    const second = buildMergedHooks(first, PLUGIN_ROOT);
    for (const event of Object.keys(first.hooks)) {
      expect(
        second.hooks[event]!.length,
        `${event} should not double after second install`,
      ).toBe(first.hooks[event]!.length);
    }
  });

  it.each([
    ["a global install", "node", ["/opt/homebrew/lib/node_modules/@agentmemory/agentmemory/plugin/scripts/session-start.mjs"]],
    ["npx's cache", 'node "/home/me/.npm/_npx/0a1b/node_modules/@agentmemory/agentmemory/plugin/scripts/session-start.mjs"', undefined],
    ["Windows", 'node "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@agentmemory\\agentmemory\\plugin\\scripts\\session-start.mjs"', undefined],
    ["an early release, without quotes", "node C:\\npm\\node_modules\\@agentmemory\\agentmemory\\plugin\\scripts\\session-start.mjs", undefined],
    ["a checkout", "/usr/bin/node /home/me/agentmemory/plugin/scripts/session-start.mjs", undefined],
    ["a folder with an apostrophe", "node", ["/home/O'Connor/node_modules/@agentmemory/agentmemory/plugin/scripts/session-start.mjs"]],
    ["the copy a plugin keeps", 'node "/home/me/.codex/plugins/cache/agentmemory/agentmemory/0.9.22/scripts/session-start.mjs"', undefined],
    ["an older guide, with ~", "node ~/.codex/plugins/cache/agentmemory/agentmemory/0.9.22/scripts/session-start.mjs", undefined],
    ["the first guides, with ~", "node ~/agentmemory/dist/hooks/session-start.mjs", undefined],
    ["an older guide, with $HOME", 'node "$HOME/.claude/plugins/cache/agentmemory/agentmemory/0.9.22/scripts/session-start.mjs"', undefined],
  ])("replaces the hooks another install wrote from %s", (_, command, args) => {
    const mine = { type: "command", command: "echo mine" };
    const merged = buildMergedHooks(
      { hooks: { SessionStart: [{ hooks: [{ type: "command", command, ...(args && { args }) }, mine] }] } },
      PLUGIN_ROOT,
    );
    const fresh = buildMergedHooks(null, PLUGIN_ROOT);
    expect(merged.hooks["SessionStart"]).toEqual([{ hooks: [mine] }, ...fresh.hooks["SessionStart"]!]);
  });

  it.each([
    ["wraps it", 'timeout 5 node "SCRIPT"', undefined],
    ["does more", 'node "SCRIPT" && ./notify.sh', undefined],
    ["passes it to another script", "node /home/me/run.mjs SCRIPT", undefined],
    ["passes it on as one of several arguments", "node", ["/home/me/run.mjs", "SCRIPT"]],
    ["passes it on by a relative path", "node hooks/on-stop.mjs checkouts/agentmemory/plugin/scripts/session-start.mjs", undefined],
    ["passes it on by a relative path to an absolute one", "node /home/me/run.mjs agentmemory/plugin/scripts/session-start.mjs", undefined],
    ["adds a flag", "node --inspect SCRIPT", undefined],
    ["loads it with a flag", "node --import=SCRIPT", undefined],
    ["loads it with a flag as an argument", "node", ["--import=SCRIPT"]],
    ["passes it to itself", "node SCRIPT SCRIPT", undefined],
    ["runs it between others", "node SCRIPT && ./notify.sh && node SCRIPT", undefined],
    ["does more before it, without a space", 'true&&/usr/bin/node "SCRIPT"', undefined],
    ["sets a variable for it", 'X=/usr/bin/node "SCRIPT"', undefined],
    ["finds the folder with another command", 'node "$(dirname /x)/agentmemory/plugin/scripts/session-start.mjs"', undefined],
    ["gives a whole command and arguments", "node SCRIPT", ["x"]],
  ])("keeps a command of the user's own that %s", (_, command, args) => {
    const home = mkdtempSync(join(tmpdir(), "own-command-"));
    const installed = pluginAt(home, "node_modules", "@agentmemory", "agentmemory");
    for (const [scripts, pluginRoot] of [
      ["/opt/homebrew/lib/node_modules/@agentmemory/agentmemory/plugin", PLUGIN_ROOT],
      [COMMAND_ROOT, PLUGIN_ROOT],
      [installed.split(sep).join("/"), installed],
    ]) {
      const fill = (text: string) => text.replaceAll("SCRIPT", `${scripts}/scripts/session-start.mjs`);
      const own = { hooks: [{ type: "command", command: fill(command), ...(args && { args: args.map(fill) }) }] };
      const fresh = buildMergedHooks(null, pluginRoot).hooks["SessionStart"]!;
      expect(buildMergedHooks({ hooks: { SessionStart: [own] } }, pluginRoot).hooks["SessionStart"]).toEqual([own, ...fresh]);
    }
    rmSync(home, { recursive: true, force: true });
  });

  it("knows a checkout by its package, whatever the folder is called, and no other script beside ours", () => {
    const home = mkdtempSync(join(tmpdir(), "checkouts-"));
    const fresh = buildMergedHooks(null, PLUGIN_ROOT).hooks["Stop"]!;
    const keeps = (folder: string, name: string | null, script = "stop.mjs"): boolean => {
      const root = join(home, folder);
      mkdirSync(root, { recursive: true });
      if (name) writeFileSync(join(root, "package.json"), JSON.stringify({ name }));
      const entry = { hooks: [{ type: "command", command: "node", args: [join(root, "plugin", "scripts", script)] }] };
      const merged = buildMergedHooks({ hooks: { Stop: [entry] } }, PLUGIN_ROOT).hooks["Stop"]!;
      const kept = merged.length > fresh.length;
      expect(merged).toEqual(kept ? [entry, ...fresh] : fresh);
      return kept;
    };
    expect(keeps("agentmemory-main", "@agentmemory/agentmemory")).toBe(false);
    expect(keeps("gone/agentmemory", null)).toBe(false);
    expect(keeps("other/agentmemory", "somebody-elses-package")).toBe(true);
    expect(keeps("gone/elsewhere", null)).toBe(true);
    mkdirSync(join(home, "not-a-package", "agentmemory", "plugin", "scripts"), { recursive: true });
    expect(keeps("not-a-package/agentmemory", null)).toBe(true);
    expect(keeps("mine/agentmemory", "@agentmemory/agentmemory", "post-to-slack.mjs")).toBe(true);
    rmSync(home, { recursive: true, force: true });
  });

  it("lists every script that a manifest registers", () => {
    const registered = ["hooks.json", "hooks.codex.json", "hooks.droid.json", "hooks.devin.json"].flatMap((file) =>
      [...readFileSync(join(PLUGIN_ROOT, "hooks", file), "utf-8").matchAll(/\/scripts\/([\w-]+)\.mjs/g)].map(([, name]) => name));
    expect([...new Set(registered)].sort()).toEqual([...HOOK_SCRIPTS].sort());
  });

  it("leaves parts of the settings that it cannot read as they are", () => {
    const odd = { hooks: { Stop: null, SessionStart: [{ matcher: "Bash" }, { hooks: [null] }] } } as unknown as HookManifest;
    const merged = buildMergedHooks(odd, PLUGIN_ROOT);
    const fresh = buildMergedHooks(null, PLUGIN_ROOT);
    expect(merged.hooks["Stop"]).toEqual(fresh.hooks["Stop"]);
    expect(merged.hooks["SessionStart"]).toEqual([{ matcher: "Bash" }, { hooks: [null] }, ...fresh.hooks["SessionStart"]!]);
  });

  it("knows its own hooks in a folder with a dollar sign", () => {
    const home = mkdtempSync(join(tmpdir(), "cash$-"));
    const root = pluginAt(home, "app$(1)");
    const once = buildMergedHooks(null, root);
    expect(buildMergedHooks(once, root)).toEqual(once);
    rmSync(home, { recursive: true, force: true });
  });

  it("keeps an event that somebody emptied, and a switch beside the events", () => {
    const existing = { hooks: { Notification: [], Stop: [], hooksDisabled: true } } as unknown as HookManifest;
    const { hooks } = buildMergedHooks(existing, PLUGIN_ROOT);
    expect(hooks).toMatchObject({ Notification: [], hooksDisabled: true });
    expect(hooks["Stop"]).toEqual(buildMergedHooks(null, PLUGIN_ROOT).hooks["Stop"]);
  });

  it("replaces what an early release wrote without quotes into a folder with a space", () => {
    const root = pluginAt(mkdtempSync(join(tmpdir(), "Ada Byron-")));
    const entry = (command: string) => ({ hooks: [{ type: "command", command }] });
    const old = entry(`node ${root}/scripts/stop.mjs`);
    const own = entry(`node ${root}/scripts/stop.mjs ${root}/scripts/stop.mjs`);
    const fresh = buildMergedHooks(null, root).hooks["Stop"]!;
    expect(buildMergedHooks({ hooks: { Stop: [old, own] } }, root).hooks["Stop"]).toEqual([own, ...fresh]);

    const other = join(dirname(root), "agentmemory", "plugin", "scripts");
    const elsewhere = entry(`node ${other}/stop.mjs`);
    expect(buildMergedHooks({ hooks: { Stop: [elsewhere] } }, root).hooks["Stop"]).toEqual([elsewhere, ...fresh]);
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, "stop.mjs"), "");
    writeFileSync(join(dirname(root), "agentmemory", "package.json"), '{ "name": "@agentmemory/agentmemory" }');
    expect(buildMergedHooks({ hooks: { Stop: [elsewhere] } }, root).hooks["Stop"]).toEqual(fresh);
    rmSync(dirname(root), { recursive: true, force: true });
  });

  it("re-install preserves unrelated user entries", () => {
    const userEntry = {
      hooks: [{ type: "command", command: "echo user-untouchable" }],
    };
    const withUser: HookManifest = {
      hooks: {
        SessionStart: [userEntry],
        Stop: [{ hooks: [{ type: "command", command: "echo also-user" }] }],
      },
    };
    const installed = buildMergedHooks(withUser, PLUGIN_ROOT);
    const reinstalled = buildMergedHooks(installed, PLUGIN_ROOT);
    expect(
      reinstalled.hooks["SessionStart"]!.some((e) =>
        e.hooks.some((h) => h.command === "echo user-untouchable"),
      ),
    ).toBe(true);
    expect(
      reinstalled.hooks["Stop"]!.some((e) =>
        e.hooks.some((h) => h.command === "echo also-user"),
      ),
    ).toBe(true);
  });

  it("handles empty existing manifest object", () => {
    const merged = buildMergedHooks({ hooks: {} }, PLUGIN_ROOT);
    expect(Object.keys(merged.hooks).length).toBeGreaterThan(0);
  });
});

describe("buildMergedHooks file round-trip", () => {
  it("produces JSON that parses back to a structurally equivalent manifest", () => {
    const dir = join(tmpdir(), `agentmemory-codex-hooks-${process.pid}-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "hooks.json");
    try {
      const merged = buildMergedHooks(null, PLUGIN_ROOT);
      writeFileSync(path, `${JSON.stringify(merged, null, 2)}\n`, "utf-8");
      const reread = JSON.parse(readFileSync(path, "utf-8")) as HookManifest;
      expect(Object.keys(reread.hooks).sort()).toEqual(Object.keys(merged.hooks).sort());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("connect codex --with-hooks on an already-wired config", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "am-codex-wired-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    rmSync(home, { recursive: true, force: true });
  });

  it("installs the requested hooks and reports them before returning already-wired", async () => {
    const { adapter } = await import("../src/cli/connect/codex.js");
    expect(await adapter.install({ dryRun: false, force: false })).toMatchObject({ kind: "installed" });
    const hooksPath = join(home, ".codex", "hooks.json");
    expect(existsSync(hooksPath)).toBe(false);

    const result = await adapter.install({ dryRun: false, force: false, withHooks: true });
    expect(result).toMatchObject({ kind: "already-wired", hooks: "installed" });
    const hooks = JSON.parse(readFileSync(hooksPath, "utf-8")) as HookManifest;
    expect(Object.keys(hooks.hooks)).toContain("SessionStart");

    writeFileSync(hooksPath, JSON.stringify({ description: "mine", ...hooks }));
    await adapter.install({ dryRun: false, force: false, withHooks: true });
    expect(JSON.parse(readFileSync(hooksPath, "utf-8"))).toEqual({ description: "mine", ...hooks });
  });
});
