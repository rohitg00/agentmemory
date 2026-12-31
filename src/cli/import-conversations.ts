import { createHash } from "node:crypto";
import { codexTurnsEnabled } from "../config.js";
import { dirname, resolve } from "node:path";
import { guardedRecovery } from "../capture/event-record.js";
import { ambiguousPrompt, legacyTurnAddress, queuedPrivateHint, uncertainLegacyMask } from "../capture/legacy-turn.js";
import { legacyPrivateSpelling, normalizePromptCharacters, scrubCodexPrompt, scrubHookPrompt, stripPrivateData } from "../functions/privacy.js";
import { captureKey, codexEvent, internalCodexHost, legacyTurnPromptId, legacyTurnSlot, spoolDeliveryKey } from "../capture/event-id.js";
import { isSpoolTimestamp } from "../functions/capture.js";
import type { SpoolRecord } from "../capture/spool.js";
import { safeSessionId, toWellFormedUtf16 } from "../utils/utf16.js";
import type { HookPayload } from "../types.js";
import { HARNESS_TEXT } from "../capture/harness-text.js";
import { readImportFile, filterImportText, object, parseJson, parseJsonLines, restrictedMetadata, type Row } from "./import-input.js";

export const conversationSources = [
  "claude-code", "codex", "copilot", "cursor", "antigravity", "pi", "openclaw",
  "gemini", "opencode", "continue", "cline", "chatgpt", "claude", "messages",
] as const;

function invalid(): never {
  throw new Error("Invalid conversation export. Check the source and file format.");
}

function rows(value: unknown): Row[] {
  if (!Array.isArray(value) || value.length > 100_000 || !value.every(object)) invalid();
  return value;
}

function restricted(row: Row): boolean {
  const excluded = (value: unknown) => typeof value === "string" && /^(private|deleted|hidden|removed|sensitive|restricted)$/i.test(value.trim());
  return Boolean(row.isPrivate || row.is_private || row.private || row.isDeleted || row.is_deleted ||
    row.sensitive || row.isSensitive || row.is_sensitive || row.restricted || row.isRestricted || row.is_restricted ||
    row.deleted || row.deleted_at || row.deletedAt || row.hidden || row.isHidden || row.is_hidden ||
    row.is_visually_hidden_from_conversation || row.visible === false || row.isVisible === false ||
    row.is_visible === false || excluded(row.visibility) || excluded(row.status));
}

function hidden(row: Row): boolean {
  if (row.isMeta || row.isSidechain || row.isCompactSummary || row.synthetic || row.ignored ||
    (object(row.provenance) && row.provenance.kind !== "external_user") || restricted(row)) return true;
  return restrictedMetadata(row, restricted);
}

function text(value: unknown, generic = false): string {
  if (typeof value !== "string") invalid();
  let result = value.trim();
  if (/^# (?:Files mentioned by the user|Context from my IDE setup):/i.test(result)) {
    const request = /^#+ My request(?: for Codex)?:/im.exec(result);
    if (!request || /<private[\s>]/i.test(result.slice(0, request.index))) return "";
    result = result.slice(request.index + request[0].length).trim();
  }
  // Native logs can embed harness context mid-turn. Generic messages can quote these tags.
  const wrapper = generic ? result.split(/[\r\n]/, 1)[0] : result;
  if (HARNESS_TEXT.test(result) || /^<instructions\b/i.test(result) ||
      /^(?:#\s*AGENTS\.md instructions\b|\[redacted:text:)/im.test(result) ||
      /^<(?:environment_context|session_context|hook_context|turn_aborted|subagent_notification|permissions instructions|app-context|collaboration_mode|skills_instructions|user_instructions|system-reminder|task-notification)\b/im.test(wrapper)) return "";
  return result;
}

function parts(content: unknown, source?: "gemini" | "messages"): string {
  const gemini = source === "gemini";
  const generic = source === "messages";
  if (typeof content === "string") return text(content, generic);
  if (content == null) return "";
  const blocks = gemini && object(content) ? [content] : content;
  if (!Array.isArray(blocks)) invalid();
  const chunks: string[] = [];
  for (const part of blocks) {
    if (typeof part === "string") {
      chunks.push(text(part, generic));
    } else if (!object(part)) {
      invalid();
    } else if (!hidden(part) && !part.thought && !part.functionResponse && !part.functionCall &&
      (part.type === "text" || part.type === "input_text" || (gemini && part.type === undefined && "text" in part))) {
      chunks.push(text(part.text, generic));
    }
  }
  return chunks.filter(Boolean).join("\n");
}

function unwrap(content: string, tag: string): string {
  const begin = content.indexOf("<" + tag + ">");
  if (begin === -1) return /^<(?:timestamp|ADDITIONAL_METADATA|open_and_recently_viewed_files)>/i.test(content) ? "" : content;
  const end = content.indexOf("</" + tag + ">", begin);
  if (end === -1 || /<private[\s>]/i.test(content.slice(0, begin))) return "";
  return text(content.slice(begin + tag.length + 2, end));
}

function userMessage(value: unknown, source?: "messages"): string {
  if (!object(value) || typeof value.role !== "string") invalid();
  if (value.role !== "user" || hidden(value) || value.tool_call_id) return "";
  if (value.tool_calls != null && (!Array.isArray(value.tool_calls) || value.tool_calls.length > 0)) return "";
  if (!("content" in value)) invalid();
  return parts(value.content, source);
}

function codex(entries: Row[]): string[] {
  // A rollout records both the displayed user event and an augmented model input.
  const hasEvents = entries.some(row => row.type === "event_msg" &&
    object(row.payload) && row.payload.type === "user_message");
  const prompts: string[] = [];
  for (const row of entries) {
    const { type, payload } = row;
    if (typeof type !== "string" || !object(payload)) invalid();
    if (type === "session_meta" && (hidden(row) || hidden(payload) || payload.source === "subagent" ||
      (object(payload.source) && "subagent" in payload.source))) return [];
    if (type === "event_msg" && payload.type === "user_message") {
      prompts.push(hidden(row) || hidden(payload) ? "" : text(payload.message));
    } else if (!hasEvents && type === "response_item" && payload.type === "message" && payload.role === "user") {
      prompts.push(hidden(row) ? "" : userMessage(payload));
    } else if (type === "event_msg" && payload.type === "thread_rolled_back") {
      const count = payload.num_turns;
      if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) invalid();
      prompts.length = Math.max(0, prompts.length - count);
    }
  }
  return prompts;
}

