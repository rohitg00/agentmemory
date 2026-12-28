#!/usr/bin/env node
import { readHookInput } from "./_input.js";
import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { truncateText } from "./_capture-filter.js";
import { BACKFILL_PROMPT_LIMIT, backfillPromptProof } from "../capture/event-id.js";
import { HARNESS_TEXT } from "../capture/harness-text.js";
import { stripPrivateData } from "../functions/privacy.js";
import { resolveProject, hookCwd } from "./_project.js";
import { isCaptureDeniedHere } from "./_capture-paths.js";
import { hookAgentId } from "./_endpoint.js";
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
  attachment?: {
    type?: string;
    commandMode?: string;
    origin?: { kind?: string };
    prompt?: string | TranscriptBlock[];
  };
};

type TranscriptPrompt = { prompt: string; promptId?: string; fullText?: string; proof?: string; timestamp?: string };

function isUserTurn(msg: TranscriptLine): boolean {
  // Claude Code logs a copy of each API request. It repeats prompts and wraps mid-turn messages in instructions to the model.
  if (msg.type === "api-request-blob") return false;
  if (msg.isSidechain || msg.isMeta || msg.isCompactSummary) return false;
  return (
    msg.role === "user" || msg.type === "user" || msg.message?.role === "user"
  );
}

// A message sent mid-turn has no user record, only this attachment holding what was typed.
// Join its blocks so a <private> span that crosses them is redacted as a whole.
function queuedPrompt(msg: TranscriptLine): string | undefined {
  const queued = msg.type === "attachment" && !msg.isSidechain && !msg.isMeta ? msg.attachment : undefined;
  if (queued?.type !== "queued_command" || queued.commandMode !== "prompt" || queued.origin?.kind !== "human") return undefined;
  return turnTexts(queued.prompt).join("\n\n").trim();
}

function promptText(raw: string, unwrap: boolean): string {
  const m = unwrap ? raw.match(/<user_query>\n?([\s\S]*?)\n?<\/user_query>/) : null;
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

const MAX_BACKFILL_PROMPTS = 50;

function linePrompts(line: string, limit: number): TranscriptPrompt[] {
  if (!line.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object") return [];
  const msg = parsed as TranscriptLine;
  if (msg.type === "USER_INPUT" && msg.source === "USER_EXPLICIT" && typeof msg.content === "string") {
    const match = msg.content.match(/<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/);
    const text = (match ? match[1] : msg.content).trim();
    return text ? [{ prompt: truncateText(text, BACKFILL_PROMPT_LIMIT) }] : [];
  }
  const queued = queuedPrompt(msg);
  if (queued === undefined && !isUserTurn(msg)) return [];
  const promptId = typeof msg.promptId === "string" ? msg.promptId : undefined;
  const texts = (queued === undefined ? turnTexts(msg.message?.content).map((text) => promptText(text, !promptId)) : [queued]).filter(Boolean);
  const timestamp = typeof msg.timestamp === "string" ? msg.timestamp : undefined;
  return (promptId ? [texts.join("\n\n")].filter(Boolean) : texts).slice(0, limit).flatMap((text) => {
    const scrubbed = text.length > BACKFILL_PROMPT_LIMIT ? stripPrivateData(text) : text;
    // Queued messages have no prompt ID, so the server could not match a cut one to its live capture.
    if (queued !== undefined && scrubbed.length > BACKFILL_PROMPT_LIMIT) return [];
    return [{
      prompt: truncateText(text, BACKFILL_PROMPT_LIMIT),
      promptId,
      fullText: text,
      proof: scrubbed.length > BACKFILL_PROMPT_LIMIT ? backfillPromptProof(scrubbed) : undefined,
      timestamp,
    }];
  });
}

function decodeRecord(parts: Buffer[]): string {
  const text = Buffer.concat(parts).toString("utf8");
  return text.endsWith("\r") ? text.slice(0, -1) : text;
}

async function* jsonlRecords(path: string): AsyncGenerator<string> {
  const stream = createReadStream(path);
  let parts: Buffer[] = [];
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      let start = 0;
      for (let end = chunk.indexOf(0x0a); end !== -1; end = chunk.indexOf(0x0a, start)) {
        parts.push(chunk.subarray(start, end));
        yield decodeRecord(parts);
        parts = [];
        start = end + 1;
      }
      if (start < chunk.length) parts.push(chunk.subarray(start));
    }
    if (parts.length > 0) yield decodeRecord(parts);
  } finally {
    stream.destroy();
  }
}

async function extractTranscriptPrompts(data: Record<string, unknown>): Promise<TranscriptPrompt[]> {
  const path = data.transcript_path;
  if (typeof path !== "string" || !path.endsWith(".jsonl")) return [];
  const prompts: TranscriptPrompt[] = [];
  try {
    for await (const record of jsonlRecords(path)) {
      prompts.push(...linePrompts(record, MAX_BACKFILL_PROMPTS - prompts.length));
      if (prompts.length >= MAX_BACKFILL_PROMPTS) break;
    }
  } catch {
    return [];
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
  const payload = await readHookInput();
  if (!payload) return;
  const { data, input } = payload;
  if (isSdkChildContext(data) || isCaptureDeniedHere(data)) return;
  if (data.hook_event_name === "SessionEnd" && (await handOff(input))) return;

  const sessionId = ((data.session_id || data.sessionId || data.conversation_id) as string) || "unknown";
  const cwd = hookCwd(data) || process.cwd();
  const project = resolveProject(cwd);

  const transcriptPrompts = await extractTranscriptPrompts(data);
  if (transcriptPrompts.length > 0) {
    const timestamp = new Date().toISOString();
    await Promise.allSettled(
      transcriptPrompts.map(({ prompt, promptId, fullText, proof, timestamp: at }, index) =>
        captureObservation(
          withEventId(
            { hookType: "prompt_submit", sessionId, project, cwd, timestamp: at ?? timestamp, data: {
              prompt, backfill: true, ...(promptId ? { prompt_id: promptId } : {}),
              ...(proof ? { prompt_truncated: true, prompt_proof: proof } : {}),
            } },
            promptId ? { prompt_id: promptId, prompt: fullText } : {},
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
    redirect: "error",
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ sessionId, project, agentId: hookAgentId(), final: true }),
    signal: AbortSignal.timeout(30000),
  }).catch(() => {});

  if (process.env["CLAUDE_MEMORY_BRIDGE"] === "true") {
    fetch(`${REST_URL}/agentmemory/claude-bridge/sync`, {
      redirect: "error",
      method: "POST",
      headers: authHeaders(),
      signal: AbortSignal.timeout(30000),
    }).catch(() => {});
  }

  setTimeout(() => process.exit(0), 1500).unref();
}

main().catch(() => process.exit(0));
