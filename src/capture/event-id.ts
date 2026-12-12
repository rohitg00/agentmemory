import { createHash } from "node:crypto";

export function captureKey(project: string, sessionId: string, eventId: string): string {
  const hash = createHash("sha256").update(`${project}\u0000${sessionId}\u0000${eventId}`).digest("hex");
  return `cap_${hash.slice(0, 40)}`;
}

const MIN_ID_TIME = Date.UTC(2020, 0, 1);
const MAX_ID_TIME = Date.UTC(2100, 0, 1);

export function observationIdFor(key: string, timestamp: string | undefined, acceptedAt: number): string {
  const at = typeof timestamp === "string" ? Date.parse(timestamp) : NaN;
  const stamp = Number.isFinite(at) && at >= MIN_ID_TIME && at < MAX_ID_TIME ? at : acceptedAt;
  return `obs_${stamp.toString(36)}_${key.slice(4, 16)}`;
}

export const EVENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{7,127}$/;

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
