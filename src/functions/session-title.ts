import { HARNESS_TEXT } from "../capture/harness-text.js";
import { logger } from "../logger.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import type { StateKV } from "../state/kv.js";
import { KV } from "../state/schema.js";
import type { CompressedObservation, ObservationSource, Origin, Session, SessionSummary } from "../types.js";
import type { StoredObservation } from "./compression-state.js";
import { stripPrivateData } from "./privacy.js";

const MAX_TITLE = 80;
const MAX_PREVIEW = 200;
const MIN_WORDS = 3;
const MAX_READ = 2000;

// The VS Code extension of Claude Code puts the open file and the selected text in front of a prompt.
const EDITOR_NOTE = /<(ide_[a-z_]+)>[\s\S]*?(?:<\/\1>|$)/g;
const PASTED = /<pasted_content\b[^<>]*(?:>|$)([\s\S]*?)(?:<\/pasted_content\b[^<>]*>|$)/g;
const ATTACHMENT = /\[(?:Image|Pasted text|File)(?: #\d+|: source:)[^\][]*\]/gi;
const WRAPPER = /<\/?(?:user_query|USER_REQUEST)>/g;
const CODE_BLOCK = /```[\s\S]*?(?:```|$)/g;
const LINE_MARK = /^[\s#>*-]+/;
const LINK = /\bhttps?:\/\/[^\s<>"'`]+/g;
const UNIX_PATH = /(?<![\w./~-])~?(?:\/[\w.@+-]+){3,}\/?/g;
const WINDOWS_PATH = /\b[A-Za-z]:\\(?:[^\\\s]+\\)*([^\\\s]+)/g;
const UNBROKEN = /[\w/+=-]{20,}/g;
const MIXED_RUN = /(?=[A-Za-z]*\d)(?=\d*[A-Za-z])[A-Za-z0-9]{16,}/;
// Hugging Face keys are letters only, and the ids of posts and messages digits only.
const LETTER_KEY = /hf_[A-Za-z]{20,}/;
const LONG_NUMBER = /(?:\b[a-z])?\d{15,}/g;
const UUID = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/i;
const NO_SPACES_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/gu;
// What Claude Code writes when it resumes a long session or loads a skill. A transcript marks these lines, a stored prompt doesn't.
const RESUMED_OR_SKILL = /^(?:This session is being continued from a previous conversation|Base directory for this skill:)/;
// How an import marks a prompt that nobody typed. The transcript says so, the stored text does not.
export const UNTYPED_PROMPT = "jsonl-untyped";
// What OpenCode calls a session until it has named it.
const PLACEHOLDER = /^(?:New|Child) session - \d{4}-\d{2}-\d{2}T/;

type Titled = Pick<Session, "title" | "titleAt" | "fallbackTitle" | "firstPrompt" | "firstPromptAt">;

function fromHarness(text: string): boolean {
  return HARNESS_TEXT.test(text) || RESUMED_OR_SKILL.test(text);
}

// What the person typed and what they pasted, or null when their agent's harness wrote the whole prompt.
function readPrompt(prompt: unknown): { own: string; pasted: string } | null {
  const text = typeof prompt === "string" ? prompt.trim() : "";
  if (!text || fromHarness(text) || PLACEHOLDER.test(text)) return null;
  const pasted: string[] = [];
  const own = text
    .replace(EDITOR_NOTE, " ")
    .replace(WRAPPER, " ")
    .replace(PASTED, (_, paste: string) => {
      pasted.push(paste);
      return "\n";
    })
    .replace(ATTACHMENT, " ")
    .trim();
  return fromHarness(own) ? null : { own, pasted: pasted.join("\n").trim() };
}

function shortLink(link: string): string {
  const [, host, path = ""] = /^https?:\/\/(?:www\.)?([^/?#]+)([^?#]*)/.exec(link) ?? [];
  if (!host) return "";
  const parts = path.replace(/[.,;:!?)\]]+$/, "").split("/").filter(Boolean);
  const [, repo, kind, number] = parts;
  if (host === "github.com" && repo) {
    return number && (kind === "pull" || kind === "issues") ? `${repo}#${number}` : repo;
  }
  const last = parts.at(-1);
  return last && withoutOpaque(last) === last ? last : host;
}

// Keys, hashes and ids name nothing, and a pasted key must not become a heading.
function withoutOpaque(text: string): string {
  return text
    .replace(UNBROKEN, (token) => ([MIXED_RUN, LETTER_KEY, UUID].some((opaque) => opaque.test(token)) ? "…" : token))
    .replace(LONG_NUMBER, "…");
}

function wordCount(text: string): number {
  return text.match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}'’._#/-]*/gu)?.length ?? 0;
}

function saysEnough(text: string): boolean {
  return wordCount(text) >= MIN_WORDS || (text.match(NO_SPACES_SCRIPT)?.length ?? 0) >= 6;
}

function shorten(text: string): string {
  if (text.length <= MAX_TITLE) return text;
  const cut = text.slice(0, MAX_TITLE - 1);
  const space = cut.lastIndexOf(" ");
  const kept = space > MAX_TITLE / 2 ? cut.slice(0, space) : cut.replace(/[\uD800-\uDBFF]$/, "");
  return `${kept.replace(/[\s,;:.-]+$/, "")}…`;
}

// The first line that says something, joined with the next ones while it doesn't, up to the end of its first sentence.
function firstStatement(text: string): string {
  const readable = text
    .slice(0, MAX_READ)
    .replace(CODE_BLOCK, "\n")
    .replace(LINK, shortLink)
    .replace(UNIX_PATH, (path) => path.split("/").filter(Boolean).at(-1) ?? "")
    .replace(WINDOWS_PATH, "$1");
  let statement = "";
  for (const line of withoutOpaque(readable).split("\n")) {
    statement = `${statement} ${line.replace(LINE_MARK, "")}`.replace(/\s+/g, " ").trim();
    if (saysEnough(statement)) break;
  }
  const sentence = /^.+?[.!?](?=\s)/.exec(statement)?.[0];
  return shorten(sentence && saysEnough(sentence) ? sentence.replace(/\.$/, "") : statement);
}

// A title from the words the person typed, or undefined when they say too little ("status?").
export function promptTitle(prompt: string | undefined): string | undefined {
  const title = firstStatement(readPrompt(prompt)?.own ?? "");
  return saysEnough(title) ? title : undefined;
}

function excerpt(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, MAX_PREVIEW);
}

// The start of a prompt without the tags around pasted text. Empty when nobody typed it.
export function promptPreview(prompt: string | undefined): string {
  const read = readPrompt(prompt);
  return read ? excerpt(read.own || read.pasted) : "";
}

// Whether a prompt is older than the one that a text came from. A stored time that cannot be read loses against any that can.
// Without a stored time the text is the agent's own, or nobody knows when it was said, so it stays.
function isEarlier(at: string, stored: string | undefined): boolean {
  if (!stored) return false;
  const time = Date.parse(at);
  return !Number.isNaN(time) && !(time >= Date.parse(stored));
}

// The first prompt of a session is the earliest one a person sent and, until there is one, the earliest text their agent's harness sent.
// Null when it stays as it is.
// A prompt that is only a paste keeps its tags. Without them the paste would pass for the person's own words and name the session.
export function nextFirstPrompt({ firstPrompt, firstPromptAt }: Titled, prompt: string, at: string): Required<Pick<Session, "firstPrompt" | "firstPromptAt">> | null {
  const text = excerpt(readPrompt(prompt)?.own || prompt);
  const isTyped = Boolean(promptPreview(prompt));
  const wasTyped = Boolean(promptPreview(firstPrompt));
  const isBetter = !firstPrompt || (isTyped === wasTyped ? isEarlier(at, firstPromptAt) : isTyped);
  return text && isBetter ? { firstPrompt: text, firstPromptAt: at } : null;
}

export function givenTitle(title: unknown): string | undefined {
  if (typeof title !== "string" || PLACEHOLDER.test(title.trim())) return undefined;
  const text = withoutOpaque(title.slice(0, MAX_READ)).replace(/\s+/g, " ").trim().slice(0, MAX_PREVIEW);
  return /[^\s…]/.test(text) ? text : undefined;
}

// A session is named after its earliest prompt that says what it is about, whatever order the prompts arrive in.
// A title without titleAt came from the agent itself, so it stays. A row from before titles counts as named by its first prompt.
export function titleFromPrompt({ title, titleAt, firstPrompt, firstPromptAt }: Titled, prompt: string, at: string): Required<Pick<Session, "title" | "titleAt">> | null {
  const [name, namedAt] = title ? [title, titleAt] : [promptTitle(firstPrompt), firstPromptAt];
  const next = name && !isEarlier(at, namedAt) ? undefined : promptTitle(prompt);
  return next ? { title: next, titleAt: at } : null;
}

// What a session takes from a prompt. Both parts go by the session as it was before this prompt.
export function takeFromPrompt(session: Titled, prompt: string, at: string): Titled {
  return { ...titleFromPrompt(session, prompt, at), ...nextFirstPrompt(session, prompt, at) };
}

// Undefined when nothing says what the session is about. A list then shows its project and its prompt.
export function sessionTitle(session: Session, summary?: SessionSummary | null): string | undefined {
  if (session.title && !session.titleAt) return session.title;
  // A summary from before something was forgotten can still tell it.
  const isCurrent = !session.forgottenAt || Date.parse(summary?.createdAt ?? "") > Date.parse(session.forgottenAt);
  const summarized = isCurrent ? givenTitle(summary?.title) : undefined;
  return summarized ?? session.title ?? promptTitle(session.firstPrompt) ?? session.fallbackTitle;
}

type Captured = Partial<Pick<ObservationSource, "userPrompt" | "payload" | "truncated">> & { hookType?: string };

// The hook that can give a session a text, by the channel of an origin. A tool call gives none.
const HOOK_BY_CHANNEL: Partial<Record<Origin["channel"], string>> = { user: "prompt_submit", agent: "session_updated", tool: "post_tool_use" };

// Whether an LLM wrote over a row. The plain copy of an event has no facts and a confidence of 0.3, and that of a prompt is
// titled "prompt_submit". Up to 0.9.29 a reply without facts was kept too, with a confidence that says how complete it was.
function isRewritten(observation: StoredObservation): boolean {
  if ("hookType" in observation) return false;
  const { facts, confidence, type, title } = observation;
  return Boolean(facts?.length) || (title !== "prompt_submit" && (type === "conversation" || (confidence ?? 0.3) !== 0.3));
}

// What a row still tells about the event it was made from. It is truncated when the words of that event are not all there.
function capturedFrom(observation: StoredObservation): Captured {
  // Up to 0.9.30 a failed compression left the row as it was captured.
  if ("hookType" in observation) return { ...observation, payload: observation.raw };
  const { source, title, narrative, origin } = observation;
  if (source) return source;
  if (isRewritten(observation)) return { hookType: origin && HOOK_BY_CHANNEL[origin.channel], truncated: true };
  return { hookType: title, userPrompt: narrative, truncated: title !== "prompt_submit" || /…$/.test(narrative) };
}

function storedPrompt(observation: StoredObservation): string | undefined {
  const { hookType, userPrompt } = capturedFrom(observation);
  return hookType === "prompt_submit" && typeof userPrompt === "string" ? userPrompt : undefined;
}

// The name OpenCode gave the session, in the event that carries it.
function agentTitle(observation: StoredObservation): string | undefined {
  const { hookType, payload } = capturedFrom(observation);
  return hookType === "session_updated" ? givenTitle((payload as { title?: unknown } | undefined)?.title) : undefined;
}

// Every text that a session can have taken from an observation. Older versions kept the first prompt with its tags.
function wordsOf(observation: StoredObservation): (string | undefined)[] {
  const prompt = storedPrompt(observation);
  return [agentTitle(observation), promptTitle(prompt), promptPreview(prompt), excerpt(prompt ?? "")];
}

// How a prompt starts, with its tags and without them.
function startsOf(prompt: string): string[] {
  return [excerpt(prompt), promptPreview(prompt)].filter(Boolean).map((start) => stripPrivateData(start).slice(0, MAX_PREVIEW / 2));
}

// Whether a first prompt is the prompt of an observation, also when the two were not kept in the same way: 0.9.30 could leave a
// key in the first prompt that it redacted in the observation. Only the first half counts, because a key can be cut at the end.
function isPromptOf(observation: StoredObservation, firstPrompt: unknown): boolean {
  const prompt = storedPrompt(observation);
  if (!prompt || typeof firstPrompt !== "string") return false;
  const starts = startsOf(firstPrompt);
  return startsOf(prompt).some((start) => starts.includes(start));
}

function fromPrompts(observations: StoredObservation[]): Titled {
  const found: Titled = {};
  for (const observation of observations) {
    const prompt = observation.origin?.detail === UNTYPED_PROMPT ? undefined : storedPrompt(observation);
    if (prompt) Object.assign(found, takeFromPrompt(found, prompt, observation.timestamp));
  }
  return found;
}

function isEdit(observation: StoredObservation): observation is CompressedObservation {
  return "type" in observation && (observation.type === "file_edit" || observation.type === "file_write");
}

function countEach(values: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return counts;
}

function editedFiles(observations: StoredObservation[]): string | undefined {
  // An imported row can hold anything in its files.
  const files = observations.filter(isEdit).flatMap((edit): unknown[] => (Array.isArray(edit.files) ? edit.files : []));
  const edits = countEach(files.filter((file) => typeof file === "string"));
  const paths = [...edits].sort((a, b) => b[1] - a[1])
    .map(([file]) => file.split(/[\\/]/).filter(Boolean).map(withoutOpaque))
    .filter((path) => path.length > 0);
  // Files with the same name are told apart by their folder.
  const sameName = countEach(paths.map((path) => path.at(-1)!));
  const names = [...new Set(paths.map((path) => path.slice(sameName.get(path.at(-1)!)! > 1 ? -2 : -1).join("/")))];
  if (names.length === 0) return undefined;
  if (names.length < 3) return shorten(`Edited ${names.join(" and ")}`);
  return shorten(`Edited ${names[0]}, ${names[1]} and ${names.length - 2} more ${names.length === 3 ? "file" : "files"}`);
}

function titleFromCapture({ firstPrompt, firstPromptAt, startedAt, summary }: Session, observations: StoredObservation[]): Titled {
  // The title that the agent sent at the start of the session is kept as its summary.
  const given = observations.map(agentTitle).filter(Boolean).at(-1) ?? givenTitle(summary);
  if (given) return { title: given };
  // A full session drops its oldest observations, so its first prompt can be gone. It still names the session.
  const first = promptTitle(firstPrompt);
  if (first && !observations.some((observation) => isPromptOf(observation, firstPrompt))) {
    return { title: first, titleAt: firstPromptAt ?? startedAt };
  }
  const { title, titleAt } = fromPrompts(observations);
  return title ? { title, titleAt } : { fallbackTitle: editedFiles(observations) };
}

// What a session captured, in the order it happened.
async function capturedBy(kv: StateKV, id: string): Promise<StoredObservation[]> {
  const observations = (await kv.list<StoredObservation>(KV.observations(id))).filter(Boolean);
  const time = ({ timestamp }: StoredObservation): number => Date.parse(timestamp) || 0;
  return observations.sort((a, b) => time(a) - time(b));
}

// Names a session that has no title yet from everything it captured: the agent's own title, its prompts, or else the files it edited.
// It works under the lock, so a prompt that was forgotten in the meantime cannot name the session, and a forgotten session does not come back.
export async function nameSession(kv: StateKV, id: string): Promise<boolean> {
  return withKeyedLock(`obs:${id}`, async () => {
    const session = await kv.get<Session>(KV.sessions, id);
    if (!session?.id || session.title) return false;
    const found = titleFromCapture(session, await capturedBy(kv, id));
    if (!found.title && (!found.fallbackTitle || found.fallbackTitle === session.fallbackTitle)) return false;
    await kv.update(KV.sessions, id, Object.entries(found).map(([path, value]) => ({ type: "set", path, value })));
    return true;
  }).catch((err) => {
    // The session then stays without a name. The other work of a stop event and the other sessions go on.
    logger.warn("Naming the session failed", { sessionId: id, error: err instanceof Error ? err.message : String(err) });
    return false;
  });
}

// Which texts of a session go with an observation that somebody forgets: those with the same words and those of the same time.
// A text without a time also goes when the row no longer tells everything it held, because nothing can show then that
// the text came from somewhere else.
function textsToForget(forgotten: StoredObservation, session: Session): Record<"title" | "firstPrompt" | "summary" | "files", boolean> {
  const { title, titleAt, fallbackTitle, firstPrompt, firstPromptAt, startedAt, summary } = session;
  const { hookType, truncated } = capturedFrom(forgotten);
  const words = wordsOf(forgotten);
  const gave = (text: string | undefined, at: string | undefined, hook: string): boolean => {
    if (!text) return false;
    if (words.includes(text)) return true;
    if (hookType && hookType !== hook) return false;
    if (at) return forgotten.timestamp === at;
    // The summary is the title that the agent sent at the start, so the same text came from no observation.
    return text !== summary && Boolean(truncated);
  };
  const gaveTitle = gave(title, titleAt, titleAt ? "prompt_submit" : "session_updated");
  const gaveFirstPrompt = gave(firstPrompt, firstPromptAt, "prompt_submit") || (!firstPromptAt && isPromptOf(forgotten, firstPrompt));
  // A title that says the same as the first prompt, or has its time, came from it, so one does not outlive the other.
  const isSame = Boolean(title && (title === promptTitle(firstPrompt) || (titleAt && titleAt === (firstPromptAt ?? startedAt))));
  return {
    title: gaveTitle || (isSame && gaveFirstPrompt),
    firstPrompt: gaveFirstPrompt || (isSame && gaveTitle),
    summary: words.includes(summary),
    // An LLM can have given an edit another type since, or left out its files.
    files: Boolean(fallbackTitle) && (isEdit(forgotten) || isRewritten(forgotten)),
  };
}

// Text that a session took from an observation goes when somebody forgets that observation. The title, the first prompt
// and the edited files are then worked out again from the rest. The session also keeps the time, because a summary from
// before can still tell what was forgotten. The caller holds the session's lock. It gets the way back before anything is
// written, for when that write or the delete of the observation fails.
export async function forgetInSession(kv: StateKV, id: string, observationId: string): Promise<{ remove: () => Promise<void>; putBack: () => Promise<void> }> {
  const session = await kv.get<Session>(KV.sessions, id);
  const forgotten = await kv.get<StoredObservation>(KV.observations(id), observationId);
  if (!session || !forgotten) return { remove: async () => {}, putBack: async () => {} };

  const { title, titleAt, fallbackTitle, firstPrompt, firstPromptAt, summary, forgottenAt } = session;
  const before = { title, titleAt, fallbackTitle, firstPrompt, firstPromptAt, summary, forgottenAt };
  const after: typeof before = { ...before, forgottenAt: new Date().toISOString() };
  const goes = textsToForget(forgotten, session);
  if (goes.summary) after.summary = undefined;
  if (goes.title || goes.firstPrompt || goes.files) {
    // When the rest of a session is too large to read, the text goes without a replacement.
    const rest = (await capturedBy(kv, id).catch(() => [])).filter((observation) => observation.id !== observationId);
    if (goes.firstPrompt) {
      const left = fromPrompts(rest);
      Object.assign(after, { firstPrompt: left.firstPrompt, firstPromptAt: left.firstPromptAt });
    }
    if (goes.files) after.fallbackTitle = editedFiles(rest);
    if (goes.title) Object.assign(after, { title: undefined, titleAt: undefined }, titleFromCapture({ ...session, ...after }, rest));
  }

  const write = async (texts: typeof before): Promise<void> => {
    await kv.update(KV.sessions, id, Object.entries(texts).map(([path, value]) =>
      value === undefined ? { type: "remove", path } : { type: "set", path, value }));
  };
  return { remove: () => write(after), putBack: () => write(before) };
}

export const SESSION_TITLES_KEY = "session-titles:v1";
// Each one reads every observation of a session, so a large store names only the sessions a list shows first.
const MAX_OLDER_SESSIONS = 200;

// Before sessions had titles, a background task notice or "status?" could be all a session had for a first prompt.
// Runs once per store and names the newest sessions that have no title.
export async function nameOlderSessions(kv: StateKV): Promise<number> {
  if (await kv.get(KV.config, SESSION_TITLES_KEY)) return 0;
  const untitled = (await kv.list<Session>(KV.sessions))
    .filter((session) => session?.id && !session.title && session.observationCount > 0)
    .sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))
    .slice(0, MAX_OLDER_SESSIONS);
  let named = 0;
  for (const { id } of untitled) {
    if (await nameSession(kv, id)) named++;
  }
  await kv.set(KV.config, SESSION_TITLES_KEY, { named, at: new Date().toISOString() });
  return named;
}
