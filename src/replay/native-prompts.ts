import { BACKFILL_PROMPT_LIMIT, backfillPromptProof, captureKey, deriveEventId } from "../capture/event-id.js";
import { promptContentKey } from "../capture/prompt-ledger.js";
import { sourcePromptCut } from "../functions/observation-source.js";
import { truncateText } from "../hooks/_capture-filter.js";
import type { CompressedObservation, RawObservation } from "../types.js";

export function isUntyped({ userPrompt, raw }: RawObservation): boolean {
  const flags = raw as { isMeta?: boolean; isSidechain?: boolean; isCompactSummary?: boolean } | null;
  return Boolean(userPrompt && (flags?.isMeta || flags?.isSidechain || flags?.isCompactSummary));
}

// SessionEnd cuts before storage, so the retained source can look complete.
// Match both the retained prefix and the full prompt's identity on those rows.
export function coversNativePrompts(
  saved: CompressedObservation[], observations: RawObservation[], project: string,
): boolean {
  const prompts = new Set<string>();
  const backfills = new Map<string, string>();
  for (const obs of observations) {
    if (!obs.userPrompt || isUntyped(obs)) continue;
    const text = obs.userPrompt.trim();
    const key = promptContentKey(text);
    if (key) prompts.add(key);
    if (text.length <= BACKFILL_PROMPT_LIMIT) continue;
    backfills.set(backfillPromptProof(text), text);
    // Older Claude hooks hashed the complete text with the native prompt ID.
    const promptId = (obs.raw as { promptId?: unknown } | null)?.promptId;
    if (typeof promptId === "string" && promptId.trim()) {
      const event = deriveEventId("prompt_submit", obs.sessionId, { prompt_id: promptId, prompt: text }, undefined);
      backfills.set(captureKey(project, obs.sessionId, event), text);
    }
  }

  let matched = false;
  for (const { source, origin, captureKey: capture } of saved) {
    if (source?.hookType !== "prompt_submit" || !source.userPrompt) continue;
    const proof = origin?.channel === "user" && origin.detail?.startsWith("backfill:") ? origin.detail : undefined;
    const cut = sourcePromptCut(source);
    if (!proof && !cut) {
      const key = promptContentKey(source.userPrompt);
      if (!key) continue;
      if (prompts.has(key)) {
        matched = true;
        continue;
      }
    }
    const full = backfills.get(proof ?? capture ?? "");
    if (!proof && cut && !full) continue;
    if (!full || (cut ? !full.startsWith(source.userPrompt) : truncateText(full, BACKFILL_PROMPT_LIMIT) !== source.userPrompt)) return false;
    matched = true;
  }
  return matched;
}
