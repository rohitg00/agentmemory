import { createHash } from "node:crypto";

const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function hasLoneSurrogate(text: string): boolean {
  return HAS_LONE_SURROGATE_RE.test(text);
}

export function toWellFormedUtf16(text: string): string {
  if (!hasLoneSurrogate(text)) return text;
  return text.replace(LONE_SURROGATE_RE, "\uFFFD");
}

export function safeSessionId(sessionId: string): string {
  if (!hasLoneSurrogate(sessionId)) return sessionId;
  const hash = createHash("sha256").update(JSON.stringify(sessionId)).digest("hex");
  return `sess_utf16_${hash.slice(0, 16)}`;
}

const AGENT_ID_LIMIT = 128;

// Earlier writers trimmed before slicing. At exactly 128 units a trailing
// space may be part of a stored key. Explicit filters also accept longer imports.
export function agentIdFilter(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const id = raw.length === AGENT_ID_LIMIT && raw === raw.trimStart() ? raw : raw.trim();
  return id ? toWellFormedUtf16(id) : undefined;
}

export function normalizeAgentId(raw: unknown): string | undefined {
  const id = agentIdFilter(raw);
  if (!id || id.length <= AGENT_ID_LIMIT) return id;
  const bounded = sliceUtf16Safe(id, AGENT_ID_LIMIT);
  return bounded.length === AGENT_ID_LIMIT ? bounded : bounded.trimEnd() || undefined;
}

// Older capture clients sent a capped key that the daemon trimmed again.
// Never turn a configured identity into an explicit wildcard read.
export function captureAgentId(raw: unknown): string | undefined {
  const id = normalizeAgentId(raw)?.trimEnd();
  return id && id !== "*" ? id : undefined;
}

export function sanitizeUtf16Deep<T>(value: T): T {
  if (typeof value === "string") return toWellFormedUtf16(value) as T;
  if (Array.isArray(value)) {
    let changed = false;
    const copy = value.map((item) => {
      const clean = sanitizeUtf16Deep(item);
      if (clean !== item) changed = true;
      return clean;
    });
    return (changed ? copy : value) as T;
  }
  if (isPlainObject(value)) {
    const rawEntries = Object.entries(value);
    const hasDirtyKey = rawEntries.some(([k]) => hasLoneSurrogate(k));
    if (!hasDirtyKey) {
      let changed = false;
      const entries = rawEntries.map(([k, v]) => {
        const cv = sanitizeUtf16Deep(v);
        if (cv !== v) changed = true;
        return [k, cv] as const;
      });
      return (changed ? Object.fromEntries(entries) : value) as T;
    }

    const reserved = new Set(rawEntries.map(([k]) => k));
    const used = new Set<string>();
    const nextSuffix = new Map<string, number>();
    const entries = rawEntries.map(([k, v]) => {
      const base = toWellFormedUtf16(k);
      let unique = base;
      if ((base !== k && reserved.has(unique)) || used.has(unique)) {
        let suffix = nextSuffix.get(base) ?? 2;
        do {
          unique = `${base}_${suffix++}`;
        } while (reserved.has(unique) || used.has(unique));
        nextSuffix.set(base, suffix);
      }
      used.add(unique);
      return [unique, sanitizeUtf16Deep(v)] as const;
    });
    return Object.fromEntries(entries) as T;
  }
  return value;
}

export function sliceUtf16Safe(text: string, maxUnits: number): string {
  if (maxUnits <= 0) return "";
  if (text.length <= maxUnits) return text;
  const end =
    /[\uD800-\uDBFF]/.test(text[maxUnits - 1] ?? "") &&
    /[\uDC00-\uDFFF]/.test(text[maxUnits] ?? "")
      ? maxUnits - 1
      : maxUnits;
  return text.slice(0, end);
}
