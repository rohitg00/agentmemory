#!/usr/bin/env node
import { codexHookEnabled } from "./_endpoint.js";
import { codexEvent, codexHost, internalCodexHost } from "../capture/event-id.js";
import { resolveProject, hookCwd } from "./_project.js";
import { hookAgentId } from "./_endpoint.js";
import { REST_URL, authHeaders, captureObservation, isDrainChild, runDrainChild, stripPrivateData, transportBlocked, withEventId } from "./_capture.js";

// Inlined — see src/hooks/sdk-guard.ts for canonical version. Kept local
// per-hook so tsdown does not emit a shared hashed chunk that would churn
// the diff on every rebuild.
function isSdkChildContext(payload: unknown): boolean {
  if (process.env["AGENTMEMORY_SDK_CHILD"] === "1") return true;
  if (!payload || typeof payload !== "object") return false;
  return (payload as { entrypoint?: unknown }).entrypoint === "sdk-ts";
}

const OBSERVE_TIMEOUT_MS = 2000;
const EXIT_CAP_MS = 3500;
const END_CAP_MS = 1500;
const REPLY_MAX_CHARS = 4000;

function boundReply(reply: string): { text: string; bytes?: number } {
  const safe = stripPrivateData(reply);
  if (safe.length <= REPLY_MAX_CHARS) return { text: safe };
  let head = Math.ceil((REPLY_MAX_CHARS - 1) / 2);
  let tail = safe.length - (REPLY_MAX_CHARS - 1 - head);
  if (/[\uD800-\uDBFF]/.test(safe[head - 1]!)) head--;
  if (/[\uDC00-\uDFFF]/.test(safe[tail]!)) tail++;
  return { text: `${safe.slice(0, head)}\u2026${safe.slice(tail)}`, bytes: Buffer.byteLength(safe, "utf8") };
}

async function main() {
  if (isDrainChild()) return runDrainChild();
  process.stdin.setEncoding("utf8");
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
  if (isSdkChildContext(data)) {
    // Do not summarize from inside a Claude Agent SDK child session;
    // would re-enter agent-sdk provider and loop (see sdk-guard.ts).
    return;
  }

  const enabled = codexHookEnabled("AGENTMEMORY_CODEX_TURNS");
  const sessionId = ((data.session_id || data.sessionId || data.conversation_id || (enabled && data.thread_id)) as string) || "unknown";
  const cwd = hookCwd(data) || process.cwd();
  const project = resolveProject(cwd);
  const bound = enabled ? codexEvent(project, sessionId, "stop", data) : undefined;
  if (enabled && internalCodexHost(data)) return;
  const reply = data.last_assistant_message;
  if ((!enabled || !codexHost(data) || bound) && typeof reply === "string" && reply.trim()) {
    const large = bound && Buffer.byteLength(reply) > 256 * 1024;
    const capture = large
      ? setTimeout(() => process.exit(0), 35000).unref()
      : setTimeout(() => process.exit(0), EXIT_CAP_MS).unref();
    const retain = bound && codexHookEnabled("AGENTMEMORY_RETAIN_TURN_TEXT");
    const bounded = retain ? { text: stripPrivateData(reply), bytes: undefined } : boundReply(reply);
    const body = {
      hookType: "stop",
      sessionId,
      project,
      cwd,
      timestamp: new Date().toISOString(),
      data: {
        ...(bound ? { turn_id: bound.turn.turnId } : {}),
        last_assistant_message: bounded.text,
        ...(bounded.bytes === undefined ? {} : { last_assistant_message_bytes: bounded.bytes }),
      },
    };
    await captureObservation(bound ? { ...body, eventId: bound.eventId } : withEventId(body, {}), large ? 25000 : OBSERVE_TIMEOUT_MS).catch(() => {});
    clearTimeout(capture);
  }

  setTimeout(() => process.exit(0), END_CAP_MS).unref();
  if (transportBlocked()) return;
  fetch(`${REST_URL}/agentmemory/session/end`, {
    redirect: "error",
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ sessionId, project, agentId: hookAgentId(), final: false }),
    signal: AbortSignal.timeout(5000),
  }).catch(() => {});
}

main().catch(() => process.exit(0));
