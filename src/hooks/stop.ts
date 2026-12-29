#!/usr/bin/env node
import { readHookInput } from "./_input.js";
import { codexEvent, codexHost, hookSessionId, internalCodexHost, legacyTurnSlot, originalHookSessionId } from "../capture/event-id.js";
import { resolveProject, hookCwd } from "./_project.js";
import { isCaptureDeniedHere } from "./_capture-paths.js";
import { codexHookEnabled, hookAgentId } from "./_endpoint.js";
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
  const payload = await readHookInput();
  if (!payload) return;
  const { data } = payload;
  if (isSdkChildContext(data) || isCaptureDeniedHere(data)) {
    // Do not summarize from inside a Claude Agent SDK child session;
    // would re-enter agent-sdk provider and loop (see sdk-guard.ts).
    return;
  }

  const enabled = codexHookEnabled("AGENTMEMORY_CODEX_TURNS");
  const sessionId = hookSessionId(data, enabled);
  const cwd = hookCwd(data) || process.cwd();
  const folder = resolveProject(cwd);
  const project = enabled ? folder.trim() : folder;
  const bound = enabled ? codexEvent(project, sessionId, "stop", data) : undefined;
  if (enabled && internalCodexHost(data)) return;
  const reply = data.last_assistant_message;
  if ((!enabled || !codexHost(data) || bound) && typeof reply === "string" && reply.trim()) {
    const capture = setTimeout(() => process.exit(0), EXIT_CAP_MS).unref();
    const retain = bound && codexHookEnabled("AGENTMEMORY_RETAIN_TURN_TEXT");
    const bounded = retain ? { text: stripPrivateData(reply), bytes: undefined } : boundReply(reply);
    // Preserve the old address on the versioned route. Only the worker
    // can check a pre-upgrade final or its tombstone before canonicalizing.
    const original = bound ? originalHookSessionId(data, enabled) : sessionId;
    const body = {
      hookType: "stop",
      sessionId: original !== original.trim() ? original : sessionId,
      project: bound ? folder : project,
      cwd,
      timestamp: new Date().toISOString(),
      data: {
        ...(bound ? { turn_id: bound.turn.turnId } : {}),
        last_assistant_message: bounded.text,
        ...(bounded.bytes === undefined ? {} : { last_assistant_message_bytes: bounded.bytes }),
      },
    };
    const event = bound ? { ...body, eventId: legacyTurnSlot(bound.eventId, body) ?? bound.eventId } : withEventId(body, {});
    await captureObservation(event, OBSERVE_TIMEOUT_MS).catch(() => {});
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
