import { createHash, randomBytes } from "node:crypto";
import { KV } from "../state/schema.js";
import { clearTurnPages, deferTurnPageCleanup } from "../capture/event-record.js";
import type { StateKV } from "../state/kv.js";
import { ownWordsFirst, withoutEditorNotes } from "../capture/editor-notes.js";
import type { CompressedObservation, HookType, ObservationSource, RawObservation } from "../types.js";
import { stripPrivateData } from "./privacy.js";

export const OBSERVATION_SOURCE_MAX_BYTES = 16 * 1024;
const USER_PROMPT_TERM_CAP = 2000;

function searchPrefix(text: string): string {
  return text.slice(0, USER_PROMPT_TERM_CAP).replace(/[\uD800-\uDBFF]$/, "");
}

// Keep the request separate from the original prefix. A title or a replay
// label must never have to guess where a clipped note was appended to it.
export function retainedRequest(source: ObservationSource | undefined): string | undefined {
  return source?.truncated && source.userPrompt && source.searchPrompt ? source.searchPrompt : undefined;
}

export function promptForSearch(source: ObservationSource): string {
  const request = retainedRequest(source);
  const original = source.userPrompt ?? "";
  return searchPrefix(request ? request + "\n" + original : ownWordsFirst(original));
}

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
    // JSON escapes a lone high surrogate in six bytes, more than the whole pair needs.
    const end = text.codePointAt(mid - 1)! > 0xffff ? mid + 1 : mid;
    if (bytes(text.slice(0, end)) <= budget) low = end;
    else high = mid - 1;
  }
  if (low > 0 && /[\uD800-\uDBFF]/.test(text[low - 1])) low--;
  return text.slice(0, low);
}

function reserveSearchPrompt(bounded: ObservationSource, prompt: string, previous: string | undefined, maxBytes: number): void {
  const words = previous ?? withoutEditorNotes(prompt);
  if ((!previous && words === prompt) || !words.trim()) return;

  // Replay needs the original prefix. Under a tight session budget leave it at least half the space.
  const available = maxBytes - bytes({ ...bounded, userPrompt: "", searchPrompt: "" });
  const budget = available - Math.min(USER_PROMPT_TERM_CAP, Math.ceil(available / 2));
  if (available < 8) return;
  const prefix = prefixWithinBytes(searchPrefix(words.trimStart()), budget + 2);
  if (prefix) bounded.searchPrompt = prefix;
}

export function createObservationSource(
  raw: RawObservation,
  previous?: Pick<ObservationSource, "originalBytes" | "truncated" | "searchPrompt">,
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
  const retainedBytes = bytes({ hookType: raw.hookType, ...retained }) + dropped;
  const originalBytes = Math.max(retainedBytes, previous?.originalBytes ?? 0);
  const truncated = previous?.truncated === true || hookType !== raw.hookType || dropped > 0;
  const searchPrompt = previous?.truncated && previous.searchPrompt && retained.userPrompt && originalBytes > retainedBytes
    ? searchPrefix(stripPrivateData(previous.searchPrompt)) : undefined;
  const full = { hookType, originalBytes, truncated, ...retained, ...(searchPrompt ? { searchPrompt } : {}) };
  if (bytes(full) <= maxBytes) return full;

  const bounded: ObservationSource = { hookType, originalBytes, truncated: true };
  for (const [key, value] of Object.entries(retained)) {
    if (value === undefined) continue;
    if (!(key === "userPrompt" && searchPrompt) && bytes({ ...bounded, [key]: value }) <= maxBytes) {
      Object.assign(bounded, { [key]: value });
      continue;
    }
    if (key === "userPrompt" && typeof value === "string") {
      reserveSearchPrompt(bounded, value, searchPrompt, maxBytes);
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
  if (source.searchPrompt) return true;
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
    searchPrompt: typeof source.searchPrompt === "string" ? source.searchPrompt : undefined,
  }, maxBytes);
}

export function normalizeFileCwd(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > 4096 || value.includes("\0")) return null;
  return stripPrivateData(value) === value ? value : null;
}

