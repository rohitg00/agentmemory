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
