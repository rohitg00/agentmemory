import { createHash } from "node:crypto";
import type { InboxRecord } from "../functions/capture.js";
import { readTurnText, TurnTextIntegrityError, validTurnText } from "../functions/observation-source.js";
import { isTokenAnnotation, legacyPrivateSpelling, normalizePromptCharacters, scrubCodexPrompt, stripPrivateData } from "../functions/privacy.js";
import type { StateKV } from "../state/kv.js";
import { KV } from "../state/schema.js";
import type { CompressedObservation, HookPayload, Session } from "../types.js";
import { getEnvVar } from "../config.js";
import { withKeyedLocks } from "../state/keyed-mutex.js";
import { SESSION_OWNER_ERROR, sessionOwnerConflict } from "../functions/session-owner.js";
import { captureKey, codexEvent, isValidEventId, legacyTurnPromptId } from "./event-id.js";
import { captureEventScope, guardedRecovery, matchesCapture, originDeleted, turnSlotDeleted, wasForgotten, type CompletedEvent } from "./event-record.js";

export function legacyPromptKey(payload: HookPayload) {
  if (payload.codexTurn?.role !== "user") return;
  const { project, sessionId, codexTurn } = payload;
  return captureKey(project, sessionId, legacyTurnPromptId(project, sessionId, codexTurn.turnId));
}

// Strip hints used to verify the old address and redact credentials from
// direct submissions or older hooks before anything reaches the inbox.
export function promptInboxData(input: Record<string, unknown>) {
  const { maskKinds: _previewHint, queuedPrivateHint: _queueHint, ...data } = input;
  for (const field of ["prompt", "userPrompt"]) {
    const value = data[field];
    if (typeof value === "string") data[field] = scrubCodexPrompt(value);
  }
  return data;
}

// Bind a turn-wide v1 delivery to the full prompt before its source is clipped.
export function storedTurn(payload: HookPayload, key: string | undefined, prompt: string | undefined): CompressedObservation["codexTurn"] {
  const { codexTurn: turn, project, sessionId, hookType } = payload;
  if (turn?.role !== "user" || !prompt || payload.eventId !== legacyTurnPromptId(project, sessionId, turn.turnId)) return turn;
  const binding = codexEvent(project, sessionId, hookType, { turn_id: turn.turnId, prompt });
  if (!binding) return turn;
  const verifiedPromptEventId = key && guardedRecovery.verifiedPrompt(key, binding.eventId)?.eventId;
  return { ...turn, promptEventId: binding.eventId, ...(verifiedPromptEventId ? { verifiedPromptEventId } : {}) };
}

// V1 local drains addressed turns by the original folder and session,
// even when the HTTP receiver stripped their surrounding whitespace.
export function legacyTurnAddress({ project, sessionId, hookType, data }: HookPayload, canonicalSession?: string) {
  const binding = codexEvent(project, sessionId, hookType, data as Record<string, unknown>);
  if (!binding) return;
  const key = captureKey(project, sessionId, binding.eventId);
  // The old stop hook already trimmed the session ID. A local drain
  // could therefore store the final under only the untrimmed project.
  const middle = hookType === "stop" && canonicalSession && sessionId !== canonicalSession && project !== project.trim()
    ? codexEvent(project, canonicalSession, hookType, data as Record<string, unknown>) : undefined;
  return { project, sessionId, prior: binding.legacyEventId ? captureKey(project, sessionId, binding.legacyEventId) : key,
    key, eventId: binding.eventId, ...(middle && canonicalSession ? { mixedFinal: captureKey(project, canonicalSession, middle.eventId) } : {}) };
}

// After a lost ACK a hook can replay just the trimmed address. Keep a
// routing hint in the existing, expiring receipt ledger. A hint cannot
// acknowledge an event: the caller still checks the owner, fences and
// actual observation under both session locks.
// When a session contains invalid UTF-16, the stored session IDs are
// separate hashes. Trimming one of those hashes cannot recover the other.
type AddressHint = CompletedEvent & { canonicalSession: string };

function addressHint(key: string) {
  return key + ":v1-address";
}

