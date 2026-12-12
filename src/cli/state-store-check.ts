import { parse } from "yaml";
import { isAbsolute, win32 } from "node:path";
import { engineFlushWaitMs } from "./engine-config.js";

export type StateStoreCheck =
  | { ok: true; kind: "redis" }
  | { ok: true; kind: "file"; path: string; flushed: boolean }
  | { ok: true; kind: "unverified"; reason: string }
  | { ok: false; path?: string; problem: string };

export type StateStoreRuntime = {
  workerUptimeMs: number;
  exists: (path: string) => boolean;
  platform?: NodeJS.Platform;
};

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function inspectStateStore(composeText: string, runtime: StateStoreRuntime): StateStoreCheck {
  let parsed: unknown;
  try {
    parsed = parse(composeText);
  } catch (error) {
    return { ok: false, problem: `the Worker Compose file could not be parsed: ${error instanceof Error ? error.message : String(error)}` };
  }
  const adapter = record(record(record(record(record(parsed)?.containers)?.state)?.config_override)?.adapter);
  if (!adapter) return { ok: false, problem: "the Worker Compose file has no state adapter, so the engine keeps state in memory only" };
  if (adapter.name === "redis") return { ok: true, kind: "redis" };
  const config = record(adapter.config) ?? {};
  if (adapter.name !== "kv" || config.store_method !== "file_based") {
    return { ok: false, problem: `the state adapter is ${String(adapter.name)} with store_method ${String(config.store_method)}, which keeps state in memory only` };
  }
  const path = config.file_path;
  if (typeof path !== "string" || path.trim() === "") {
    return { ok: false, problem: "the file-based state adapter has no file_path, so the engine keeps state in memory only" };
  }
  if (!((runtime.platform ?? process.platform) === "win32" ? win32.isAbsolute(path) : isAbsolute(path))) {
    return { ok: false, path, problem: `the state file_path ${path} is relative, so it resolves against whatever directory the engine was started from` };
  }
  const flushed = runtime.exists(path);
  if (!flushed && runtime.workerUptimeMs > engineFlushWaitMs("file", [composeText])) {
    return { ok: false, path, problem: `the worker has been writing state but nothing reached ${path}, so the engine is running on an in-memory store and a restart will lose it` };
  }
  return { ok: true, kind: "file", path, flushed };
}

export function stateStoreLabel(check: Extract<StateStoreCheck, { ok: true }>): string {
  if (check.kind === "redis") return "redis";
  if (check.kind === "file") return check.path;
  return `unverified (${check.reason})`;
}

export type StateStoreTarget = { baseUrl: string; targetArgs: string; startCommand: string };

export function stateStoreFix(check: Extract<StateStoreCheck, { ok: false }>, target: StateStoreTarget): string {
  const writable = check.path ? ` Make sure ${check.path} is writable by the user running agentmemory, then` : " Then";
  return `Before restarting, save what the engine holds with GET ${target.baseUrl}/agentmemory/export and check the backup is complete.${writable} run agentmemory stop${target.targetArgs}, start again with: ${target.startCommand}, and restore the backup with POST ${target.baseUrl}/agentmemory/import. Use "merge" for ordinary backups and "skip" for Codex lifecycle backups or any backup containing a session with codexNativeCapture. For paginated exports, always save codexCaptureExclusions first. In ordinary stores, page sessions and ordinary summaries separately. For bound, revision 2 or mixed stores, page sessions and summaries together without collection limits. Export other collections separately. See docs/reliability/state-storage.md for the steps.`;
}