function sessionLine(source: string, row: Row): string {
  if (hidden(row)) return "";
  if (source === "cursor") {
    if (typeof row.role !== "string") invalid();
    if (row.role !== "user") return "";
    if (!object(row.message)) invalid();
    if (hidden(row.message) || (row.message.role && row.message.role !== "user")) return "";
    return unwrap(parts(row.message.content), "user_query");
  }
  if (typeof row.type !== "string") invalid();
  if (source === "antigravity") {
    return row.type === "USER_INPUT" && row.source === "USER_EXPLICIT"
      ? unwrap(text(row.content), "USER_REQUEST") : "";
  }
  if (source === "copilot") {
    if (row.type !== "user.message") return "";
    const data = row.data;
    if (!object(data)) invalid();
    if (data.agentAuthored || data.isAutopilotContinuation || data.parentAgentTaskId || data.hasSubmittedTask === false ||
      (data.source && data.source !== "user") || hidden(data)) return "";
    return text(data.content);
  }
  if (source === "claude-code") {
    if (row.type !== "user") return "";
    if (!object(row.message)) invalid();
    return userMessage({ role: "user", ...row.message });
  }
  if (row.type !== "message") return "";
  const prompt = userMessage(row.message);
  if (source === "openclaw" && /^(?:Conversation info|Sender \(untrusted metadata\)|\[Queued messages|\[Inter-session message|System:|\[cron:)/im.test(prompt)) return "";
  return prompt;
}

// Edited turns may leave old prompts in the same export. Only follow the active branch.
function branch(nodes: Row, cursor: unknown, parent: string): Row[] {
  const seen = new Set<string>();
  const path: Row[] = [];
  while (cursor != null) {
    if (seen.size >= 100_000 || typeof cursor !== "string" || seen.has(cursor) || !Object.hasOwn(nodes, cursor)) invalid();
    const node = nodes[cursor];
    if (!object(node)) invalid();
    seen.add(cursor);
    path.push(node);
    cursor = node[parent];
  }
  return path.reverse();
}

function pi(entries: Row[]): Row[] {
  if (entries.some(row => row.type === "session" && hidden(row))) return [];
  const records = entries.filter(row => row.type !== "session");
  if (records.some(row => "parentId" in row)) {
    const nodes: Row = Object.create(null);
    for (const row of records) {
      if (typeof row.id !== "string" || Object.hasOwn(nodes, row.id)) invalid();
      nodes[row.id] = row;
    }
    entries = branch(nodes, records.at(-1)?.id, "parentId");
  }
  const edited = new Set(entries.filter(row => row.type === "context_edit").map(row => row.targetId));
  return entries.filter(row => !edited.has(row.id));
}

function chatgpt(conversation: Row): string[] {
  const mapping = conversation.mapping;
  if (!object(mapping)) invalid();
  const path = conversation.current_node == null
    ? rows(Object.values(mapping))
    : branch(mapping, conversation.current_node, "parent");
  if (conversation.current_node == null && path.some(node =>
    node.parent != null || (Array.isArray(node.children) && node.children.length))) invalid();
  return path.map(node => {
    const { message } = node;
    if (message == null || hidden(node)) return "";
    if (!object(message) || !object(message.author)) invalid();
    if (message.author.role !== "user" || hidden(message) || hidden(message.author)) return "";
    const content = message.content;
    if (!object(content)) invalid();
    if (hidden(content)) return "";
    if (content.content_type !== undefined && content.content_type !== "text" && content.content_type !== "multimodal_text") return "";
    if (!Array.isArray(content.parts)) invalid();
    return content.parts.filter(part => typeof part === "string").map(part => text(part)).filter(Boolean).join("\n");
  });
}

function gemini(entries: Row[]): string[] {
  const active = new Map<string | number, Row>();
  let rewindBudget = 1_000_000;
  for (const [index, row] of entries.entries()) {
    const meta = object(row.$set) ? row.$set : row;
    if (meta.kind === "subagent" || meta.subagentMetadata ||
      (!row.type && (hidden(row) || hidden(meta)))) return [];
    if ("messages" in meta) {
      active.clear();
      for (const message of rows(meta.messages)) {
        if (typeof message.id !== "string") invalid();
        active.set(message.id, message);
      }
      continue;
    }
    if ("$rewindTo" in row) {
      if (typeof row.$rewindTo !== "string" || !active.has(row.$rewindTo)) invalid();
      let remove = false;
      for (const id of active.keys()) {
        if (--rewindBudget < 0) throw new Error("Too many edits. Export the current Gemini session as JSON.");
        if (id === row.$rewindTo) remove = true;
        if (remove) active.delete(id);
      }
    } else if ("$patch" in row) {
      const patch = row.$patch;
      if (!object(patch)) invalid();
      // Keep the rewind target and its position, but discard both the original and augmented input.
      for (const update of [patch, ...rows(patch.updates ?? [])]) {
        if (typeof update.id === "string" && active.has(update.id) && ("content" in update || hidden(update))) {
          active.set(update.id, { hidden: true });
        }
      }
      for (const key of ["removeIds", "orderIds"]) {
        const ids = patch[key] ?? [];
        if (!Array.isArray(ids)) invalid();
        for (const id of ids) {
          if (typeof id !== "string") invalid();
          const entry = active.get(id);
          active.delete(id);
          if (key === "orderIds" && entry) active.set(id, entry);
        }
      }
    } else if (typeof row.type === "string") {
      active.set(typeof row.id === "string" ? row.id : index, row);
    } else if (!("sessionId" in row || "$set" in row)) invalid();
  }
  const prompts: string[] = [];
  for (const row of active.values()) {
    if (row.type !== "user" || hidden(row)) continue;
    const content = row.displayContent ?? row.content;
    if (content === undefined) invalid();
    prompts.push(parts(content, "gemini"));
  }
  return prompts;
}

function messages(input: string): Row[] {
  let value: unknown;
  try {
    value = parseJson(input);
  } catch {
    return rows(parseJsonLines(input));
  }
  if (object(value) && "messages" in value) {
    if (hidden(value) || value.kind === "subagent" || value.subagentMetadata) return [];
    return rows(value.messages);
  }
  return rows(Array.isArray(value) ? value : [value]);
}

export function parseConversation(source: string, input: string): string[] {
  let turns: string[];
  switch (source) {
    case "codex":
      turns = codex(rows(parseJsonLines(input)));
      break;
    case "pi": case "openclaw":
      turns = pi(rows(parseJsonLines(input))).map(row => sessionLine(source, row));
      break;
    case "claude-code": case "copilot": case "cursor": case "antigravity":
      turns = rows(parseJsonLines(input)).map(row => sessionLine(source, row));
      break;
    case "chatgpt": case "claude": {
      const data = parseJson(input);
      turns = rows(Array.isArray(data) ? data : [data]).filter(row => !hidden(row)).flatMap(conversation => {
        if (source === "chatgpt") return chatgpt(conversation);
        return rows(conversation.chat_messages).map(message => {
          if (typeof message.sender !== "string") invalid();
          if (message.sender !== "human" || hidden(message)) return "";
          return message.text ? text(message.text) : parts(message.content);
        });
      });
      break;
    }
    case "gemini":
      turns = gemini(messages(input));
      break;
    case "messages":
      turns = messages(input).map(row => userMessage(row, "messages"));
      break;
    case "opencode": case "continue": {
      const data = parseJson(input);
      if (!object(data)) invalid();
      if (hidden(data) || (object(data.info) && (data.info.parentID || hidden(data.info)))) return [];
      if (source === "continue") {
        turns = rows(data.history).map(row => hidden(row) ? "" : userMessage(row.message));
      } else {
        turns = rows(data.messages).map(row => {
          if (!object(row.info) || typeof row.info.role !== "string") invalid();
          if (row.info.role !== "user" || hidden(row.info) || hidden(row)) return "";
          if (!Array.isArray(row.parts)) invalid();
          return parts(row.parts);
        });
      }
      break;
    }
    case "cline":
      turns = rows(parseJson(input)).map((row, index) => {
        if (row.type !== "say" && row.type !== "ask") invalid();
        if (row.type !== "say" || row.partial || hidden(row)) return "";
        return row.say === "user_feedback" || (index === 0 && (row.say === "task" || row.say === "text"))
          ? text(row.text ?? "") : "";
      });
      break;
    default:
      invalid();
  }
  return turns.filter(Boolean);
}

export interface TurnCheckpoint {
  index: number;
  eventId: string;
  prefix: string;
}

interface TurnSelection {
  path: string;
  session: string;
  project: string;
  from: string;
  to: string;
  dryRun?: boolean;
  cursor?: TurnCheckpoint;
}

type TurnAddress = { project: string; session: string; turn: string; eventId: string };

interface RecoveryService {
  // The in-process owner guards one exact address. Guards for different
  // addresses must allow nesting, always from selection to delivery.
  withExclusionGuard: (address: TurnAddress, apply: () => Promise<void>) => Promise<void | "allowed" | "excluded">;
  invoke: (name: string, input: unknown) => Promise<unknown>;
  save: (checkpoint: TurnCheckpoint) => Promise<void>;
}

// A v1 exclusion can name the original selection. A later exclusion may
// name the canonical content ID. Hold both through the entire application.
async function withTurnExclusions(service: RecoveryService, selected: TurnAddress, delivery: TurnAddress,
  apply: () => Promise<void>) {
  if (selected.eventId === delivery.eventId && selected.session === delivery.session &&
      selected.project === delivery.project && selected.turn === delivery.turn) {
    return service.withExclusionGuard(selected, apply);
  }
  let excluded = false;
  const result = await service.withExclusionGuard(selected, async () => {
    excluded = await service.withExclusionGuard(delivery, apply) === "excluded";
  });
  return excluded ? "excluded" : result;
}

function instant(input: unknown) {
  if (typeof input !== "string" || !/(Z|[+-]\d\d:\d\d)$/.test(input)) invalid();
  const ms = Date.parse(input);
  if (!Number.isFinite(ms)) invalid();
  return ms;
}

function sourceDigest(content: string) {
  return createHash("sha256").update(normalizePromptCharacters(content).trim()).digest("hex");
}

const privateTag = /<private(?=\s|>)/i;

// Validate the entire stable snapshot before attempting the first write. Prefix hashes
// bind the selection, intervening non-message rows and the last confirmed event.
async function readTurnSelection(o: TurnSelection, notePrompt?: (turn: string, message: string) => void) {
  if (!o.path?.trim() || !o.session?.trim() || !o.project?.trim() || !o.from || !o.to) invalid();
  const start = instant(o.from);
  const end = instant(o.to);
  if (end <= start) invalid();
  // Pin one upper bound before reading the snapshot. A fast source clock
  // must not make later prompts look newer than a concurrent Forget.
  const readStartedAt = Date.now();
  const file = resolve(o.path);
  const input = await readImportFile(file, /\.(zst|zstd)$/i.test(file));
  if (!input.endsWith("\n")) throw new Error("Incomplete JSONL tail");
  const hash = createHash("sha256").update(JSON.stringify([file, o.project, o.session, start, end]));
  // Keep the original selection for the exclusion owner and the cursor.
  const original = { project: toWellFormedUtf16(o.project), sessionId: safeSessionId(o.session) };
  const canonical = { project: toWellFormedUtf16(o.project.trim()), sessionId: safeSessionId(o.session.trim()) };
  // Different follow-ups (including literal placeholders outside the
  // selection) can share one old mask. Index only digests, never its tail.
  const privateOwners = new Map<string, { digest: string; first: number; others?: number[] }>();
  const publicTimes = new Map<number, number>();
  const privateId = (turn: string, prompt: string) =>
    codexEvent(canonical.project, canonical.sessionId, "prompt_submit", { turn_id: turn, prompt })?.eventId;
  const entries = rows(parseJsonLines(input));
  const lines = input.match(/[^\n]*\n/g) ?? [];
  const recovering = notePrompt !== undefined || o.dryRun === false;
  const earlier = new Map<string, number>();
  const events = new Map<string, {
    turn: string; rawTurn: string; index: number; prefix: string;
    payload: HookPayload; legacyEventId?: string; cutoff: number; message: string; variants?: Set<string>;
  }>();
  const cancelled = new Set<string>();
  let current: string | undefined;
  let sessionSeen = false;
  let index = 0;
  for (const line of lines) {
    hash.update(line);
    if (!line.trim()) continue;
    const row = entries[index++]!;
    const p = row.payload;
    if (!object(p) || typeof row.type !== "string") invalid();
    if (row.type === "session_meta") {
      if (sessionSeen || p.id !== o.session || hidden(row) || hidden(p) || internalCodexHost(row) ||
          internalCodexHost(p) || p.source === "sdk-ts" || row.source === "sdk-ts") invalid();
      sessionSeen = true;
      continue;
    }
    if (!sessionSeen || (p.session_id !== undefined && p.session_id !== o.session)) invalid();
    if (row.type === "turn_context" || (row.type === "event_msg" && p.type === "task_started")) {
      current = !hidden(row) && !hidden(p) && !internalCodexHost(row) && !internalCodexHost(p) &&
        typeof p.turn_id === "string" ? p.turn_id : undefined;
      continue;
    }
    if (row.type !== "event_msg") continue;
    if (p.type === "thread_rolled_back") throw new Error("Rolled back transcript requires exclusion review");
    const rawTurn = typeof p.turn_id === "string" ? p.turn_id : current ?? "";
    const turn = toWellFormedUtf16(rawTurn.trim());
    if (p.type === "turn_aborted" || p.type === "task_cancelled" || p.cancelled || p.canceled) {
      if (turn) cancelled.add(turn);
      current = undefined;
      continue;
    }
    const final = p.type === "task_complete";
    if (final) current = undefined;
    // A masked spelling can collide with a literal or a different secret
    // elsewhere in the same turn, even outside the selected time window.
    if (turn && p.type === "user_message" && typeof p.message === "string") {
      notePrompt?.(turn, p.message);
      if (privateTag.test(p.message) || p.message.includes("[REDACTED]")) {
        const id = privateId(turn, legacyPrivateSpelling(p.message));
        if (id) {
          const digest = sourceDigest(p.message);
          const owner = privateOwners.get(id);
          if (!owner) privateOwners.set(id, { digest, first: index - 1 });
          else if (owner.digest !== digest) (owner.others ??= []).push(index - 1);
        }
      }
    }
    if (!turn || hidden(row) || hidden(p) || internalCodexHost(row) || internalCodexHost(p)) continue;
    const user = p.type === "user_message";
    if (!user && !final && !(p.type === "agent_message" && p.phase === "final_answer")) continue;
    const content = final ? p.last_agent_message : p.message;
    if (typeof content !== "string" || !content.trim() || (user && !text(content))) continue;
    const filtered = filterImportText(content, user ? scrubCodexPrompt : undefined);
    if (!filtered) continue;
    const at = instant(row.timestamp);
    if (at >= end || (at < start && !(user && recovering))) continue;
    const hookType = user ? "prompt_submit" : "stop";
    const field = user ? "prompt" : "last_assistant_message";
    const data = { turn_id: turn, [field]: filtered };
    const binding = codexEvent(canonical.project, canonical.sessionId, hookType, { ...p, ...data });
    if (!binding) continue;
    // Different prompts can share a redacted ID. Only the same source
    // can move a cutoff back, and only selected rows authorize a spelling.
    if (at < start) {
      const key = binding.eventId + sourceDigest(content);
      earlier.set(key, Math.min(earlier.get(key) ?? readStartedAt, at));
      continue;
    }
    // Only selected, visible examples that the current scrubber preserves
    // can participate. A literal mask or a hidden alternative rules it out.
    if (user && privateTag.test(content) && !content.includes("[REDACTED") &&
        filtered === normalizePromptCharacters(content).trim()) publicTimes.set(index - 1, at);
    const known = events.get(binding.eventId);
    if (known) {
      // Equal masks alone do not establish that the original prompts match.
      if ((known.message !== content && sourceDigest(known.message) !== sourceDigest(content)) ||
          String((known.payload.data as Row)[field]).trim() !== filtered.trim()) {
        throw new Error("Conflicting Codex turn records");
      }
      // The preview and its cursor count canonical events. A pending repair
      // also needs each eligible v1 spelling, including trailing whitespace.
      if (user) known.cutoff = Math.min(known.cutoff, at);
      if (user && notePrompt && known.message !== content) (known.variants ??= new Set([known.message])).add(content);
      continue;
    }
    events.set(binding.eventId, {
      turn, rawTurn, index: index - 1, prefix: hash.copy().digest("hex"), legacyEventId: binding.legacyEventId,
      cutoff: Math.min(readStartedAt, at), message: content,
      payload: { hookType, ...canonical, cwd: dirname(file),
        timestamp: new Date(at).toISOString(), data },
    });
  }
  if (!sessionSeen) invalid();
  const selected = [...events].filter(([, event]) => !cancelled.has(event.turn));
  if (earlier.size) {
    for (const [id, event] of selected) {
      if (event.legacyEventId) event.cutoff = earlier.get(id + sourceDigest(event.message)) ?? event.cutoff;
    }
  }
  const ownerOf = (turn: string, prompt: string) => privateOwners.get(privateId(turn, prompt) ?? "");
  const ambiguousPrivate = (turn: string, prompt: string) => !!ownerOf(turn, prompt)?.others;
  // A saved v1 capture can predate every competing comparison. Only the
  // first transcript message can claim that slot, never a pending file
  // selected by spelling alone. A missing time, tie or reorder fails closed.
  const beforeCompetitors = (turn: string, prompt: string, index: number) => {
    const owner = ownerOf(turn, prompt);
    if (owner?.first !== index || !publicTimes.has(index)) return;
    return owner.others?.reduce((end, i) => Math.min(end, publicTimes.get(i) ?? -Infinity), Infinity);
  };
  return { selected, original, fingerprint: hash.digest("hex"), ambiguousPrivate, beforeCompetitors };
}

// Recover only a real v1 pending delivery. No transcript authority or file
// path crosses the wire. The daemon owns both addresses and checks its
// exclusion fences again under the observation locks on the normal v2 path.
export async function pendingPromptSelector(o: TurnSelection, expected: string, agentId?: string) {
  if (!codexTurnsEnabled()) throw new Error("Enable Codex turn capture before recovery");
  const spellings = new Map<string, Set<string>>();
  const slots = (turn: string, message: string) => {
    // The old hook scrubbed once and appendSpool scrubbed the body again.
    const current = stripPrivateData(stripPrivateData(message));
    const legacy = privateTag.test(message) ? legacyPrivateSpelling(message) : current;
    const masked = uncertainLegacyMask(current);
    if (!masked && !current.includes("[REDACTED]") && !legacy.includes("[REDACTED]")) return [];
    const eventId = legacyTurnPromptId(o.project, o.session, turn);
    const key = (prompt: string) => spoolDeliveryKey(eventId, {
      project: o.project, sessionId: o.session, hookType: "prompt_submit", data: { turn_id: turn, prompt },
    });
    // Include literal copies in the ambiguity check even when they are
    // not eligible for recovery themselves.
    const keys = [{ key: key(current), eligible: masked, needsHint: true, oldPrivate: "" }];
    if (legacy !== current && legacy.includes("[REDACTED]")) {
      // Only v1 may have mistaken a quoted code prefix for a tag. Never
      // accept a literal mask in the transcript as evidence of redaction.
      keys.push({
        key: key(legacy),
        eligible: !message.includes("[REDACTED]"),
        needsHint: current.includes("[REDACTED_SECRET]"),
        oldPrivate: legacy,
      });
    }
    return keys;
  };
  const { selected, fingerprint, original, ambiguousPrivate } = await readTurnSelection(o, (turn, message) => {
    for (const { key } of slots(turn, message)) {
      const sources = spellings.get(key);
      if (sources) sources.add(message);
      else spellings.set(key, new Set([message]));
    }
  });
  if (fingerprint !== expected) throw new Error("Transcript or selection changed. Run the preview again.");
  // A null entry identifies an unsafe spelling. Count it as unconfirmed
  // only if that exact copy is actually present in the selected queue.
  const matches = new Map<string, { eventId: string; sessionId: string; data: Row; at: number } | null>();
  const observations = new Map<string, string[]>();
  for (const [eventId, { payload, turn, legacyEventId, cutoff: at, variants, message: first }] of selected) {
    if (!legacyEventId) continue;
    const messages = variants ?? new Set([first]);
    for (const message of messages) {
      const candidates = slots(turn, message).filter(s => s.eligible && !matches.has(s.key));
      if (!candidates.length) continue;
      // Only the freshly scrubbed transcript may reach the worker or a retained copy.
      const data = { turn_id: turn, ...scrubHookPrompt(message) };
      const verified = !message.includes("[REDACTED_SECRET]") &&
        (!data.maskKinds || (!data.maskKinds.includes("?") && data.maskKinds.length < 4095)) &&
        codexEvent(payload.project, payload.sessionId, "prompt_submit", data)?.eventId === eventId;
      for (const { key, needsHint, oldPrivate } of candidates) {
        // V1 could mask the entire suffix, including trailing whitespace.
        // Every original for this key must belong to this verified event.
        const sources = spellings.get(key);
        const safe = verified && (!oldPrivate || !ambiguousPrivate(turn, oldPrivate)) &&
          sources?.has(message) && [...sources].every(source => messages.has(source)) &&
          (!!data.maskKinds || (!needsHint && !data.prompt.includes("[REDACTED_SECRET]")));
        matches.set(key, safe ? {
          eventId, sessionId: payload.sessionId, at,
          data: oldPrivate ? { ...data, queuedPrivateHint: queuedPrivateHint(eventId, oldPrivate, data.prompt) } : data,
        } : null);
      }
    }
    // A duplicate can have been committed at either v1 address.
    const rawSlot = legacyTurnPromptId(original.project, original.sessionId, turn);
    observations.set(eventId, [
      captureKey(payload.project, payload.sessionId, eventId),
      captureKey(payload.project, payload.sessionId, legacyEventId),
      captureKey(original.project, original.sessionId, rawSlot),
    ].map(key => "obs_turn_" + key.slice(4)));
  }
  function select(record: SpoolRecord): SpoolRecord | null | undefined {
    const { body, eventId, spooledAt } = record;
    if (body.project !== o.project || body.sessionId !== o.session || body.agentId !== agentId ||
        body.hookType !== "prompt_submit" || body.legacySessionJson !== undefined ||
        (body.eventId !== undefined && body.eventId !== eventId) || legacyTurnSlot(eventId, body) !== eventId ||
        !object(body.data) || typeof body.data.prompt !== "string" ||
        !codexEvent(o.project, o.session, "prompt_submit", body.data) ||
        typeof body.cwd !== "string" || !body.cwd.trim() || !isSpoolTimestamp(body.timestamp) || !isSpoolTimestamp(spooledAt)) return;
    const match = matches.get(spoolDeliveryKey(eventId, body));
    if (!match) return match;
    const { sessionId, data, at } = match;
    return { ...record, eventId: match.eventId, spooledAt: new Date(Math.min(at, Date.parse(spooledAt))).toISOString(),
      body: {
        hookType: "prompt_submit", sessionId, project: o.project, eventId: match.eventId,
        ...(o.session !== o.session.trim() ? { legacySessionJson: JSON.stringify(o.session) } : {}),
        cwd: body.cwd, timestamp: body.timestamp, data, ...(agentId ? { agentId } : {}),
      } };
  }
  function confirms(eventId: string, id: string, duplicate: boolean) {
    const ids = observations.get(eventId);
    return duplicate ? ids?.includes(id) : ids?.[0] === id;
  }
  return { select, confirms };
}

export async function reconcileTurns(o: TurnSelection, service?: RecoveryService) {
  const dryRun = o.dryRun !== false;
  if (!dryRun && typeof service?.withExclusionGuard !== "function") throw new Error("Missing deletion/exclusion guard");
  if (!dryRun && !codexTurnsEnabled()) throw new Error("Enable Codex turn capture before recovery");
  const { selected, original, fingerprint, ambiguousPrivate, beforeCompetitors } = await readTurnSelection(o);
  const offset = o.cursor?.index ?? 0;
  const anchor = selected[offset - 1];
  const oldStop = o.cursor && anchor?.[1].payload.hookType === "stop"
    ? codexEvent(original.project, original.sessionId, "stop", anchor[1].payload.data as Row)?.eventId : undefined;
  if (o.cursor && (!Number.isSafeInteger(offset) || offset < 1 || !anchor || !o.cursor.eventId ||
      (anchor[0] !== o.cursor.eventId && oldStop !== o.cursor.eventId && anchor[1].legacyEventId !== o.cursor.eventId &&
          (!anchor[1].legacyEventId || legacyTurnPromptId(o.project, o.session, anchor[1].rawTurn.trim()) !== o.cursor.eventId)) ||
      anchor[1].prefix !== o.cursor.prefix)) throw new Error("Turn history or selection changed");
  let confirmed = 0;
  let excluded = 0;
  if (!dryRun && service) {
    for (const [eventId, { payload, turn, rawTurn, prefix, legacyEventId, index: sourceIndex, cutoff, message }] of selected.slice(offset)) {
      let applied = false;
      const { project, sessionId: session } = payload;
      const key = captureKey(project, session, eventId);
      const prior = legacyEventId && captureKey(project, session, legacyEventId);
      const old = (original.project !== project || original.sessionId !== session)
        ? legacyTurnAddress({ ...payload, ...original }, session) : undefined;
      const spooledAt = new Date(cutoff).toISOString();
      const origin = old ? { ...old, target: {
        project, sessionId: session, prior: prior ?? key, contentKey: key, queuedAt: spooledAt, mixedFinal: old.mixedFinal,
      } } : undefined;
      const selectedId = legacyTurnSlot(eventId, {
        hookType: payload.hookType, project: o.project, sessionId: o.session, data: { turn_id: rawTurn },
      }, true);
      if (!selectedId) invalid();
      const address = { project: o.project, session: o.session, turn: rawTurn, eventId: selectedId };
      // Compare a legacy preview with what live capture saw before the
      // stricter import scrubber replaced the full field. Only the prefix
      // comparison and mask positions cross this in-process boundary.
      const checkPreview = prior ? (preview: string) => {
        if (stripPrivateData(message).startsWith(preview)) return true;
        return privateTag.test(message) && normalizePromptCharacters(legacyPrivateSpelling(message))
          .trimStart().startsWith(normalizePromptCharacters(preview).trimStart());
      } : undefined;
      const maskPositions = prior ? () => scrubHookPrompt(message).maskKinds : undefined;
      // A pre-upgrade hook may have left the qualifier or the end of a
      // masked field visible. Compare its address in this guard only.
      let previous: { eventId?: string; originalId?: string; masked: boolean; privateChanged: boolean; ambiguous: boolean; before?: number } | undefined;
      const legacyId = prior ? (maskedOnly = false, atOrigin = false, comparing?: string, capturedAt?: string) => {
        if (!previous) {
          const current = stripPrivateData(message);
          const prompt = privateTag.test(message) ? legacyPrivateSpelling(message) : current;
          const privateChanged = prompt !== current && prompt.includes("[REDACTED]");
          const masked = uncertainLegacyMask(prompt) || privateChanged;
          if (maskedOnly && !masked) return;
          const data = { turn_id: turn, prompt };
          const eventId = codexEvent(project, session, "prompt_submit", data)?.eventId;
          const originalId = origin && codexEvent(origin.project, origin.sessionId, "prompt_submit", data)?.eventId;
          const ambiguous = privateChanged && (message.includes("[REDACTED]") || ambiguousPrivate(turn, prompt));
          previous = { eventId, originalId, masked, privateChanged, ambiguous,
            before: ambiguous ? beforeCompetitors(turn, prompt, sourceIndex) : undefined };
        }
        if (maskedOnly && !previous.masked) return;
        const id = atOrigin ? previous.originalId : previous.eventId;
        if (!previous.ambiguous) return id;
        // Use the existing v1 event time, not the retry or receipt clock.
        if (previous.before !== undefined && capturedAt) {
          const at = instant(capturedAt);
          if (instant(payload.timestamp) <= at && at < previous.before) return id;
        }
        // Only a real conflicting v1 row blocks recovery. With an empty
        // turn slot the two content-addressed follow-ups remain distinct.
        if (id && id === comparing) throw ambiguousPrompt;
      } : undefined;
      // Bind the two masked spellings on the first v1 write. A concurrent
      // content-addressed retry can run before capture-drain confirms it.
      const confirm = prior && legacyId ? (slot: string, actual: string, capturedAt?: string) => {
        const id = slot === prior && actual === legacyId(true, false, undefined, capturedAt) ? eventId
          : origin && slot === origin.prior && actual === legacyId(true, true, undefined, capturedAt) ? origin.eventId : undefined;
        if (id) return { eventId: id, data: previous?.privateChanged ? payload.data : undefined };
      } : undefined;
      const decision = await withTurnExclusions(service, address, { project, session, turn, eventId }, () => guardedRecovery.run(key, async () => {
        const result = await service.invoke("mem::capture", {
          payload, eventId, recovery: true, spooledAt,
        });
        if (!object(result) || result.status === "rejected" || result.eventId !== eventId ||
            typeof result.observationId !== "string" || !result.observationId.startsWith("obs_turn_")) {
          throw new Error("Codex capture refused");
        }
        const existing = origin && result.observationId === "obs_turn_" + origin.prior.slice(4) ? origin
          : origin?.mixedFinal && result.observationId === "obs_turn_" + origin.mixedFinal.slice(4)
            ? { project: origin.project, sessionId: session, prior: origin.mixedFinal }
          : prior && result.observationId === "obs_turn_" + prior.slice(4) ? { project, sessionId: session, prior } : undefined;
        if (result.state !== "completed") await service.invoke("mem::capture-retry", { key: existing?.prior ?? key });
        const drained = await service.invoke("mem::capture-drain", {
          key, ...(existing && !prior ? { priorFinal: true } : existing ? { priorPrompt: {
            project: existing.project, sessionId: existing.sessionId, key: existing.prior, prompt: (payload.data as Row).prompt,
          } } : {}),
        });
        if (!object(drained) || drained.observationId !== result.observationId) throw new Error("Capture pending");
        applied = true;
      }, checkPreview, maskPositions, legacyId, origin, confirm));
      if (decision === "excluded" && !applied) {
        await guardedRecovery.run(key, () => service.invoke("mem::capture-drain", {
          key, discard: true, ...(prior ? { discardLegacyKey: prior } : {}),
        }), undefined, undefined, legacyId, origin);
        excluded++;
      } else if (applied && (decision === undefined || decision === "allowed")) confirmed++;
      else throw new Error("Turn blocked by exclusion policy");
      await service.save({ index: offset + confirmed + excluded, eventId, prefix });
    }
  }
  return { dryRun, fingerprint, candidates: selected.length - offset, confirmed, excluded };
}