export async function rememberTurnAddress(
  kv: StateKV, key: string, eventId: string, canonicalSession: string,
  original: Pick<HookPayload, "sessionId" | "project">, observationId: string,
) {
  const now = new Date().toISOString();
  const hint: AddressHint = {
    key: addressHint(key), eventId, canonicalSession, observationId, project: original.project, sessionId: original.sessionId,
    acceptedAt: now, completedAt: now, attempts: 0,
  };
  await kv.set(captureEventScope(key), hint.key, hint);
}

export async function originalTurnAddress(kv: StateKV, payload: HookPayload, key: string, eventId: string) {
  const hint = await kv.get<AddressHint>(captureEventScope(key), addressHint(key));
  if (!hint || hint.key !== addressHint(key) || hint.eventId !== eventId ||
      typeof hint.project !== "string" || typeof hint.sessionId !== "string" ||
      hint.project.trim() !== payload.project || hint.canonicalSession !== payload.sessionId ||
      (hint.project === payload.project && hint.sessionId === payload.sessionId)) return;
  const old = legacyTurnAddress({ ...payload, project: hint.project, sessionId: hint.sessionId }, payload.sessionId);
  if (old && [old.prior, old.mixedFinal].some(k => k && hint.observationId === "obs_turn_" + k.slice(4))) return old;
}

// A stop has no content aliases. The exact old address is sufficient even
// if the original hook clipped its reply or its receipt has since expired.
export async function priorFinalAnswer(kv: StateKV, sessionId: string, key: string) {
  const id = "obs_turn_" + key.slice(4);
  const row = await kv.get<CompressedObservation>(KV.observations(sessionId), id);
  if (!row) return;
  if (!matchesCapture(row, sessionId, id, key) || row.codexTurn?.role !== "assistant" || row.codexTurn.event !== "stop") {
    throw new Error("Cannot verify previous Codex final answer");
  }
  if (row.turnText) await readTurnText(kv, row);
  return row;
}

// Check both addresses under their observation locks. Only a stop
// delivered with its exact old spelling can use a padded session owner.
// Keep the canonical key and ACK even when the owner uses the old name.
export async function legacyOwner(
  kv: StateKV, payload: HookPayload, origin: Pick<HookPayload, "project" | "sessionId">, explicit = true,
): Promise<{ project: string; code?: "prompt_identity" | "session_conflict" }> {
  if (getEnvVar("AGENTMEMORY_AGENT_SCOPE") !== "isolated") return { project: payload.project };
  const owner = await kv.get<Session>(KV.sessions, payload.sessionId);
  const project = explicit && payload.hookType === "stop" && owner?.project === origin.project &&
    typeof origin.project === "string" && origin.project.trim() === payload.project ? origin.project : payload.project;
  if (sessionOwnerConflict(owner, project, payload.agentId)) {
    const held = payload.hookType === "prompt_submit" && origin.sessionId === payload.sessionId &&
      !sessionOwnerConflict(owner, origin.project, payload.agentId);
    return { project, code: held ? "prompt_identity" : "session_conflict" };
  }
  if (origin.sessionId !== payload.sessionId &&
      sessionOwnerConflict(await kv.get<Session>(KV.sessions, origin.sessionId), origin.project, payload.agentId)) {
    return { project, code: "session_conflict" };
  }
  return { project };
}

