import { existsSync, realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { basename, dirname, resolve } from "node:path";
import type { HookType, RawObservation } from "../types.js";
import { fingerprintId, generateId } from "../state/schema.js";
import { normalizeFileCwd } from "../functions/observation-source.js";
import { hasLoneSurrogate, safeSessionId } from "../utils/utf16.js";

interface JsonlEntry {
  type?: string;
  uuid?: string;
  sessionId?: string;
  timestamp?: string;
  cwd?: string;
  message?: {
    role?: string;
    content?: unknown;
  };
  toolUseResult?: unknown;
  [k: string]: unknown;
}

export interface ParsedTranscript {
  sessionId: string;
  pathSessionId?: string;
  project: string;
  cwd: string;
  startedAt: string;
  endedAt: string;
  observations: RawObservation[];
  // Only the prefix before the first source timestamp uses the import clock.
  generatedTimeCount: number;
}

// Memoized per import run: transcripts repeat the same cwd on every line.
const projectByCwd = new Map<string, string>();

function repositoryRoot(dir: string, top: string, gitDir?: string, commonDir?: string): string {
  if (!gitDir || !commonDir) return top;
  const physical = realpathSync(dir);
  const common = resolve(physical, commonDir);
  if (resolve(physical, gitDir) === common || basename(common) !== ".git") return top;
  return dirname(common);
}

function deriveProject(cwd: string): string {
  if (!cwd) return "unknown";
  const cached = projectByCwd.get(cwd);
  if (cached) return cached;
  let name = "";
  // When the recorded cwd still exists on this machine, resolve the git
  // repository basename so a subdirectory session scopes to the repository
  // name, matching the hooks' resolveProject. Historical or cross-platform
  // paths fall back to the basename below. No env override here: a bulk
  // import spans many projects, so a global name would mislabel them all.
  if (existsSync(cwd)) {
    try {
      const [top, gitDir, commonDir] = execFileSync(
        "git",
        ["rev-parse", "--show-toplevel", "--git-dir", "--git-common-dir"],
        {
          cwd,
          stdio: ["ignore", "pipe", "ignore"],
          encoding: "utf8",
        },
      )
        .trim()
        .split(/\r?\n/);
      if (top) name = basename(repositoryRoot(cwd, top, gitDir, commonDir));
    } catch {
      // not a git repo
    }
  }
  if (!name) {
    // Split on both separators so a Windows-recorded cwd yields its basename
    // instead of the whole raw path becoming the project scope.
    const parts = cwd.split(/[\\/]+/).filter(Boolean);
    name = parts[parts.length - 1] || "unknown";
  }
  projectByCwd.set(cwd, name);
  return name;
}

function toText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    if (entry.type === "text" && typeof entry.text === "string") {
      parts.push(entry.text);
    }
  }
  return parts.join("\n");
}

function extractToolUses(content: unknown): Array<{ id: string; name: string; input: unknown }> {
  if (!Array.isArray(content)) return [];
  const out: Array<{ id: string; name: string; input: unknown }> = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    if (entry.type === "tool_use") {
      out.push({
        id: typeof entry.id === "string" ? entry.id : "",
        name: typeof entry.name === "string" ? entry.name : "unknown",
        input: entry.input,
      });
    }
  }
  return out;
}

function extractToolResults(content: unknown): Array<{ toolUseId: string; output: unknown; isError: boolean }> {
  if (!Array.isArray(content)) return [];
  const out: Array<{ toolUseId: string; output: unknown; isError: boolean }> = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    if (entry.type === "tool_result") {
      out.push({
        toolUseId: typeof entry.tool_use_id === "string" ? entry.tool_use_id : "",
        output: entry.content,
        isError: entry.is_error === true,
      });
    }
  }
  return out;
}

