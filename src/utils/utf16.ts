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

const IN_PROGRESS = Symbol("utf16-in-progress");

function setOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    return;
  }
  target[key] = value;
}

function sanitizeArray(value: unknown[], seen?: WeakMap<object, unknown>): unknown[] {
  if (seen) {
    const cached = seen.get(value);
    if (cached !== undefined) {
      return (cached === IN_PROGRESS ? value : cached) as unknown[];
    }
    seen.set(value, IN_PROGRESS);
  }
  let copy: unknown[] | undefined;
  for (let i = 0; i < value.length; i++) {
    const item = value[i];
    let clean: unknown = item;
    if (typeof item === "string") {
      clean = toWellFormedUtf16(item);
    } else if (typeof item === "object" && item !== null) {
      if (!seen) {
        seen = new WeakMap<object, unknown>();
        seen.set(value, IN_PROGRESS);
      }
      clean = sanitizeObject(item, seen);
    }
    if (copy !== undefined) {
      copy.push(clean);
    } else if (clean !== item) {
      copy = value.slice(0, i);
      copy.push(clean);
    }
  }
  const out = copy ?? value;
  if (seen) seen.set(value, out);
  return out;
}

function sanitizePlainObject(
  value: Record<string, unknown>,
  seen?: WeakMap<object, unknown>,
): Record<string, unknown> {
  if (seen) {
    const cached = seen.get(value);
    if (cached !== undefined) {
      return (cached === IN_PROGRESS ? value : cached) as Record<string, unknown>;
    }
    seen.set(value, IN_PROGRESS);
  }

  let copy: Record<string, unknown> | undefined;
  let dirtyKey = false;
  for (const k in value) {
    if (!Object.prototype.hasOwnProperty.call(value, k)) continue;
    if (hasLoneSurrogate(k)) {
      dirtyKey = true;
      break;
    }
    const v = value[k];
    let cv: unknown = v;
    if (typeof v === "string") {
      cv = toWellFormedUtf16(v);
    } else if (typeof v === "object" && v !== null) {
      if (!seen) {
        seen = new WeakMap<object, unknown>();
        seen.set(value, IN_PROGRESS);
      }
      cv = sanitizeObject(v, seen);
    }
    if (copy !== undefined) {
      setOwnProperty(copy, k, cv);
    } else if (cv !== v) {
      copy = {};
      for (const prev in value) {
        if (prev === k) break;
        if (Object.prototype.hasOwnProperty.call(value, prev)) {
          setOwnProperty(copy, prev, value[prev]);
        }
      }
      setOwnProperty(copy, k, cv);
    }
  }

  if (!dirtyKey) {
    const out = copy ?? value;
    if (seen) seen.set(value, out);
    return out;
  }

  const rawEntries = Object.entries(value);
  const reserved = new Set(rawEntries.map(([k]) => k));
  const used = new Set<string>();
  const nextSuffix = new Map<string, number>();
  const out: Record<string, unknown> = {};
  for (const [k, v] of rawEntries) {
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
    let cv: unknown = v;
    if (typeof v === "string") {
      cv = toWellFormedUtf16(v);
    } else if (typeof v === "object" && v !== null) {
      if (!seen) {
        seen = new WeakMap<object, unknown>();
        seen.set(value, IN_PROGRESS);
      }
      cv = sanitizeObject(v, seen);
    }
    setOwnProperty(out, unique, cv);
  }
  if (seen) seen.set(value, out);
  return out;
}

function sanitizeObject(value: object, seen: WeakMap<object, unknown>): unknown {
  if (Array.isArray(value)) return sanitizeArray(value, seen);
  if (isPlainObject(value)) return sanitizePlainObject(value, seen);
  return value;
}

export function sanitizeUtf16Deep<T>(value: T): T {
  if (typeof value === "string") return toWellFormedUtf16(value) as T;
  if (Array.isArray(value)) return sanitizeArray(value) as T;
  if (isPlainObject(value)) return sanitizePlainObject(value) as T;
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

export function safeAgentId(agentId: string): string {
  if (!hasLoneSurrogate(agentId)) return agentId;
  const hash = createHash("sha256").update(JSON.stringify(agentId)).digest("hex");
  return `agent_utf16_${hash.slice(0, 16)}`;
}

export function capAgentId(raw: string): string {
  return safeAgentId(raw.trim().slice(0, 128));
}
