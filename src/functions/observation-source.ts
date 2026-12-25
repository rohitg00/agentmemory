import { createHash } from "node:crypto";
import { KV } from "../state/schema.js";
import type { StateKV } from "../state/kv.js";
import type { CompressedObservation, HookType, ObservationSource, RawObservation } from "../types.js";
import { stripPrivateData } from "./privacy.js";

export const OBSERVATION_SOURCE_MAX_BYTES = 16 * 1024;

function sanitize(value: unknown): unknown {
  if (typeof value === "string") return stripPrivateData(value);
  if (Array.isArray(value)) return value.map(sanitize);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [stripPrivateData(key), sanitize(entry)]));
  }
  return value;
}

function bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function prefixWithinBytes(text: string, budget: number): string {
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (bytes(text.slice(0, mid)) <= budget) low = mid;
    else high = mid - 1;
  }
  if (low > 0 && /[\uD800-\uDBFF]/.test(text[low - 1])) low--;
  return text.slice(0, low);
}

export function createObservationSource(
  raw: RawObservation,
  previous?: Pick<ObservationSource, "originalBytes" | "truncated">,
  maxBytes = OBSERVATION_SOURCE_MAX_BYTES,
): ObservationSource {
  const fields: Record<string, unknown> = {
    toolName: raw.toolName,
    toolInput: raw.toolInput,
    toolOutput: raw.toolOutput,
    userPrompt: raw.userPrompt,
    assistantResponse: raw.assistantResponse,
  };
  if (Object.values(fields).every((value) => value === undefined)) fields.payload = raw.raw;
  const retained = sanitize({
    ...(typeof raw.executionAgentId === "string" && raw.executionAgentId ? { executionAgentId: raw.executionAgentId } : {}),
    ...(typeof raw.executionAgentType === "string" && raw.executionAgentType ? { executionAgentType: raw.executionAgentType } : {}),
    ...fields,
  }) as Record<string, unknown>;
  const hookType = prefixWithinBytes(stripPrivateData(raw.hookType), 128) as HookType;
  const dropped = raw.assistantResponseBytes === undefined
    ? 0
    : Math.max(0, raw.assistantResponseBytes - Buffer.byteLength(raw.assistantResponse ?? "", "utf8"));
  const originalBytes = Math.max(bytes({ hookType: raw.hookType, ...retained }) + dropped, previous?.originalBytes ?? 0);
  const truncated = previous?.truncated === true || hookType !== raw.hookType || dropped > 0;
  const full = { hookType, originalBytes, truncated, ...retained };
  if (bytes(full) <= maxBytes) return full;

  const bounded: ObservationSource = { hookType, originalBytes, truncated: true };
  for (const [key, value] of Object.entries(retained)) {
    if (value === undefined) continue;
    if (bytes({ ...bounded, [key]: value }) <= maxBytes) {
      Object.assign(bounded, { [key]: value });
      continue;
    }
    // A prefix would falsely attribute the event to a different identity.
    if (key === "executionAgentId" || key === "executionAgentType") continue;
    const budget = maxBytes - bytes({ ...bounded, [key]: "" }) + 2;
    if (budget >= 2) {
      const text = typeof value === "string" ? value : JSON.stringify(value);
      Object.assign(bounded, { [key]: prefixWithinBytes(text, budget) });
    }
    break;
  }
  return bounded;
}

const PREFIX_SLACK_BYTES = 12;

export function sourcePromptCut(source: ObservationSource): boolean {
  if (source.truncated !== true || typeof source.userPrompt !== "string") return false;
  const { hookType, executionAgentId, executionAgentType, userPrompt, ...rest } = source;
  const missing = source.originalBytes - bytes({ hookType, executionAgentId, executionAgentType, userPrompt });
  if (missing <= 0) return false;
  const promptField = bytes(source) - bytes({ hookType, executionAgentId, executionAgentType, ...rest });
  return missing <= promptField || bytes(source) > OBSERVATION_SOURCE_MAX_BYTES - PREFIX_SLACK_BYTES;
}

export function normalizeObservationSource(value: unknown, maxBytes = OBSERVATION_SOURCE_MAX_BYTES): ObservationSource | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const source = value as Record<string, unknown>;
  if (typeof source.hookType !== "string" || !source.hookType) return undefined;
  return createObservationSource({
    id: "", sessionId: "", timestamp: "",
    hookType: source.hookType as HookType,
    executionAgentId: typeof source.executionAgentId === "string" ? source.executionAgentId : undefined,
    executionAgentType: typeof source.executionAgentType === "string" ? source.executionAgentType : undefined,
    toolName: typeof source.toolName === "string" ? source.toolName : undefined,
    toolInput: source.toolInput,
    toolOutput: source.toolOutput,
    userPrompt: typeof source.userPrompt === "string" ? source.userPrompt : undefined,
    assistantResponse: typeof source.assistantResponse === "string" ? source.assistantResponse : undefined,
    raw: source.payload,
  }, {
    originalBytes: Number.isSafeInteger(source.originalBytes) && (source.originalBytes as number) >= 0
      ? source.originalBytes as number : 0,
    truncated: source.truncated === true,
  }, maxBytes);
}

export function withoutObservationSource<T extends CompressedObservation>(observation: T): Omit<T, "source"> {
  const { source: _source, ...summary } = observation;
  return summary;
}

export function rawFromObservationSource(observation: CompressedObservation): RawObservation | null {
  const source = observation.source;
  if (!source || typeof source.hookType !== "string") return null;
  return {
    id: observation.id,
    sessionId: observation.sessionId,
    timestamp: observation.timestamp,
    hookType: source.hookType,
    executionAgentId: source.executionAgentId,
    executionAgentType: source.executionAgentType,
    toolName: source.toolName,
    toolInput: source.toolInput,
    toolOutput: source.toolOutput,
    userPrompt: source.userPrompt,
    assistantResponse: source.assistantResponse,
    raw: source.payload ?? {},
    modality: observation.modality,
    imageData: observation.imageRef ?? observation.imageData,
    agentId: observation.agentId,
    origin: observation.origin,
  };
}