// Check both spellings before the capacity fast path. Hold the same
// locks as Forget and admission until the observation has been written.
export function withTurnWriteLock<T>(
  kv: StateKV, payload: HookPayload, prior: string | undefined, key: string, run: (ownerProject: string) => Promise<T>,
  restoreIndex: (row: CompressedObservation, kv: StateKV) => Promise<void>,
) {
  const origin = payload.captureOrigin;
  return withKeyedLocks(origin ? [key, `obs:${origin.sessionId}`] : [key], async () => {
    const deleted = prior && prior !== payload.captureKey &&
      turnSlotDeleted(await kv.get<CompletedEvent>(captureEventScope(prior), prior));
    const owner = origin || deleted ? await legacyOwner(kv, payload, origin ?? payload) : undefined;
    if (owner?.code) return { success: false, code: owner.code, error: SESSION_OWNER_ERROR };
    if (origin && payload.captureKey && await originDeleted(kv, origin, payload.captureKey)) {
      return { success: false, code: "session_forgotten" };
    }
    if (deleted) return { deduplicated: true, sessionId: payload.sessionId };
    if (payload.hookType === "stop" && origin?.contentKey && origin.contentKey !== payload.captureKey) {
      // A live drain can win between selecting a parked final and retrying
      // it. Under both locks, leave the retry for the guard to reconcile.
      const middle = payload.captureKey === origin.mixedFinal;
      const session = middle ? payload.sessionId : origin.sessionId;
      const sibling = middle ? origin.prior : origin.mixedFinal;
      if (await priorFinalAnswer(kv, session, origin.contentKey) ||
          (sibling && await priorFinalAnswer(kv, origin.sessionId, sibling))) {
        return { success: false, code: "prompt_identity" };
      }
    }
    // Confirmation can land after capture admission. Recheck the complete
    // inbox text here, before observe clips it or makes any capacity changes.
    const content = payload.captureKey;
    if (prior && content && prior !== content && payload.observationId) {
      const data = payload.data as Record<string, unknown>;
      const prompt = data.prompt ?? data.userPrompt;
      const old = origin && legacyTurnAddress({ ...payload, project: origin.project, sessionId: origin.sessionId });
      const match = (old && await priorTurnPrompt(kv, old.project, old.sessionId, old.prior, old.key, prompt, { recheck: true }))
        || await priorTurnPrompt(kv, payload.project, payload.sessionId, prior, content, prompt, { recheck: true });
      if (match && !await kv.get(KV.observations(payload.sessionId), payload.observationId)) {
        if (!origin && (await legacyOwner(kv, payload, payload)).code) {
          return { success: false, code: "session_conflict", error: SESSION_OWNER_ERROR };
        }
        if (payload.captureAcceptedAt && await wasForgotten(kv, payload.sessionId, payload.captureAcceptedAt)) {
          return { success: false, code: "session_forgotten" };
        }
        if ((await kv.get<CompletedEvent>(captureEventScope(content), content))?.state === "deleted") {
          return { deduplicated: true, sessionId: payload.sessionId };
        }
        await restoreIndex(match, kv);
        return { observationId: match.id, deduplicated: true, priorPrompt: true };
      }
    }
    return run(owner?.project ?? payload.project);
  });
}

// The old hook could leave a qualifier before a mask or the tail of a
// partially matched credential after it. Neither is safe prompt content.
// Only a recovery with the original message can attest both spellings.
export function uncertainLegacyMask(prompt: unknown): boolean {
  if (typeof prompt !== "string") return false;
  const at = prompt.indexOf("[REDACTED_SECRET]");
  if (at < 0) return false;
  // A quote may have been consumed before an unterminated value. Even
  // whitespace after the first mask could introduce a hidden value tail.
  return /[_-]/.test(prompt[at - 1] ?? "") || at + "[REDACTED_SECRET]".length < prompt.length;
}

// The suffix is outside the capture key format so a literal user-supplied
// placeholder can never claim or satisfy a recovery receipt. The ordinary
// capture-event retention policy expires these alongside other receipts.
function maskReceiptKey(key: string) {
  return key + ":legacy-mask";
}

type MaskReceipt = CompletedEvent & { ambiguous?: true };

// Both helpers run under the observation lock. Replaying the transcript
// must not change the winner. A literal spelling cannot replace a proven
// conversion. Two distinct conversions cannot identify the queued copy.
export async function recordMaskReceipt(kv: StateKV, legacyId: string, done: CompletedEvent) {
  const old = captureKey(done.project, done.sessionId, legacyId);
  const scope = captureEventScope(old);
  const key = maskReceiptKey(old);
  const prior = await kv.get<MaskReceipt>(scope, key);
  if (prior?.ambiguous || (prior && prior.eventId !== legacyId && done.eventId === legacyId)) return;
  const collision = prior && prior.eventId !== legacyId && prior.eventId !== done.eventId;
  await kv.set(scope, key, { ...done, key, ...(collision ? { ambiguous: true } : {}) });
}

