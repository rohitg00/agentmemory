#!/usr/bin/env node
import { spawn } from "node:child_process";
import { open } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { truncateText } from "./_capture-filter.js";
import { resolveProject, hookCwd } from "./_project.js";
import { REST_URL, authHeaders, captureObservation, isDrainChild, runDrainChild, transportBlocked, withEventId } from "./_capture.js";

function isSdkChildContext(payload: unknown): boolean {
  if (process.env["AGENTMEMORY_SDK_CHILD"] === "1") return true;
  if (!payload || typeof payload !== "object") return false;
  return (payload as { entrypoint?: unknown }).entrypoint === "sdk-ts";
}

type TranscriptBlock = { type?: string; text?: string };
type TranscriptLine = {
  role?: string;
  type?: string;
  source?: string;
  content?: unknown;
  isSidechain?: boolean;
  isMeta?: boolean;
  isCompactSummary?: boolean;
  promptId?: string;
  timestamp?: string;
  message?: { role?: string; content?: string | TranscriptBlock[] };
};

type TranscriptPrompt = { prompt: string; promptId?: string; timestamp?: string };

const HARNESS_TEXT =
  /^(?:<(?:command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat|bash-input|bash-stdout|bash-stderr|task-notification|system-reminder|ci-monitor-event|cross-session-message|scheduled-task)(?=[\s>])|\[Request interrupted)/;

function isUserTurn(msg: TranscriptLine): boolean {
  if (msg.isSidechain || msg.isMeta || msg.isCompactSummary) return false;
  return (
    msg.role === "user" || msg.type === "user" || msg.message?.role === "user"
  );
}

function promptText(raw: string): string {
  const m = raw.match(/<user_query>\n?([\s\S]*?)\n?<\/user_query>/);
  const text = (m ? m[1] : raw).trim();
  return HARNESS_TEXT.test(text) ? "" : text;
}

function turnTexts(content: string | TranscriptBlock[] | undefined): string[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  const texts: string[] = [];
  for (const block of content) {
    if (block?.type === "text" && typeof block.text === "string") {
      texts.push(block.text);
    }
  }
  return texts;
}

async function extractTranscriptPrompts(data: Record<string, unknown>): Promise<TranscriptPrompt[]> {
  const path = data.transcript_path;
  if (typeof path !== "string" || !path.endsWith(".jsonl")) return [];
  let file;
  try {
    file = await open(path, "r");
  } catch {
    return [];
  }
  const prompts: TranscriptPrompt[] = [];
  const consumeLine = (line: string) => {
    if (!line.trim()) return;
    let msg: TranscriptLine;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.type === "USER_INPUT" && msg.source === "USER_EXPLICIT" && typeof msg.content === "string") {
      const match = msg.content.match(/<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/);
      const text = (match ? match[1] : msg.content).trim();
      if (text) prompts.push({ prompt: truncateText(text, 8000) });
      return;
    }
    if (!isUserTurn(msg)) return;
    const texts = turnTexts(msg.message?.content).map(promptText).filter(Boolean);
    const promptId = typeof msg.promptId === "string" ? msg.promptId : undefined;
    const timestamp = typeof msg.timestamp === "string" ? msg.timestamp : undefined;
    for (const text of promptId ? [texts.join("\n\n")].filter(Boolean) : texts) {
      prompts.push({ prompt: truncateText(text, 8000), promptId, timestamp });
      if (prompts.length >= 50) break;
    }
  };
  try {
    const decoder = new StringDecoder("utf8");
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let buffered = "";
    let capped = false;
    while (!capped) {
      const { bytesRead } = await file.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      buffered += decoder.write(chunk.subarray(0, bytesRead));
      let newline = buffered.indexOf("\n");
      while (newline !== -1) {
        consumeLine(buffered.slice(0, newline));
        buffered = buffered.slice(newline + 1);
        if (prompts.length >= 50) {
          capped = true;
          break;
        }
        newline = buffered.indexOf("\n");
      }
    }
    if (!capped) {
      buffered += decoder.end();
      if (buffered) consumeLine(buffered);
    }
  } catch {
    return [];
  } finally {
    await file.close().catch(() => {});
  }
  return prompts;
}

const WORKER_ENV = "AGENTMEMORY_SESSION_END_WORKER";

function handOff(input: string): Promise<boolean> {
  if (process.env[WORKER_ENV] === "1" || !process.argv[1]) return Promise.resolve(false);
  return new Promise((resolve) => {
    try {
      const child = spawn(process.execPath, [process.argv[1]], {
        detached: true,
        stdio: ["pipe", "ignore", "ignore"],
        windowsHide: true,
        env: { ...process.env, [WORKER_ENV]: "1" },
      });
      child.on("error", () => resolve(false));
      child.stdin.on("error", () => resolve(false));
      child.once("spawn", () => {
        child.stdin.end(input, () => {
          child.unref();
          resolve(true);
        });
      });
    } catch {
      resolve(false);
    }
  });
}

async function main() {
  if (isDrainChild()) return runDrainChild();
  let input = "";
  for await (const chunk of process.stdin) {
    input += chunk;
  }

  let data: Record<string, unknown>;
  try {
    data = JSON.parse(input);
  } catch {
    return;
  }

  if (!data || typeof data !== "object") return;
  if (isSdkChildContext(data)) return;
  if (data.hook_event_name === "SessionEnd" && (await handOff(input))) return;

  const sessionId = ((data.session_id || data.sessionId || data.conversation_id) as string) || "unknown";

  const transcriptPrompts = await extractTranscriptPrompts(data);
  if (transcriptPrompts.length > 0) {
    const cwd = hookCwd(data) || process.cwd();
    const project = resolveProject(cwd);
    const timestamp = new Date().toISOString();
    await Promise.allSettled(
      transcriptPrompts.map(({ prompt, promptId, timestamp: at }, index) =>
        captureObservation(
          withEventId(
            { hookType: "prompt_submit", sessionId, project, cwd, timestamp: at ?? timestamp, data: { prompt, backfill: true } },
            promptId ? { prompt_id: promptId } : {},
            { source: "transcript", transcript: data.transcript_path, index, prompt },
            { stable: true },
          ),
          3000,
        ),
      ),
    );
  }

  if (transportBlocked()) {
    setTimeout(() => process.exit(0), 1500).unref();
    return;
  }

  fetch(`${REST_URL}/agentmemory/session/end`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ sessionId, final: true }),
    signal: AbortSignal.timeout(30000),
  }).catch(() => {});

  if (process.env["CLAUDE_MEMORY_BRIDGE"] === "true") {
    fetch(`${REST_URL}/agentmemory/claude-bridge/sync`, {
      method: "POST",
      headers: authHeaders(),
      signal: AbortSignal.timeout(30000),
    }).catch(() => {});
  }

  setTimeout(() => process.exit(0), 1500).unref();
}

main().catch(() => process.exit(0));
