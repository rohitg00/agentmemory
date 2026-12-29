import { createHash } from "node:crypto";
import { scrubCodexPrompt } from "../functions/privacy.js";
import { safeSessionId, toWellFormedUtf16 } from "../utils/utf16.js";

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

export function originalHookSessionId(host: Record<string, unknown>, codexTurns: boolean): string {
  const ids = [host.session_id, host.sessionId, host.conversation_id];
  if (codexTurns) ids.push(host.thread_id, host.threadId);
  return ids.find((id): id is string => typeof id === "string" && Boolean(id.trim())) ?? "unknown";
}

export function hookSessionId(host: Record<string, unknown>, codexTurns: boolean): string {
  const id = originalHookSessionId(host, codexTurns);
  return codexTurns ? safeSessionId(id.trim()) : id;
}

export function legacyTurnPromptId(project: string, sessionId: string, turnId: string) {
  return "evc_" + digest([JSON.stringify([project, sessionId, turnId, "user", "prompt_submit"])]);
}

// An ordinary content hash also starts with evc_. Only Codex prompts and
// padded final answers need an alternate address. UTF-16 repair can hide
// padding when it replaces the session ID with a stable hash.
export function legacyTurnSlot(eventId: unknown, body: Record<string, unknown>, repaired = false) {
  const { hookType, project, sessionId, data } = body;
  if (typeof eventId !== "string" || !/^evc_[a-f0-9]{32}$/.test(eventId) ||
      typeof project !== "string" || typeof sessionId !== "string" || !data || typeof data !== "object") return;
  const turn = hostScalar(data as Record<string, unknown>, ["turn_id", "turnId"]);
  if (!turn) return;
  if (hookType === "prompt_submit") return legacyTurnPromptId(project, sessionId, turn);
  if (hookType !== "stop" || (!repaired && project === project.trim() && sessionId === sessionId.trim())) return;
  return "evc_" + digest([JSON.stringify([project, sessionId, turn, "assistant", "stop"])]);
}

// A v1 HTTP receiver trims a padded address before looking for deletion
// markers. Keep these deliveries away from v1 transports and drainers.
export function versionedTurn(eventId: unknown, body: Record<string, unknown>) {
  const prior = legacyTurnSlot(eventId, body);
  if (!prior) return;
  if (eventId !== prior) return "content";
  const { project, sessionId } = body;
  if ((typeof project === "string" && project !== project.trim()) ||
      (typeof sessionId === "string" && sessionId !== sessionId.trim())) return "padded";
  return;
}

// Only collapse exact resends of old, turn-wide spool records. The daemon
// handles semantic equivalence and applies the forget fence at delivery.
export function spoolDeliveryKey(eventId: string, body: Record<string, unknown>): string {
  if (body.hookType !== "prompt_submit" || eventId !== legacyTurnSlot(eventId, body)) return eventId;
  const data = body.data as Record<string, unknown>;
  const prompt = data.prompt ?? data.userPrompt;
  return typeof prompt === "string" ? eventId + "\0" + digest([prompt]) : eventId;
}

/** Multiple user messages can share a turn. The final answer still has a single address. */
export function codexEvent(project: string, sessionId: string, event: string, host: Record<string, unknown>) {
  // The receiver repairs these strings before verifying the event ID.
  const turnId = toWellFormedUtf16(hostScalar(host, ["turn_id", "turnId"]) ?? "");
  if (!turnId || !project || !sessionId || sessionId === "unknown" ||
      internalCodexHost(host) || host.cancelled || host.canceled || host.aborted || host.interrupted ||
      (host.status && !["completed", "final", "success"].includes(String(host.status))) ||
      (host.phase && !["final_answer", "final"].includes(String(host.phase)))) return;
  if (event !== "prompt_submit" && event !== "stop") return;
  const content = event === "stop" ? host.last_assistant_message : host.prompt ?? host.userPrompt;
  if (typeof content !== "string" || !content.trim()) return;
  const role = event === "stop" ? "assistant" : "user";
  project = toWellFormedUtf16(project);
  sessionId = safeSessionId(sessionId);
  const identity = [project, sessionId, turnId, role, event];
  const legacyEventId = role === "user" ? legacyTurnPromptId(project, sessionId, turnId) : undefined;
  if (role === "user") identity.push(digest([scrubCodexPrompt(content).trim()]));
  const eventId = "evc_" + digest([JSON.stringify(identity)]);
  return { eventId, legacyEventId, turn: { turnId, role, event } };
}