export async function resolveMaskReceipt(
  kv: StateKV, project: string, sessionId: string, turnId: string, key: string,
) {
  const alias = await kv.get<MaskReceipt>(captureEventScope(key), maskReceiptKey(key));
  if (!alias || alias.ambiguous || alias.key !== maskReceiptKey(key) || alias.project !== project ||
      alias.sessionId !== sessionId || !isValidEventId(alias.eventId)) return;
  const target = captureKey(project, sessionId, alias.eventId);
  if (alias.observationId !== "obs_turn_" + target.slice(4)) return;
  const receipt = await kv.get<CompletedEvent>(captureEventScope(target), target);
  if (receipt?.state === "deleted") return "deleted" as const;
  if (receipt?.observationId !== alias.observationId || receipt.eventId !== alias.eventId ||
      receipt.sessionId !== sessionId || receipt.project !== project || receipt.key !== target) return;
  const row = await kv.get<CompressedObservation>(KV.observations(sessionId), receipt.observationId);
  if (row?.codexTurn?.role !== "user" || row.codexTurn.turnId !== turnId ||
      !matchesCapture(row, sessionId, alias.observationId, target)) return;
  if (row.turnText) await readTurnText(kv, row);
  return { id: row.id, target };
}

export function matchesQueuedTurn({ payload, project, sessionId, eventId, key, observationId }: InboxRecord) {
  return !!payload?.codexTurn && payload.project === project && payload.sessionId === sessionId &&
    captureKey(project, sessionId, eventId) === key && observationId === "obs_turn_" + key.slice(4);
}

// Accept a new recovery guard for an old inbox key only when the stored
// payload independently yields both addresses.
export function queuedPriorEventId(rec: InboxRecord, key: string | undefined): string | undefined {
  const { payload, sessionId, project } = rec;
  if (!key || !matchesQueuedTurn(rec) || !payload.data || typeof payload.data !== "object") return;
  const binding = codexEvent(project, sessionId, payload.hookType, payload.data as Record<string, unknown>);
  if (!binding || binding.turn.turnId !== payload.codexTurn?.turnId) return;
  if (payload.hookType === "stop") {
    if (payload.codexTurn.role === "assistant" && rec.key === key && rec.eventId === binding.eventId) return binding.eventId;
    return;
  }
  if (!binding.legacyEventId || binding.legacyEventId !== rec.eventId) return;
  if (captureKey(project, sessionId, binding.eventId) === key ||
      guardedRecovery.legacyId(key, false, binding.eventId, payload.timestamp) === binding.eventId) return binding.eventId;
}

export const ambiguousPrompt = new Error("Cannot verify clipped legacy prompt");

// Match every possible split at a visible qualifier separator. The
// 64-character limit applies to the qualifier alone. API_KEY and
// API-KEY contain a second separator that belongs to the field name.
function clippedCredential(cut: string, kind: string | undefined) {
  // The legacy worker already scrubbed this value before truncating it.
  // Only a prefix of the mask itself can match, never a visible label.
  if (kind === "s") return false;
  if (/^(?:Bearer|Basic)\s+\S*$/i.test(cut)) return kind !== "q";
  const label = /^([\w-]+)(?:[ \t]*[:=])?$/.exec(cut)?.[1]?.toLowerCase();
  if (!label) return false;
  const names = ["password", "passwd", "apikey", "api_key", "api-key", "token",
    "secret", "credential", "authorization", "bearer", "basic"];
  // A bare field can only explain a bare prefix. Never split a stored
  // qualifier like APP_API_KEY when this mask came from "password".
  if (kind === "b") return names.some(name => name.startsWith(label));
  if (kind === "q" ? /^[\w-]{1,64}$/.test(cut) : names.some(name => name.startsWith(label))) return true;
  for (let i = 1; i <= 64 && i < label.length; i++) {
    if (label[i] !== "_" && label[i] !== "-") continue;
    const tail = label.slice(i + 1);
    if (names.some(name => name.startsWith(tail))) return true;
  }
  return false;
}

