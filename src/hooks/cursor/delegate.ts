import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { isCaptureDeniedHere, physicalPath } from "../_capture-paths.js";
import { reportedWorkspacePaths, resolveWorkspace } from "./workspace.js";

// Cursor fires camelCase lifecycle events; each one maps to the canonical
// hook compiled from src/hooks/*.ts. Keep this table the only place that
// knows Cursor's naming — everything downstream is the shared hook.
export const HOOK_MAP = {
  sessionStart: "session-start.mjs",
  beforeSubmitPrompt: "prompt-submit.mjs",
  preToolUse: "pre-tool-use.mjs",
  postToolUse: "post-tool-use.mjs",
  postToolUseFailure: "post-tool-failure.mjs",
  preCompact: "pre-compact.mjs",
  subagentStart: "subagent-start.mjs",
  subagentStop: "subagent-stop.mjs",
  stop: "stop.mjs",
  sessionEnd: "session-end.mjs",
} as const;

export type CursorHookKey = keyof typeof HOOK_MAP;

export function isCursorHookKey(value: unknown): value is CursorHookKey {
  return typeof value === "string" && Object.hasOwn(HOOK_MAP, value);
}

// stop/sessionEnd fan out to summarize + consolidate on the daemon side, so
// they get a longer leash than the interactive hooks.
const SLOW_HOOKS = new Set<CursorHookKey>(["stop", "sessionEnd"]);

export type HookPayload = Record<string, unknown>;

export interface DelegateOptions {
  // Tests run against src/, where the canonical .mjs files do not sit one
  // level up. Bundled output resolves it correctly on its own.
  officialDir?: string;
}

// Bundled to plugin/scripts/cursor/<entry>.mjs, so the canonical hooks are
// exactly one directory up.
function defaultOfficialDir(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "..");
}

export function enrichPayload(data: HookPayload): {
  project: string;
  payload: HookPayload;
} {
  const { project: resolvedProject, cwd } = resolveWorkspace(data);
  const project = process.env["AGENTMEMORY_PROJECT_NAME"]?.trim() || resolvedProject;
  return {
    project,
    payload: {
      ...data,
      session_id: data["session_id"] ?? data["sessionId"] ?? data["conversation_id"],
      cwd,
      project,
    },
  };
}

// The hook checks the resolved workspace. That is a placeholder when Cursor has no workspace, and a parent folder
// when the session's own folder was deleted, so in both cases the folder Cursor reported is checked here.
function isReportedFolderDenied(data: HookPayload, resolvedCwd: unknown): boolean {
  const paths = reportedWorkspacePaths(data).filter((path): path is string => typeof path === "string" && isAbsolute(path));
  if (typeof resolvedCwd !== "string" || !isAbsolute(resolvedCwd)) {
    return paths.length ? paths.some(cwd => isCaptureDeniedHere({ cwd })) : isCaptureDeniedHere(data);
  }
  return paths.some(reported => {
    if (reported === resolvedCwd || existsSync(reported)) return false;
    // Ignore stale paths outside the recovered workspace.
    const inside = relative(physicalPath(resolvedCwd), physicalPath(reported));
    return !isAbsolute(inside) && !/^\.\.(?:[\\/]|$)/.test(inside) && isCaptureDeniedHere({ cwd: reported });
  });
}

export function delegateHook(
  hookKey: CursorHookKey,
  data: HookPayload,
  options: DelegateOptions = {},
): number {
  const script = HOOK_MAP[hookKey];
  const scriptPath = join(options.officialDir ?? defaultOfficialDir(), script);

  // Checked explicitly rather than left to the spawn: node starts fine and
  // then exits 1 with a module-not-found stack, which the block below would
  // forward as a deliberate non-zero decision from the hook, and which lands
  // a Node stack trace in Cursor's hook log. This is a real installation
  // state -- the plugin ships built .mjs, so a source checkout that has not
  // run `npm run build` hits it -- and it deserves an answer the user can act
  // on rather than a stack trace.
  if (!existsSync(scriptPath)) {
    console.error(
      `[agentmemory] cursor hook "${hookKey}": canonical hook not found at ${scriptPath}.` +
        ` Run \`npm run build\` in the agentmemory checkout.`,
    );
    return 0;
  }

  const { project, payload } = enrichPayload(data);
  if (isReportedFolderDenied(data, payload.cwd)) return 0;
  if (hookKey === "subagentStop") {
    payload.agent_type ||= data.agentType || data.agentDisplayName || data.agentName || data.subagent_type;
    payload.last_assistant_message ??= data.response ?? data.summary;
  }

  const child = spawnSync(process.execPath, [scriptPath], {
    input: JSON.stringify(payload),
    // resolveProject() in the canonical hooks reads this before falling back
    // to git/cwd, which is how the Cursor-specific resolution wins.
    env: { ...process.env, AGENTMEMORY_PROJECT_NAME: project },
    encoding: "utf-8",
    maxBuffer: 10 * 1024 * 1024,
    timeout: SLOW_HOOKS.has(hookKey) ? 180000 : 30000,
  });

  if (child.stdout) process.stdout.write(child.stdout);
  if (child.stderr) process.stderr.write(child.stderr);

  // spawnSync reports a failure to launch (missing script, timeout kill) as
  // status === null, so `status ?? 0` would announce success and lose the
  // observation silently -- the exact failure mode that makes a memory hook
  // untrustworthy. Say so on stderr, but still exit 0: agentmemory is a
  // passive recorder and must never block the editor. A genuine non-zero
  // exit from the canonical hook is a real decision and is passed through.
  if (child.error) {
    console.error(
      `[agentmemory] cursor hook "${hookKey}" could not run ${script}: ${child.error.message}`,
    );
    return 0;
  }
  if (child.signal) {
    console.error(
      `[agentmemory] cursor hook "${hookKey}" (${script}) was killed by ${child.signal}` +
        ` -- treating as no-op`,
    );
    return 0;
  }
  return child.status ?? 0;
}
