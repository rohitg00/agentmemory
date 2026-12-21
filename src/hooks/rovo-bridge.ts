#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Rovo CLI bridge. Rovo runs the commands listed under `eventHooks.events`
// in ~/.rovo/config.yml through a shell, with one JSON object on stdin:
//
//   { session_id, transcript_path, cwd, timestamp, hook_event_name, attributes }
//
// The event data sits under `attributes`, so the canonical hooks cannot be
// listed there directly:
//   on_user_prompt   attributes.user_prompt
//   on_tool_start    attributes.tool_calls[{ tool_name, tool_args, tool_call_id }]
//   on_tool_end      attributes.tool_results[{ tool_name, tool_call_id }] (no output)
//   on_complete      attributes.status; transcript_path is a temporary
//                    pydantic-ai `{ message_history: [...] }` file that Rovo
//                    deletes once the hooks have run
//   on_session_start, on_session_end   attributes {}
// Rovo parses hook stdout as JSON, so every path here answers `{}`.
//
// Invoked as: node rovo-bridge.mjs (the event comes from hook_event_name)
// Verified against Rovo CLI 202612.18.1.

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));

// Rovo's built-in tools, mapped onto the names the capture pipeline already
// classifies (read/edit/write/grep/glob). bash and the rest pass through.
const TOOL_NAME_MAP = new Map<string, string>([
  ["open_files", "read"],
  ["expand_code_chunks", "read"],
  ["create_file", "write"],
  ["find_and_replace_code", "edit"],
  ["grep", "grep"],
  ["expand_folder", "glob"],
]);

// The single-path keys the capture pipeline reads, filled from Rovo's own.
const ARG_KEY_MAP: Record<string, string> = {
  folder_path: "path",
  content_pattern: "pattern",
};

// One JSON document, not JSONL, so it has to be read whole. Skip anything
// larger rather than stall the agent.
const TRANSCRIPT_MAX_BYTES = 8 * 1024 * 1024;

type Json = Record<string, unknown>;

function asObject(value: unknown): Json | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : undefined;
}

function firstString(...values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === "string" && v.length > 0) return v;
  }
  return undefined;
}

function normalizeToolArgs(args: Json | undefined): Json {
  if (!args) return {};
  const out: Json = { ...args };
  for (const [from, to] of Object.entries(ARG_KEY_MAP)) {
    if (out[to] === undefined && args[from] !== undefined) out[to] = args[from];
  }
  const paths = args["file_paths"];
  if (out["file_path"] === undefined && Array.isArray(paths) && typeof paths[0] === "string") {
    out["file_path"] = paths[0];
  }
  return out;
}

// The text of the last model response in Rovo's transcript, or undefined
// when the turn ended without one.
export function lastAssistantText(transcriptPath: unknown): string | undefined {
  if (typeof transcriptPath !== "string" || !transcriptPath) return undefined;
  try {
    if (statSync(transcriptPath).size > TRANSCRIPT_MAX_BYTES) return undefined;
    const history = asObject(JSON.parse(readFileSync(transcriptPath, "utf8")))?.["message_history"];
    if (!Array.isArray(history)) return undefined;
    for (let i = history.length - 1; i >= 0; i--) {
      const message = asObject(history[i]);
      if (!message) continue;
      // A request after the last response (a new prompt or a tool return)
      // means the turn ended before the model wrote any text.
      if (message["kind"] === "request") return undefined;
      if (message["kind"] !== "response" || !Array.isArray(message["parts"])) continue;
      const text = (message["parts"] as unknown[])
        .map(asObject)
        .filter((part) => part?.["part_kind"] === "text" && typeof part["content"] === "string")
        .map((part) => part!["content"] as string)
        .join("")
        .trim();
      if (text) return text;
    }
  } catch {
    // Missing or unreadable transcript: nothing to add.
  }
  return undefined;
}

function base(raw: Json): Json {
  return {
    ...raw,
    session_id: firstString(raw["session_id"], raw["sessionId"]) ?? "unknown",
    cwd: firstString(raw["cwd"]) ?? process.cwd(),
  };
}

function toolCapture(raw: Json, call: Json): Json {
  const rawName = firstString(call["tool_name"]);
  const out: Json = { ...base(raw), tool_input: normalizeToolArgs(asObject(call["tool_args"])) };
  if (rawName) {
    out["tool_name"] = TOOL_NAME_MAP.get(rawName) ?? rawName;
    // Keep the name Rovo used so observations trace back to the real tool.
    out["native_tool_name"] = rawName;
  }
  const callId = firstString(call["tool_call_id"]);
  if (callId) out["tool_use_id"] = callId;
  return out;
}

export type Capture = { script: string; payload: Json };

// The bundled hooks a Rovo event runs, each with the flat snake_case
// payload that hook reads. Tool calls are captured at on_tool_start:
// on_tool_end carries neither the arguments nor the output.
export function capturesFor(raw: Json): Capture[] {
  const attributes = asObject(raw["attributes"]) ?? {};
  switch (raw["hook_event_name"]) {
    case "on_session_start":
      return [{ script: "session-start.mjs", payload: base(raw) }];
    case "on_user_prompt": {
      const prompt = firstString(attributes["user_prompt"]);
      return prompt ? [{ script: "prompt-submit.mjs", payload: { ...base(raw), prompt } }] : [];
    }
    case "on_tool_start": {
      const calls = Array.isArray(attributes["tool_calls"]) ? attributes["tool_calls"] : [];
      return calls.flatMap((call) => {
        const entry = asObject(call);
        return entry ? [{ script: "post-tool-use.mjs", payload: toolCapture(raw, entry) }] : [];
      });
    }
    case "on_complete": {
      const reply = lastAssistantText(raw["transcript_path"]);
      return [{
        script: "stop.mjs",
        payload: { ...base(raw), ...(reply ? { last_assistant_message: reply } : {}) },
      }];
    }
    case "on_session_end":
      return [{ script: "session-end.mjs", payload: base(raw) }];
    default:
      return [];
  }
}

// JSON with every non-ASCII character escaped. The bundled hooks decode
// stdin chunk by chunk, which would break a character split between two
// reads of a large payload.
function asciiJson(value: unknown): string {
  return JSON.stringify(value).replace(
    /[\u0080-\uffff]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

async function main(): Promise<void> {
  // Decode as one stream so a character split across chunks survives.
  process.stdin.setEncoding("utf8");
  let input = "";
  for await (const chunk of process.stdin) {
    input += chunk;
  }

  let raw: unknown;
  try {
    raw = JSON.parse(input);
  } catch {
    return;
  }
  const event = asObject(raw);
  if (!event) return;

  for (const { script, payload } of capturesFor(event)) {
    // Synchronous so this process outlives the capture requests. Each
    // bundled hook caps its own run time, which bounds the wait here.
    spawnSync(process.execPath, [join(SCRIPTS_DIR, script)], {
      input: asciiJson(payload),
      stdio: ["pipe", "ignore", "ignore"],
      windowsHide: true,
    });
  }
}

// Guarded so tests can import the helpers above without blocking on stdin.
const invokedDirectly =
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  main()
    .catch(() => undefined)
    .then(() => {
      // Answer even when the payload was unreadable or a capture failed.
      process.stdout.write("{}");
      process.exit(0);
    });
}