// In a pre-scrubbed hook replay, an old cut can end within the field
// name or retain punctuation that a stricter scrub now hides. Compare
// the rest of the visible text, even across several adjacent fields.
function maskedPrefix(preview: string, prompt: string, maskKinds: unknown, complete = false) {
  const mask = "[REDACTED_SECRET]";
  const hints = typeof maskKinds === "string" && maskKinds.length <= 4096 ? maskKinds : "";
  let i = 0, j = 0, ordinal = 0;
  while (i < preview.length) {
    if (prompt.startsWith(mask, j)) {
      const kind = hints[ordinal];
      const tail = hints[ordinal + 1];
      // A literal placeholder cannot absorb a qualifier, a clipped field
      // name or trailing punctuation. Older senders can lack hints.
      if (kind === "?" || kind === "s") {
        if (!preview.startsWith(mask, i)) return !complete && mask.startsWith(preview.slice(i));
        ordinal++;
        i += mask.length;
        j += mask.length;
        continue;
      }
      if (!preview.startsWith(mask, i)) {
        const cut = preview.slice(i);
        // The old scrubber could leave APP_ before a masked TOKEN value.
        // Align the masks, then continue comparing the visible suffix.
        if (kind === "q" || (!complete && !kind)) {
          const qualifier = /^[\w-]{1,64}[_-](?=\[)/.exec(cut)?.[0];
          if (qualifier) {
            i += qualifier.length;
            continue;
          }
        }
        // A remainder on a bare field means v1 already masked its label.
        // Only a cut within the placeholder can still match here.
        if (kind === "b" && (tail === '"' || tail === "'" || tail === "~")) {
          return !complete && mask.startsWith(cut);
        }
        // A preview can end at "token: number" inside "token: number|string".
        // A following space would end the field, so test the untrimmed cut.
        if (!complete && (!kind || kind === "b") && isTokenAnnotation(cut)) return true;
        // Only a masked credential allows whitespace around its delimiter.
        // Keep visible word separators significant in every other position.
        return !complete && (mask.startsWith(cut) || clippedCredential(cut.trimEnd(), kind));
      }
      ordinal++;
      i += mask.length;
      j += mask.length;
      if (tail === '"' || tail === "'") {
        ordinal++;
        while (i < preview.length && preview[i] !== tail) i += preview[i] === "\\" ? 2 : 1;
        if (i >= preview.length) return !complete || j === prompt.length;
        i++;
      } else if (tail === "~" || (!complete && !kind && (j === prompt.length || /[\s,;]/.test(prompt[j])))) {
        if (tail === "~") ordinal++;
        while (i < preview.length && !/[\s,;]/.test(preview[i])) i++;
      }
    } else if (preview[i++] !== prompt[j++]) return false;
  }
  return !complete || j === prompt.length;
}

// The hook has only delimiter hints. Never use these to confirm a match.
// A guarded import can compare both addresses from the original instead.
function ambiguousMask(old: string, current: string, hints: unknown) {
  if (!hints || !current.includes("[REDACTED_SECRET]")) return false;
  return maskedPrefix(scrubCodexPrompt(old).trim(), scrubCodexPrompt(current).trim(), hints, true);
}

// A historical prefix can disprove a replay, never prove one. Check
// the live prefix first because clipping can split a masked field.
function matchesPreview(input: string, preview: string, maskKinds: unknown) {
  if (stripPrivateData(input).startsWith(preview)) return true;
  const prefix = scrubCodexPrompt(preview).trimStart().normalize("NFD");
  const prompt = scrubCodexPrompt(input).trim().normalize("NFD");
  if (prompt.startsWith(prefix) || prompt === prefix.trimEnd()) return true;
  if (input.includes("[REDACTED_SECRET]") && maskedPrefix(prefix, prompt, maskKinds)) return true;
  // Canonical ordering may insert later marks before the last visible
  // mark. Those already visible must still occur in the same order.
  const marks = /(?<!\p{M})\p{M}+$/u.exec(prefix);
  if (!marks || !prompt.startsWith(prefix.slice(0, marks.index))) return false;
  let offset = 0;
  for (const mark of prompt.slice(marks.index)) {
    if (!/\p{M}/u.test(mark)) break;
    if (marks[0].startsWith(mark, offset)) offset += mark.length;
    if (offset === marks[0].length) return true;
  }
  return false;
}

// A v1 private mask can retain part of the original value. Compare its
// digest without putting the value on the wire or in a new replay copy.
function queuedPrivateDigest(eventId: string, spelling: string) {
  return createHash("sha256").update(eventId).update("\0").update(spelling).digest("hex");
}

const privateMask = "[REDACTED]";

export function queuedPrivateHint(eventId: string, spelling: string, clean: string) {
  // The exact spool key still selects the delivery. A saved v1 copy
  // can differ in whitespace, line endings or Unicode composition.
  const saved = normalizePromptCharacters(spelling).trim();
  const prompt = clean.trimStart();
  // The new scrubber can hide an entire credential containing the old
  // mask. Only the CLI knows where the two spellings actually diverge.
  let shared = 0;
  while (shared < saved.length && saved[shared] === prompt[shared]) shared++;
  const end = saved.indexOf(privateMask) + privateMask.length;
  return { digest: queuedPrivateDigest(eventId, saved), shared, end,
    prefix: queuedPrivateDigest(eventId, saved.slice(0, end)) };
}

export function queuedPrivateMatcher(eventId: string, clean: unknown, hint: unknown) {
  if (!hint || typeof hint !== "object" || typeof clean !== "string") return;
  const { digest, shared, end, prefix } = hint as Record<string, unknown>;
  if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest) ||
      typeof prefix !== "string" || !/^[a-f0-9]{64}$/.test(prefix) ||
      typeof shared !== "number" || !Number.isSafeInteger(shared) || shared < 0 || shared > clean.length ||
      typeof end !== "number" || !Number.isSafeInteger(end) || end < privateMask.length) return;
  // A clipped prefix can only rule out a match, never confirm one.
  const possible = (text: string, prompt: string) => {
    if (!text.startsWith(prompt.slice(0, Math.min(shared, text.length)))) return false;
    if (text.length < end) return !text.includes(privateMask);
    return queuedPrivateDigest(eventId, text.slice(0, end)) === prefix;
  };
  return (text: string, clipped = false) => {
    // Older hints hashed the exact spelling, including outer whitespace.
    const normalized = normalizePromptCharacters(text);
    if (clipped) return possible(normalized.trimStart(), clean.trimStart()) || possible(text, clean);
    const full = normalized.trim();
    return text.includes(privateMask) && (queuedPrivateDigest(eventId, full) === digest ||
      (full !== text && queuedPrivateDigest(eventId, text) === digest));
  };
}