import { clearTurnPages } from "../capture/event-record.js";

const PAGE_BYTES = 32 * 1024;
export const TURN_TEXT_LIMIT = 16 * 1024 * 1024;
type TurnRow = Pick<CompressedObservation, "id" | "sessionId" | "turnText">;

function checksum(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}

function* turnPages(bytes: Buffer) {
  for (let start = 0; start < bytes.length;) {
    let end = Math.min(start + PAGE_BYTES, bytes.length);
    while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
    yield bytes.subarray(start, end);
    start = end;
  }
}

function validTurnText(row: TurnRow, text: unknown): text is string {
  const ref = row.turnText;
  if (!ref || typeof text !== "string" || !text || !Number.isSafeInteger(ref.count) ||
      ref.count < 1 || ref.count > Math.ceil(TURN_TEXT_LIMIT / (PAGE_BYTES - 3))) return false;
  const size = Buffer.byteLength(text);
  if (size > TURN_TEXT_LIMIT || size !== ref.bytes) return false;
  const bytes = Buffer.from(text);
  return checksum(bytes) === ref.sha256 && [...turnPages(bytes)].length === ref.count;
}

type TurnTextData = Record<string, Record<string, string>>;

export function validateTurnTextData(observations?: Record<string, TurnRow[]>, data?: TurnTextData): string | null {
  for (const [session, rows] of Object.entries(observations ?? {})) {
    const seen = new Set<string>();
    for (const row of rows) {
      if (seen.has(row.id)) return "Duplicate observation in archive.";
      seen.add(row.id);
      if (row.turnText === undefined) continue;
      if (row.sessionId !== session || !validTurnText(row, data?.[session]?.[row.id])) {
        return "Missing or invalid retained turn text in archive.";
      }
    }
  }
  return null;
}

export const RETAINED_CONFLICT = "Cannot overwrite retained turn text observation with a manifest-free row.";

export async function conflictsWithRetained(kv: StateKV, observations?: Record<string, TurnRow[]>) {
  for (const [session, rows] of Object.entries(observations ?? {})) {
    for (const row of rows) {
      if (!row.turnText && (await kv.get<TurnRow>(KV.observations(session), row.id))?.turnText) return true;
    }
  }
  return false;
}

// Each observation has a private scope. Never expose a manifest before all pages round-trip.
async function storePages(kv: StateKV, row: TurnRow, bytes: Buffer) {
  const scope = KV.turnText(row.sessionId, row.id);
  await clearTurnPages(kv, row.sessionId, row.id);
  try {
    let count = 0;
    for (const page of turnPages(bytes)) await kv.set(scope, String(count++), { text: page.toString("utf8") });
    return await readTurnText(kv, row);
  } catch (error) {
    await clearTurnPages(kv, row.sessionId, row.id);
    throw error;
  }
}

export async function writeTurnText(kv: StateKV, row: TurnRow, text: string) {
  const bytes = Buffer.from(stripPrivateData(text));
  if (!bytes.length || bytes.length > TURN_TEXT_LIMIT) throw new Error("turn_text_too_large_or_empty");
  row.turnText = { bytes: bytes.length, sha256: checksum(bytes), count: [...turnPages(bytes)].length };
  try {
    return await storePages(kv, row, bytes);
  } catch (error) {
    delete row.turnText;
    throw error;
  }
}

export async function restoreTurnText(kv: StateKV, row: TurnRow, text: string) {
  if (!validTurnText(row, text)) throw new Error("Invalid retained turn text");
  await storePages(kv, row, Buffer.from(text));
}

// Called under the session observation lock. Keep a merge target recoverable if publication fails.
export async function restoreObservation(kv: StateKV, row: CompressedObservation, data?: TurnTextData) {
  const scope = KV.observations(row.sessionId);
  const previous = await kv.get<TurnRow>(scope, row.id);
  const original = previous?.turnText ? await readTurnText(kv, previous) : undefined;
  const text = data?.[row.sessionId]?.[row.id];
  if (!text) throw new Error("Missing retained turn text");
  try {
    await restoreTurnText(kv, row, text);
    await kv.set(scope, row.id, row);
  } catch (error) {
    if (previous && original) await restoreTurnText(kv, previous, original);
    else await clearTurnPages(kv, row.sessionId, row.id);
    throw error;
  }
}

export async function readTurnText(kv: StateKV, row: TurnRow): Promise<string> {
  const ref = row.turnText;
  if (!ref) return "";
  if (!Number.isSafeInteger(ref.count) || ref.count < 1 || ref.count > Math.ceil(TURN_TEXT_LIMIT / (PAGE_BYTES - 3))) {
    throw new Error("Invalid turn text manifest");
  }
  const scope = KV.turnText(row.sessionId, row.id);
  const parts: string[] = [];
  for (let i = 0; i < ref.count; i += 8) {
    const pages = await Promise.all(Array.from({ length: Math.min(8, ref.count - i) },
      (_, j) => kv.get<{ text: string }>(scope, String(i + j))));
    for (const page of pages) {
      if (!page || typeof page.text !== "string" || Buffer.byteLength(page.text) > PAGE_BYTES) {
        throw new Error("Missing or invalid turn text page");
      }
      parts.push(page.text);
    }
  }
  const text = parts.join("");
  if (!validTurnText(row, text)) throw new Error("Incomplete turn text");
  return text;
}