export function parseJsonlText(text: string, fallbackSessionId?: string): ParsedTranscript {
  const lines = text.split("\n").filter((l) => l.trim().length > 0);
  const entries: JsonlEntry[] = [];
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object") entries.push(parsed as JsonlEntry);
    } catch {
      // skip malformed lines
    }
  }

  let sessionId = "";
  let sessionIdMalformed = false;
  let cwd = "";
  let ambiguousCwd = false;
  let firstTs = "";
  let lastTs = "";
  let generatedTimeCount = 0;

  const observations: RawObservation[] = [];

  for (const [index, entry] of entries.entries()) {
    let produced = 0;
    const nextId = () => {
      const seq = produced++;
      if (typeof entry.uuid === "string" && hasLoneSurrogate(entry.uuid)) {
        return fingerprintId("obs_utf16", `${JSON.stringify(entry.uuid)}:${seq}`);
      }
      if (entry.uuid == null && sessionIdMalformed) {
        return fingerprintId("obs_utf16", `${sessionId}:${index}:${seq}`);
      }
      return fingerprintId("obs", `${entry.uuid ?? `${sessionId}:${index}`}:${seq}`);
    };
    if (entry.sessionId && !sessionId) {
      sessionIdMalformed = hasLoneSurrogate(entry.sessionId);
      sessionId = safeSessionId(entry.sessionId);
    }
    // Validate before replay scrubs the raw data. A redaction is not a checkout path.
    const fileCwd = entry.cwd === undefined ? undefined : normalizeFileCwd(entry.cwd);
    if (fileCwd === null || (fileCwd && cwd && fileCwd !== cwd)) ambiguousCwd = true;
    if (fileCwd && !cwd) cwd = fileCwd;
    if (entry.timestamp) {
      if (!firstTs) firstTs = entry.timestamp;
      lastTs = entry.timestamp;
    }
    const ts = entry.timestamp || lastTs || new Date().toISOString();

    const role = entry.message?.role;
    const content = entry.message?.content;

    if (entry.type === "user" && role === "user") {
      const toolResults = extractToolResults(content);
      if (toolResults.length > 0) {
        for (const result of toolResults) {
          observations.push({
            id: nextId(),
            sessionId: sessionId || "imported",
            timestamp: ts,
            hookType: (result.isError ? "post_tool_failure" : "post_tool_use") as HookType,
            fileCwd,
            toolName: undefined,
            toolInput: { toolUseId: result.toolUseId },
            toolOutput: result.output,
            raw: entry,
          });
        }
      } else {
        const text = toText(content);
        if (text.trim().length > 0) {
          observations.push({
            id: nextId(),
            sessionId: sessionId || "imported",
            timestamp: ts,
            hookType: "prompt_submit" as HookType,
            userPrompt: text,
            raw: entry,
          });
        }
      }
    } else if (entry.type === "assistant" && role === "assistant") {
      const text = toText(content);
      const tools = extractToolUses(content);
      if (text.trim().length > 0) {
        observations.push({
          id: nextId(),
          sessionId: sessionId || "imported",
          timestamp: ts,
          hookType: "stop" as HookType,
          assistantResponse: text,
          raw: entry,
        });
      }
      for (const tool of tools) {
        observations.push({
          id: nextId(),
          sessionId: sessionId || "imported",
          timestamp: ts,
          hookType: "pre_tool_use" as HookType,
          fileCwd,
          toolName: tool.name,
          toolInput: tool.input,
          raw: { toolUseId: tool.id, entry },
        });
      }
    } else if (entry.type === "summary" || entry.type === "system") {
      // ignore meta entries
    }
    if (!lastTs) generatedTimeCount = observations.length;
  }

  const effectiveSessionId =
    sessionId || (fallbackSessionId ? safeSessionId(fallbackSessionId) : generateId("sess"));
  for (const obs of observations) {
    if (obs.sessionId === "imported") obs.sessionId = effectiveSessionId;
    if ("fileCwd" in obs && obs.fileCwd === undefined) {
      obs.fileCwd = ambiguousCwd || !cwd ? null : cwd;
    }
  }

  const nowIso = new Date().toISOString();
  return {
    sessionId: effectiveSessionId,
    ...(!sessionId && fallbackSessionId ? { pathSessionId: fallbackSessionId } : {}),
    project: deriveProject(cwd),
    cwd: cwd || process.cwd(),
    startedAt: firstTs || nowIso,
    endedAt: lastTs || nowIso,
    observations,
    generatedTimeCount,
  };
}
