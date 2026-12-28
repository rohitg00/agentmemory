import { createHash } from "node:crypto";
import { scrubImportText } from "../functions/privacy.js";

export const EVENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{7,127}$/;
export const BACKFILL_PROMPT_LIMIT = 8000;

const PROMPT_ID_FIELDS = ["prompt_id", "promptId"];

const HOST_ID_FIELDS = [
  "event_id",
  "eventId",
  "tool_use_id",
  "toolUseId",
  "tool_call_id",
  "toolCallId",
  "call_id",
  "callId",
  ...PROMPT_ID_FIELDS,
  "message_id",
  "messageId",
];

const PER_EVENT_HOST_ID_FIELDS = HOST_ID_FIELDS.filter((field) => !PROMPT_ID_FIELDS.includes(field));

const HOST_TIME_FIELDS = ["timestamp", "ts", "created_at", "createdAt", "event_time"];

export function isValidEventId(value: unknown): value is string {
  return typeof value === "string" && EVENT_ID_RE.test(value);
}

export function stableStringify(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? "null" : encoded;
  }
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
}

function hostScalar(host: Record<string, unknown>, fields: string[]): string | undefined {
  for (const field of fields) {
    const v = host[field];
    if (typeof v === "string" && v.trim()) return v.trim();
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
  }
  return undefined;
}

function digest(parts: string[]): string {
  return createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 32);
}

function promptText(host: Record<string, unknown>): string {
  const prompt = host["prompt"] ?? host["userPrompt"];
  return typeof prompt === "string" ? prompt.replace(/\s+/g, " ").trim() : "";
}

export function captureKey(project: string, sessionId: string, eventId: string): string {
  const hash = createHash("sha256").update(`${project}\u0000${sessionId}\u0000${eventId}`).digest("hex");
  return `cap_${hash.slice(0, 40)}`;
}

export function backfillPromptProof(scrubbedPrompt: string): string {
  return `backfill:${digest(["session-end", promptText({ prompt: scrubbedPrompt })])}`;
}

export function legacyPromptEventId(sessionId: string, promptId: string): string {
  return `evh_${digest(["host", sessionId, "prompt_submit", promptId.trim()])}`;
}

export function hasHostIdentity(host: Record<string, unknown> | null | undefined): boolean {
  const source = host && typeof host === "object" ? host : {};
  return hostScalar(source, HOST_ID_FIELDS) !== undefined || hostScalar(source, HOST_TIME_FIELDS) !== undefined;
}

export function deriveEventId(
  hookType: string,
  sessionId: string,
  host: Record<string, unknown> | null | undefined,
  content: unknown,
): string {
  const source = host && typeof host === "object" ? host : {};
  const promptId = hookType === "prompt_submit" ? hostScalar(source, PROMPT_ID_FIELDS) : undefined;
  const hostId = hostScalar(source, promptId ? PER_EVENT_HOST_ID_FIELDS : HOST_ID_FIELDS);
  if (hostId) return `evh_${digest(["host", sessionId, hookType, hostId])}`;
  if (promptId) return `evm_${digest(["prompt", sessionId, promptId, promptText(source)])}`;
  const hostTime = hostScalar(source, HOST_TIME_FIELDS) ?? "";
  return `evc_${digest(["content", sessionId, hookType, hostTime, stableStringify(content)])}`;
}

export function internalCodexHost(host: Record<string, unknown>) {
  return Boolean(host.entrypoint === "sdk-ts" || host.internal || host.is_internal || host.subagent ||
    host.is_subagent || host.parent_thread_id || host.parentThreadId || host.source === "subagent" ||
    (typeof host.source === "object" && host.source && "subagent" in host.source));
}

export function codexHost(host: Record<string, unknown>) {
  return internalCodexHost(host) || host.source === "codex" || host.client === "codex" ||
    ["turn_id", "turnId", "thread_id", "threadId", "phase"].some(key => key in host);
}

export function hookSessionId(host: Record<string, unknown>, codexTurns: boolean): string {
  const ids = [host.session_id, host.sessionId, host.conversation_id];
  if (codexTurns) ids.push(host.thread_id, host.threadId);
  return ids.find((id): id is string => typeof id === "string" && Boolean(id.trim())) ?? "unknown";
}

export function legacyTurnPromptId(project: string, sessionId: string, turnId: string) {
  return "evc_" + digest([JSON.stringify([project, sessionId, turnId, "user", "prompt_submit"])]);
}

// Only collapse exact resends of old, turn-wide spool records. The daemon
// handles semantic equivalence and applies the forget fence at delivery.
export function spoolDeliveryKey(eventId: string, body: Record<string, unknown>): string {
  const { project, sessionId, hookType, data } = body;
  if (hookType !== "prompt_submit" || typeof project !== "string" || typeof sessionId !== "string" ||
      !data || typeof data !== "object" || !eventId.startsWith("evc_")) return eventId;
  const host = data as Record<string, unknown>;
  const turn = hostScalar(host, ["turn_id", "turnId"]);
  const prompt = host.prompt ?? host.userPrompt;
  if (!turn || typeof prompt !== "string" || eventId !== legacyTurnPromptId(project, sessionId, turn)) return eventId;
  return eventId + "\0" + digest([prompt]);
}

/** Multiple user messages can share a turn. The final answer still has a single address. */
export function codexEvent(project: string, sessionId: string, event: string, host: Record<string, unknown>) {
  const turnId = hostScalar(host, ["turn_id", "turnId"]);
  if (!turnId || !project || !sessionId || sessionId === "unknown" ||
      internalCodexHost(host) || host.cancelled || host.canceled || host.aborted || host.interrupted ||
      (host.status && !["completed", "final", "success"].includes(String(host.status))) ||
      (host.phase && !["final_answer", "final"].includes(String(host.phase)))) return;
  if (event !== "prompt_submit" && event !== "stop") return;
  const content = event === "stop" ? host.last_assistant_message : host.prompt ?? host.userPrompt;
  if (typeof content !== "string" || !content.trim()) return;
  const role = event === "stop" ? "assistant" : "user";
  const identity = [project, sessionId, turnId, role, event];
  const legacyEventId = role === "user" ? legacyTurnPromptId(project, sessionId, turnId) : undefined;
  if (role === "user") identity.push(digest([scrubImportText(content).trim()]));
  const eventId = "evc_" + digest([JSON.stringify(identity)]);
  return { eventId, legacyEventId, turn: { turnId, role, event } };
}
