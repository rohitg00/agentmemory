#!/usr/bin/env node
import {
  REST_URL,
  authHeaders,
  captureObservation,
  codexHookEnabled,
  codexHost,
  hookAgentId,
  internalCodexHost,
  legacyTurnSlot,
  runCaptureHook,
  stripPrivateData,
  transportBlocked,
  turnContext,
  withEventId,
} from "./_capture.js";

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

runCaptureHook(async (data) => {
  const { enabled, sessionId, cwd, project, folder, bound, original } = turnContext(data, "stop");
  if (enabled && internalCodexHost(data)) return;
  const reply = data.last_assistant_message;
  if ((!enabled || !codexHost(data) || bound) && typeof reply === "string" && reply.trim()) {
    const capture = setTimeout(() => process.exit(0), EXIT_CAP_MS).unref();
    const retain = bound && codexHookEnabled("AGENTMEMORY_RETAIN_TURN_TEXT");
    const bounded = retain ? { text: stripPrivateData(reply), bytes: undefined } : boundReply(reply);
    // Preserve the old address on the versioned route. Only the worker
    // can check a pre-upgrade final or its tombstone before canonicalizing.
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
});
