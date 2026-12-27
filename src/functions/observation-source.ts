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
