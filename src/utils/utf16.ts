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

export function toWellFormedUtf16(text: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(text)) return text;
  return text.replace(LONE_SURROGATE_RE, "\uFFFD");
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
    let changed = false;
    const entries = Object.entries(value).map(([k, v]) => {
      const ck = toWellFormedUtf16(k);
      const cv = sanitizeUtf16Deep(v);
      if (ck !== k || cv !== v) changed = true;
      return [ck, cv] as const;
    });
    return (changed ? Object.fromEntries(entries) : value) as T;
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
