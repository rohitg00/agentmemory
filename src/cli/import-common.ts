import { stripImportData, stripPrivateData } from "../functions/privacy.js";
import { resolveProject } from "../hooks/_project.js";
import { isLoopbackUrl, secretTransportAllowed } from "../secret-store.js";
import type { Memory } from "../types.js";
import { VERSION } from "../version.js";
import { embeddingStatusLabel } from "./embedding-status.js";

// Only pass the shell settings needed to find the executables and resolve the repository.
const toolEnvKeys = new Set([
  "PATH", "HOME", "USERPROFILE", "SYSTEMROOT", "COMSPEC", "PATHEXT", "APPDATA", "LOCALAPPDATA",
  "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "XDG_CONFIG_HOME", "XDG_CACHE_HOME",
  "XDG_DATA_HOME", "SSH_AUTH_SOCK", "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR",
  "GIT_CEILING_DIRECTORIES", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_TERMINAL_PROMPT",
]);

export function importCommandEnv(shellEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(shellEnv).filter(([name]) => toolEnvKeys.has(name.toUpperCase())));
}

export function clean(text = ""): string {
  return stripImportData(text).replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").trim();
}

export const importOptions = {
  project: { type: "string" }, limit: { type: "string" },
  "dry-run": { type: "boolean" }, "require-on-device": { type: "boolean" }, json: { type: "boolean" },
  port: { type: "string", multiple: true }, instance: { type: "string", multiple: true },
  "data-dir": { type: "string", multiple: true },
} as const;

export function validateTarget(base: string, dryRun: boolean, portValues?: string[], instances?: string[], dataDirs?: string[]) {
  if (dataDirs?.some(dir => !dir.trim())) {
    throw new Error("Specify a non-empty value for --data-dir.");
  }
  if (!dryRun && (!isLoopbackUrl(base) || !secretTransportAllowed(base))) {
    throw new Error("Import only supports a local AgentMemory server.");
  }
  if ((portValues?.length ?? 0) > 1 || (instances?.length ?? 0) > 1) {
    throw new Error("Specify --port and --instance at most once each.");
  }
  const port = portValues?.[0];
  if (port !== undefined && (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535)) {
    throw new Error("Use a valid --port (1 to 65535).");
  }
  const instance = instances?.[0];
  if (instance !== undefined && (!/^\d+$/.test(instance) || Number(instance) > 50)) {
    throw new Error("Use a valid --instance (0 to 50).");
  }
}

export function importProject(name: string | undefined, env: NodeJS.ProcessEnv): string {
  const project = (name ?? resolveProject(undefined, env)).trim();
  if (!project || /[\x00-\x1f\x7f-\x9f]/.test(project) || stripPrivateData(project) !== project) {
    throw new Error("Specify a valid --project name.");
  }
  return project;
}

const unconfirmedImport = "Import not confirmed. Some memories may already be saved. " +
  "Check Memories before retrying the same input and project.";

async function checkReceiver(base: string, secret: string | undefined, request: typeof fetch) {
  if (!secret) throw new Error("No local AgentMemory credential. Check the selected server and its credentials.");
  const headers = { Authorization: "Bearer " + secret };
  const signal = AbortSignal.timeout(5000);
  let live: Response | undefined;
  try {
    live = await request(base + "/agentmemory/livez", { redirect: "error", signal });
    const worker = live.ok && await live.json();
    if (worker?.service === "agentmemory" && worker.status === "ok") {
      const config = await request(base + "/agentmemory/config/flags", { headers, redirect: "error", signal });
      const body = config.ok && await config.json();
      const mode = embeddingStatusLabel(body?.embeddingProvider);
      if (Array.isArray(body?.flags) && !body.error && mode !== undefined) {
        return {
          headers, expectedEmbeddingProvider: mode ?? "none", supportsCheck: body.supportsImportEmbeddingCheck === true,
          isolatedAgent: body.isolatedImportAgentId as unknown,
        };
      }
    }
  } catch {
    // A failed probe never sent checkpoint text. Keep server diagnostics out of CLI output.
  }
  if (live?.status === 401 || live?.status === 403) {
    throw new Error("Liveness check denied. Use the direct AgentMemory REST port (Docker default 3111). No memories sent.");
  }
  throw new Error("Could not verify the local AgentMemory server and embedding mode. Check status and credentials. No memories sent.");
}

export async function saveMemories(
  base: string, secret: string | undefined, memories: Memory[], exportedAt: string, request: typeof fetch,
  requireOnDevice: boolean, fileImport = false,
) {
  const { headers, expectedEmbeddingProvider, supportsCheck, isolatedAgent } = await checkReceiver(base, secret, request);
  if (fileImport && isolatedAgent !== null) {
    if (typeof isolatedAgent !== "string" || !isolatedAgent.trim()) {
      throw new Error("Start the server from the same build to check agent isolation. No memories sent.");
    }
    if (memories.some(memory => memory.agentId !== isolatedAgent)) {
      throw new Error("Set AGENT_ID to match the isolated server, then preview again. No memories sent.");
    }
  }
  if (requireOnDevice && !supportsCheck) {
    throw new Error("Start the server from the same build to enforce --require-on-device. No memories sent.");
  }
  if (requireOnDevice && !/^(none|local \(\d+ dims\))$/.test(expectedEmbeddingProvider)) {
    throw new Error("--require-on-device needs keyword search or local embeddings. No memories sent.");
  }
  let imported = 0;
  let skipped = 0;
  for (let start = 0; start < memories.length; start += 50) {
    try {
      const result = await saveBatch(base, headers, expectedEmbeddingProvider, memories.slice(start, start + 50), exportedAt, request, fileImport);
      imported += result.imported;
      skipped += result.skipped;
    } catch (err) {
      if (!start) throw err;
      throw new Error(imported + " saved and " + skipped + " skipped before this batch. " +
        (err instanceof Error ? err.message : unconfirmedImport));
    }
  }
  return { imported, skipped };
}

async function saveBatch(
  base: string, headers: Record<string, string>, expectedEmbeddingProvider: string,
  memories: Memory[], exportedAt: string, request: typeof fetch, fileImport: boolean,
) {
  let response: Response;
  try {
    response = await request(base + "/agentmemory/import", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        strategy: "skip", expectedEmbeddingProvider, ...(fileImport ? { fileImport: true } : {}),
        exportData: { version: VERSION, exportedAt, sessions: [], observations: {}, summaries: [], memories },
      }),
    });
  } catch {
    throw new Error(unconfirmedImport);
  }
  if (!response.ok) {
    const uncertain = response.status >= 500 || response.status === 408;
    throw new Error("AgentMemory HTTP " + response.status + "." + (uncertain ? " " + unconfirmedImport : ""));
  }
  const result = await response.json().catch(() => null);
  if (result?.success === false && result.error === "import_agent_mismatch") {
    throw new Error("The isolated server rejected this batch. Check AGENT_ID and preview again.");
  }
  if (result?.success === false && result.error === "embedding_provider_changed") {
    throw new Error("The embedding provider changed. This batch was rejected. Check agentmemory status before retrying.");
  }
  if (result?.success !== true || !Number.isInteger(result.memories) || !Number.isInteger(result.skipped)
    || result.memories < 0 || result.skipped < 0 || result.memories + result.skipped !== memories.length) {
    throw new Error(unconfirmedImport);
  }
  return { imported: result.memories, skipped: result.skipped };
}