export function withoutObservationSource<T extends CompressedObservation>(observation: T): Omit<T, "source" | "fileCwd"> {
  const { source: _source, fileCwd: _fileCwd, ...summary } = observation;
  return summary;
}

export function rawFromObservationSource(observation: CompressedObservation): RawObservation | null {
  const source = observation.source;
  if (!source || typeof source.hookType !== "string") return null;
  const { fileCwd = source.fileCwd } = observation;
  return {
    id: observation.id,
    sessionId: observation.sessionId,
    timestamp: observation.timestamp,
    hookType: source.hookType,
    executionAgentId: source.executionAgentId,
    executionAgentType: source.executionAgentType,
    fileCwd: fileCwd === undefined ? undefined : normalizeFileCwd(fileCwd),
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


const PAGE_BYTES = 32 * 1024;
export const TURN_TEXT_LIMIT = 16 * 1024 * 1024;
type TurnRow = Pick<CompressedObservation, "id" | "sessionId" | "turnText">;
type TurnRef = NonNullable<TurnRow["turnText"]>;
export type TurnTextLoader = (session: string, id: string, ref: TurnRef) => Promise<string | undefined>;

function validGeneration(ref: TurnRef) {
  return ref.gen === undefined || (typeof ref.gen === "string" && /^[0-9a-f]{1,32}$/i.test(ref.gen));
}

function pageKey(ref: TurnRef, index: number) {
  return ref.gen ? `${ref.gen}:${index}` : String(index);
}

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

export function validTurnText(row: TurnRow, text: unknown): text is string {
  const ref = row.turnText;
  if (!ref || !validGeneration(ref) || typeof text !== "string" || !text || !Number.isSafeInteger(ref.count) ||
      ref.count < 1 || ref.count > Math.ceil(TURN_TEXT_LIMIT / (PAGE_BYTES - 3))) return false;
  const size = Buffer.byteLength(text);
  if (size > TURN_TEXT_LIMIT || size !== ref.bytes) return false;
  const bytes = Buffer.from(text);
  return checksum(bytes) === ref.sha256 && [...turnPages(bytes)].length === ref.count;
}

type TurnTextData = Record<string, Record<string, string>>;

async function archivedText(row: TurnRow, data?: TurnTextData, load?: TurnTextLoader) {
  return data?.[row.sessionId]?.[row.id] ?? (row.turnText && await load?.(row.sessionId, row.id, row.turnText));
}

export async function validateTurnTextData(
  observations?: Record<string, TurnRow[]>, data?: TurnTextData, load?: TurnTextLoader,
): Promise<string | null> {
  for (const [session, rows] of Object.entries(observations ?? {})) {
    const seen = new Set<string>();
    for (const row of rows) {
      if (seen.has(row.id)) return "Duplicate observation in archive.";
      seen.add(row.id);
      if (row.turnText === undefined) continue;
      if (row.sessionId !== session || !validTurnText(row, await archivedText(row, data, load))) {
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

function freshGeneration(previous?: TurnRef) {
  let gen: string;
  do { gen = randomBytes(6).toString("hex"); } while (gen === previous?.gen);
  return gen;
}

// The observation lock serializes writers. Until publication only the staging prefix is disposable.
async function reclaimPages(kv: StateKV, row: TurnRow, gen: string, committed: boolean) {
  try {
    await clearTurnPages(kv, row.sessionId, row.id, key => key.startsWith(gen + ":") !== committed);
    // A staging rollback only cleans its own prefix, so it cannot discharge older cleanup requests.
    if (committed) await kv.delete(KV.turnPageCleanup, KV.turnText(row.sessionId, row.id)).catch(() => {});
  } catch {
    await deferTurnPageCleanup(kv, row.sessionId, row.id);
  }
}

export async function reclaimObsoleteTurnPages(kv: StateKV, row: TurnRow) {
  const ref = row.turnText;
  if (ref?.gen && validGeneration(ref)) await reclaimPages(kv, row, ref.gen, true);
}

async function stagePages(kv: StateKV, row: TurnRow, bytes: Buffer, ref: TurnRef & { gen: string }) {
  const scope = KV.turnText(row.sessionId, row.id);
  try {
    let count = 0;
    for (const page of turnPages(bytes)) {
      await kv.set(scope, pageKey(ref, count++), { text: page.toString("utf8") });
    }
    return await readTurnText(kv, { ...row, turnText: ref });
  } catch (error) {
    await reclaimPages(kv, row, ref.gen, false);
    throw error;
  }
}

export async function writeTurnText(kv: StateKV, row: TurnRow, text: string) {
  const bytes = Buffer.from(stripPrivateData(text));
  if (!bytes.length || bytes.length > TURN_TEXT_LIMIT) throw new Error("turn_text_too_large_or_empty");
  const ref = { bytes: bytes.length, sha256: checksum(bytes), count: [...turnPages(bytes)].length,
    gen: freshGeneration(row.turnText) };
  const verified = await stagePages(kv, row, bytes, ref);
  // A caller may be replacing its own unpublished draft.
  if (row.turnText && await kv.get(KV.observations(row.sessionId), row.id) === null) {
    await reclaimPages(kv, row, ref.gen, true);
  }
  row.turnText = ref;
  return verified;
}

export async function restoreObservation(
  kv: StateKV, row: CompressedObservation, data?: TurnTextData, load?: TurnTextLoader,
  onLostAck?: (committed: CompressedObservation) => Promise<void>,
) {
  const text = await archivedText(row, data, load);
  if (!row.turnText || !validTurnText(row, text)) throw new Error("Invalid retained turn text");
  const scope = KV.observations(row.sessionId);
  const previous = await kv.get<TurnRow>(scope, row.id);
  const ref = { ...row.turnText, gen: freshGeneration(previous?.turnText) };
  const staged = { ...row, turnText: ref };
  await stagePages(kv, staged, Buffer.from(text), ref);
  try {
    await kv.set(scope, row.id, staged);
  } catch (error) {
    // The store may have committed before the reply was lost. An unknown result needs both copies.
    const verify = () => kv.get<CompressedObservation>(scope, row.id);
    const committed = await verify().catch(verify).catch(() => undefined);
    if (committed === undefined) {
      await deferTurnPageCleanup(kv, row.sessionId, row.id, { staged: ref.gen, previous: previous?.turnText?.gen });
    } else {
      const published = committed?.turnText?.gen === ref.gen;
      await reclaimPages(kv, staged, ref.gen, published);
      if (published && committed) await onLostAck?.(committed);
    }
    throw error;
  }
  await reclaimPages(kv, staged, ref.gen, true);
  return staged;
}

// A malformed record can be deferred independently. Leave storage errors
// untouched so callers can apply backpressure to the entire drain.
export class TurnTextIntegrityError extends Error {}

export async function readTurnText(kv: StateKV, row: TurnRow): Promise<string> {
  const ref = row.turnText;
  if (!ref) return "";
  if (!validGeneration(ref) || !Number.isSafeInteger(ref.count) || ref.count < 1 || ref.count > Math.ceil(TURN_TEXT_LIMIT / (PAGE_BYTES - 3))) {
    throw new TurnTextIntegrityError("Invalid turn text manifest");
  }
  const scope = KV.turnText(row.sessionId, row.id);
  const parts: string[] = [];
  for (let i = 0; i < ref.count; i += 8) {
    const pages = await Promise.all(Array.from({ length: Math.min(8, ref.count - i) },
      (_, j) => kv.get<{ text: string }>(scope, pageKey(ref, i + j))));
    for (const page of pages) {
      if (!page || typeof page.text !== "string" || Buffer.byteLength(page.text) > PAGE_BYTES) {
        throw new TurnTextIntegrityError("Missing or invalid turn text page");
      }
      parts.push(page.text);
    }
  }
  const text = parts.join("");
  if (!validTurnText(row, text)) throw new TurnTextIntegrityError("Incomplete turn text");
  return text;
}