// Before follow-ups, one key identified every user message in the turn.
// An expired receipt must not cause a second observation on replay.
export async function priorTurnPrompt(
  kv: StateKV, project: string, sessionId: string, prior: string, key: string, input: unknown,
  options: {
    maskKinds?: unknown; pending?: InboxRecord | null; legacyDelivery?: boolean; confirm?: boolean; recheck?: boolean;
    matchesQueued?: (text: string, clipped?: boolean) => boolean; lockedRow?: CompressedObservation;
  } = {},
) {
  if (typeof input !== "string") return;
  const { maskKinds, pending, legacyDelivery, confirm, matchesQueued } = options;
  const data = pending?.payload?.data as Record<string, unknown> | undefined;
  const queued = data?.prompt ?? data?.userPrompt;
  // V1 could consume an entire quoted comparison at its '>' operator.
  // That spelling can mean several different follow-ups. It can defer
  // a live replay, but only the transcript can bind the old turn slot.
  const historical = /<private(?=\s|>)/i.test(input) ? legacyPrivateSpelling(input) : undefined;
  const example = historical !== input && historical?.includes(privateMask) ? historical : undefined;
  const ambiguous = (text: string) => ambiguousMask(text, input, maskKinds) ||
    (example && scrubCodexPrompt(text).trim() === scrubCodexPrompt(example).trim());
  if (typeof queued === "string" && !guardedRecovery.legacyId(key) &&
      (matchesQueued?.(queued) || ambiguous(queued))) {
    throw ambiguousPrompt;
  }
  const id = "obs_turn_" + prior.slice(4);
  const row = options.lockedRow ?? await kv.get<CompressedObservation>(KV.observations(sessionId), id);
  if (row?.codexTurn?.role !== "user" || !matchesCapture(row, sessionId, id, prior)) return;
  // The capture locks serialize legacy queue deliveries, but not a
  // transcript confirming the old spelling under just the session lock.
  if (options.recheck && !row.codexTurn.verifiedPromptEventId) return;
  const turn_id = row.codexTurn.turnId;
  const bind = (prompt: string) => codexEvent(project, sessionId, "prompt_submit", { turn_id, prompt });
  const binding = bind(input);
  if (!binding?.legacyEventId || captureKey(project, sessionId, binding.legacyEventId) !== prior ||
      captureKey(project, sessionId, binding.eventId) !== key) return;
  const legacyId = guardedRecovery.legacyId(key);
  const turn = row.codexTurn;
  // Once a guard has bound the old spelling, only a turn-wide delivery
  // can use that spelling as an alias. A literal follow-up is distinct.
  if (!legacyDelivery && turn.promptEventId && turn.verifiedPromptEventId &&
      turn.verifiedPromptEventId !== binding.eventId) return;
  const known = (id?: string) => !!id && (id === binding.eventId ||
    (turn.verifiedPromptEventId === binding.eventId && turn.promptEventId === id) ||
    id === guardedRecovery.legacyId(key, false, id, row.timestamp));
  // Only the guarded transcript drain, holding the observation lock, can
  // bind a different spelling to a proven, complete legacy source.
  const matched = (actual: string) => {
    if (!confirm || actual !== guardedRecovery.legacyId(key, true, undefined, row.timestamp)) return row;
    if ((turn.promptEventId && turn.promptEventId !== actual) ||
        (turn.verifiedPromptEventId && turn.verifiedPromptEventId !== binding.eventId)) throw ambiguousPrompt;
    if (turn.verifiedPromptEventId === binding.eventId) return row;
    const codexTurn = { ...turn, promptEventId: actual, verifiedPromptEventId: binding.eventId };
    return kv.set(KV.observations(sessionId), id, { ...row, codexTurn }).then(() => row);
  };
  const same = (text: string) => {
    const actual = bind(text)?.eventId;
    if (actual && known(actual)) return matched(actual);
    // A pending replay may acknowledge this complete v1 row only. It
    // cannot establish a permanent alias for other deliveries.
    if (actual && matchesQueued?.(text)) return row;
    if (!legacyId && ambiguous(text)) throw ambiguousPrompt;
  };
  const source = row.source;
  const preview = source?.userPrompt;
  const alias = row.codexTurn.promptEventId;
  const recorded = typeof alias === "string" && /^evc_[a-f0-9]{32}$/.test(alias) ? alias : undefined;
  const possibleExample = !legacyId && example && (!recorded || bind(example)?.eventId === recorded) ? example : undefined;
  const distinct = recorded && !possibleExample && (legacyId || !input.includes("[REDACTED_SECRET]"));
  if (row.turnText) {
    try {
      return same(await readTurnText(kv, row));
    } catch (error) {
      if (!(error instanceof TurnTextIntegrityError)) throw error;
      // The page checksum covers raw bytes. Equivalent CRLF/NFC replays
      // still require repair before the original can be acknowledged.
      if (matchesQueued || validTurnText(row, stripPrivateData(input)) || known(recorded)) throw error;
      if (distinct) return;
      if (preview && validTurnText(row, preview)) {
        if (known(bind(preview)?.eventId)) throw error;
        if (!legacyId && ambiguous(preview)) throw ambiguousPrompt;
        return;
      }
    }
  } else {
    if (preview && !source.truncated) return same(preview);
    if (recorded && known(recorded)) return matched(recorded);
    if (!matchesQueued && distinct) return;
  }
  // Pre-upgrade previews may rule out a match. Neither their byte count
  // nor a whitespace-folded ledger proves that the unseen suffix matches.
  // Only retained previews splice their tail onto the first 2000 code
  // units. The split can drop a dangling surrogate at the join.
  const visible = row.turnText ? preview?.slice(0, 1999) : preview;
  if (visible && !guardedRecovery.matchesPreview(key, visible) &&
      !matchesQueued?.(visible, true) &&
      !(possibleExample && matchesPreview(possibleExample, visible, maskKinds)) &&
      !matchesPreview(input, visible, guardedRecovery.maskPositions(key) ?? maskKinds)) {
    // A session budget can cut the source before a custom key's
    // separator. A longer matching excerpt can rule out a safe insert,
    // but never authorizes acknowledging an unseen suffix.
    if (!row.narrative?.startsWith(visible) || bind(row.narrative)?.eventId !== binding.eventId) return;
  }
  throw ambiguousPrompt;
}
