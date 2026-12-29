import type { Memory } from "../types.js";

export const MEMORY_TYPES = ["pattern", "preference", "architecture", "bug", "workflow", "fact"] as const satisfies readonly Memory["type"][];

export interface ParsedFacet {
  dimension: string;
  value: string;
  key: string;
}

export interface RememberFields {
  concepts: string[];
  files: string[];
  facets?: string[];
  ttlDays?: number;
  sourceObservationIds?: string[];
}

const MAX_DATE_MS = 8.64e15;
const DAY_MS = 86_400_000;

export const TTL_TOO_LARGE = "ttlDays is too large: the expiry date cannot be represented";
export const TTL_INVALID = "ttlDays must be a positive number of days";
export const FACETS_INVALID_TYPE = 'facets must be a comma-separated string or an array of "dimension:value" strings';
export const FACETS_INVALID_ENTRY = 'facets entries must be non-empty "dimension:value" strings';

const PRIVATE_TAG_TOKEN_RE = /<private(?=\s|>)[^>]*>|<\/private\s*>/gi;
const REDACTED_MARKER_RE = /\[REDACTED(?:_SECRET)?\]/;

// Split comma-separated lists without breaking <private>...</private> blocks
// whose interior contains commas; otherwise the trailing half would lose its
// opening tag before write-scrubbing runs.
function splitCommaRespectingPrivateTags(input: string): string[] {
  const tokens = new RegExp(PRIVATE_TAG_TOKEN_RE.source, PRIVATE_TAG_TOKEN_RE.flags);
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let i = 0;
  let nextToken = tokens.exec(input);

  while (i < input.length) {
    if (nextToken && i === nextToken.index) {
      if (nextToken[0].startsWith("</")) {
        if (depth > 0) depth -= 1;
      } else {
        depth += 1;
      }
      i = nextToken.index + nextToken[0].length;
      nextToken = tokens.exec(input);
      continue;
    }
    if (depth === 0 && input[i] === ",") {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
    i += 1;
  }
  parts.push(input.slice(start));
  return parts;
}

export function parseFacetEntry(raw: string): ParsedFacet | null {
  const sep = raw.indexOf(":");
  if (sep === -1) return null;
  const dimension = raw.slice(0, sep).trim();
  const value = raw.slice(sep + 1).trim();
  if (!dimension || !value) return null;
  return { dimension, value, key: `${dimension}:${value}` };
}

export function parseFacetsInput(
  value: unknown,
  options?: { allowRedacted?: boolean },
): { facets: ParsedFacet[]; error?: string } {
  if (value === undefined || value === null) return { facets: [] };
  const rawItems: string[] = [];
  if (typeof value === "string") {
    if (!value.trim()) return { facets: [] };
    for (const part of splitCommaRespectingPrivateTags(value)) {
      const trimmed = part.trim();
      if (trimmed) rawItems.push(trimmed);
    }
  } else if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item !== "string") return { facets: [], error: FACETS_INVALID_TYPE };
      rawItems.push(item);
    }
  } else {
    return { facets: [], error: FACETS_INVALID_TYPE };
  }

  const facets: ParsedFacet[] = [];
  const seen = new Set<string>();
  for (const raw of rawItems) {
    const parsed = parseFacetEntry(raw);
    if (!parsed) {
      if (options?.allowRedacted && REDACTED_MARKER_RE.test(raw)) continue;
      return { facets: [], error: FACETS_INVALID_ENTRY };
    }
    const dedupKey = JSON.stringify([parsed.dimension, parsed.value]);
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    facets.push(parsed);
  }
  return { facets };
}

export function ttlExpiry(ttlDays: number, now = Date.now()): string | null {
  const ms = now + ttlDays * DAY_MS;
  return Number.isFinite(ms) && ms <= MAX_DATE_MS ? new Date(ms).toISOString() : null;
}

export function normalizeStringList(value: unknown): string[] {
  const items = typeof value === "string" ? value.split(",") : Array.isArray(value) ? value : [];
  return items
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter((item) => item.length > 0);
}

function positiveNumber(value: unknown): number | undefined {
  const n = typeof value === "string" && value.trim() ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : undefined;
}

function isStringListInput(value: unknown): boolean {
  return value === undefined || value === null || typeof value === "string" ||
    (Array.isArray(value) && value.every((item) => typeof item === "string"));
}

export function rememberFieldsError(args: Record<string, unknown>): string | undefined {
  for (const field of ["concepts", "files"] as const) {
    if (!isStringListInput(args[field])) return `${field} must be a comma-separated string or an array of strings`;
  }
  const facetError = parseFacetsInput(args.facets).error;
  if (facetError) return facetError;
  const sourceIds = args.sourceObservationIds;
  if (sourceIds !== undefined && sourceIds !== null && !Array.isArray(sourceIds)) {
    return "sourceObservationIds must be an array";
  }
  const ttlDays = positiveNumber(args.ttlDays);
  const ttlGiven = args.ttlDays !== undefined && args.ttlDays !== null && args.ttlDays !== "";
  if (ttlGiven && ttlDays === undefined) return TTL_INVALID;
  if (ttlDays !== undefined && ttlExpiry(ttlDays) === null) return TTL_TOO_LARGE;
  return undefined;
}

export function normalizeRememberFields(args: Record<string, unknown>): RememberFields {
  const ttlDays = positiveNumber(args.ttlDays);
  const facets = parseFacetsInput(args.facets).facets.map((facet) => facet.key);
  const sourceObservationIds = Array.isArray(args.sourceObservationIds)
    ? normalizeStringList(args.sourceObservationIds)
    : [];
  return {
    concepts: normalizeStringList(args.concepts),
    files: normalizeStringList(args.files),
    ...(facets.length > 0 && { facets }),
    ...(ttlDays !== undefined && { ttlDays }),
    ...(sourceObservationIds.length > 0 && { sourceObservationIds }),
  };
}
