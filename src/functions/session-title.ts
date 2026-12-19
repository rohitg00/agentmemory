import { HARNESS_TEXT } from "../capture/harness-text.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import type { StateKV } from "../state/kv.js";
import { KV } from "../state/schema.js";
import type { CompressedObservation, Session, SessionSummary } from "../types.js";

const MAX_TITLE = 80;
const MAX_PREVIEW = 200;
const MIN_WORDS = 3;
const MAX_READ = 2000;

const PASTED = /<pasted_content\b[^<>]*>([\s\S]*?)(?:<\/pasted_content\b[^<>]*>|$)/g;
const ATTACHMENT = /\[(?:Image|Pasted text|File)(?: #\d+|: source:)[^\][]*\]/gi;
const WRAPPER = /<\/?(?:user_query|USER_REQUEST)>/g;
const CODE_BLOCK = /```[\s\S]*?(?:```|$)/g;
const LINE_MARK = /^[\s#>*-]+/;
const LINK = /\bhttps?:\/\/[^\s<>"'`]+/g;
const UNIX_PATH = /(?<![\w./~-])~?(?:\/[\w.@+-]+){3,}\/?/g;
const WINDOWS_PATH = /\b[A-Za-z]:\\(?:[^\\\s]+\\)*([^\\\s]+)/g;
const UNBROKEN = /[\w/+=-]{20,}/g;
const MIXED_RUN = /(?=[A-Za-z]*\d)(?=\d*[A-Za-z])[A-Za-z0-9]{16,}/;
const UUID = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/i;
const NO_SPACES_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/gu;
// What Claude Code writes when it resumes a long session or loads a skill. A transcript marks these lines, a stored prompt doesn't.
const RESUMED_OR_SKILL = /^(?:This session is being continued from a previous conversation|Base directory for this skill:)/;
// What OpenCode calls a session until it has named it.
const PLACEHOLDER = /^(?:New|Child) session - \d{4}-\d{2}-\d{2}T/;

type Titled = Pick<Session, "title" | "titleAt" | "fallbackTitle" | "firstPrompt">;

function fromHarness(text: string): boolean {
  return HARNESS_TEXT.test(text) || RESUMED_OR_SKILL.test(text);
}

// What the person typed and what they pasted, or null when their agent's harness wrote the whole prompt.
function readPrompt(prompt: string | undefined): { own: string; pasted: string } | null {
  const text = prompt?.trim();
  if (!text || fromHarness(text) || PLACEHOLDER.test(text)) return null;
  const pasted: string[] = [];
  const own = text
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
  return parts.at(-1) ?? host;
}

// Keys, hashes and ids name nothing, and a pasted key must not become a heading.
function withoutOpaque(text: string): string {
  return text.replace(UNBROKEN, (token) => (MIXED_RUN.test(token) || UUID.test(token) ? "…" : token));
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

// What firstPrompt becomes when a prompt arrives, or undefined when it stays.
// It is the first prompt a person sent and, until there is one, the first text their agent's harness sent.
// A prompt that is only a paste keeps its tags. Without them the paste would pass for the person's own words and name the session.
export function nextFirstPrompt(current: string | undefined, prompt: string): string | undefined {
  if (current && promptPreview(current)) return undefined;
  const read = readPrompt(prompt);
  if (read?.own) return excerpt(read.own);
  if (current && !read?.pasted) return undefined;
  return excerpt(prompt) || undefined;
}

// The first prompt among prompts that are already in order.
export function firstPromptOf(prompts: { text: string }[]): string | undefined {
  let first: string | undefined;
  for (const { text } of prompts) first = nextFirstPrompt(first, text) ?? first;
  return first;
}

export function givenTitle(title: unknown): string | undefined {
  if (typeof title !== "string" || PLACEHOLDER.test(title.trim())) return undefined;
  return title.replace(/\s+/g, " ").trim().slice(0, MAX_PREVIEW) || undefined;
}

// A session is named after its earliest prompt that says what it is about, whatever order the prompts arrive in.
// A title without titleAt came from the agent itself, so it stays.
export function titleFromPrompt(session: Titled, prompt: string, at: string): Required<Pick<Session, "title" | "titleAt">> | null {
  const isEarlier = Date.parse(at) < Date.parse(session.titleAt ?? "");
  const named = session.title ? !isEarlier : Boolean(promptTitle(session.firstPrompt));
  const title = named ? undefined : promptTitle(prompt);
  return title ? { title, titleAt: at } : null;
}

// Undefined when nothing says what the session is about. A list then shows its project and its prompt.
export function sessionTitle(session: Session, summary?: SessionSummary | null): string | undefined {
  if (session.title && !session.titleAt) return session.title;
  return givenTitle(summary?.title) ?? session.title ?? promptTitle(session.firstPrompt) ?? session.fallbackTitle;
}

function storedPrompt(observation: CompressedObservation): string | undefined {
  if (observation.source) {
    return observation.source.hookType === "prompt_submit" ? observation.source.userPrompt : undefined;
  }
  return observation.title === "prompt_submit" ? observation.narrative : undefined;
}

function storedPrompts(observations: CompressedObservation[]): { text: string; at: string }[] {
  return observations.flatMap((observation) => {
    const text = storedPrompt(observation);
    return text ? [{ text, at: observation.timestamp }] : [];
  });
}

function isEdit({ type }: CompressedObservation): boolean {
  return type === "file_edit" || type === "file_write";
}

function editedFiles(observations: CompressedObservation[]): string | undefined {
  const edits = new Map<string, number>();
  for (const { files } of observations.filter(isEdit)) {
    for (const file of files ?? []) edits.set(file, (edits.get(file) ?? 0) + 1);
  }
  const names = [...edits].sort((a, b) => b[1] - a[1]).map(([file]) => file.split(/[\\/]/).pop());
  if (names.length === 0) return undefined;
  if (names.length < 3) return `Edited ${names.join(" and ")}`;
  return `Edited ${names[0]}, ${names[1]} and ${names.length - 2} more ${names.length === 3 ? "file" : "files"}`;
}

function titleFromCapture({ firstPrompt, startedAt }: Session, observations: CompressedObservation[]): Titled {
  const prompts = storedPrompts(observations);
  // A full session drops its oldest observations, so its first prompt can be gone. It still names the session.
  const first = promptTitle(firstPrompt);
  if (first && !prompts.some(({ text }) => promptPreview(text) === firstPrompt)) return { title: first, titleAt: startedAt };

  let found: Titled = {};
  for (const { text, at } of prompts) found = titleFromPrompt(found, text, at) ?? found;
  return found.title ? found : { fallbackTitle: editedFiles(observations) };
}

// What a session captured, in the order it happened.
async function capturedBy(kv: StateKV, id: string): Promise<CompressedObservation[]> {
  const observations = (await kv.list<CompressedObservation>(KV.observations(id))).filter(Boolean);
  return observations.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
}

// Names a session that has no title yet from everything it captured: its prompts, or else the files it edited.
// It reads them under the lock, so a prompt that was forgotten in the meantime cannot name the session.
export async function nameSession(kv: StateKV, id: string): Promise<boolean> {
  return withKeyedLock(`obs:${id}`, async () => {
    const session = await kv.get<Session>(KV.sessions, id);
    if (!session?.id || session.title) return false;
    const found = titleFromCapture(session, await capturedBy(kv, id));
    if (!found.title && (!found.fallbackTitle || found.fallbackTitle === session.fallbackTitle)) return false;
    await kv.update(KV.sessions, id, Object.entries(found).map(([path, value]) => ({ type: "set", path, value })));
    return true;
  });
}

// The name OpenCode gave the session, in the event that carries it.
function agentTitle({ source }: CompressedObservation): string | undefined {
  if ((source?.hookType as string) !== "session_updated") return undefined;
  return givenTitle((source?.payload as { title?: unknown } | undefined)?.title);
}

function gaveTitle(observation: CompressedObservation, { title, titleAt }: Session): boolean {
  if (!title) return false;
  if (!titleAt) return agentTitle(observation) === title;
  const prompt = storedPrompt(observation);
  if (prompt === undefined && observation.source) return false;
  return observation.timestamp === titleAt || promptTitle(prompt) === title;
}

function gaveFirstPrompt(observation: CompressedObservation, { firstPrompt }: Session): boolean {
  const prompt = storedPrompt(observation);
  return prompt !== undefined && firstPrompt !== undefined && [promptPreview(prompt), excerpt(prompt)].includes(firstPrompt);
}

// Text that a session took from an observation goes when somebody forgets that observation. The title, the first prompt
// and the edited files are then worked out again from the rest. The caller holds the session's lock, and calls the
// returned function to put the text back when it cannot delete the observation after all.
export async function forgetInSession(kv: StateKV, id: string, observationId: string): Promise<() => Promise<void>> {
  const nothingToPutBack = async (): Promise<void> => {};
  const session = await kv.get<Session>(KV.sessions, id);
  const forgotten = await kv.get<CompressedObservation>(KV.observations(id), observationId);
  if (!session?.id || !forgotten) return nothingToPutBack;
  const titleGoes = gaveTitle(forgotten, session);
  const firstPromptGoes = gaveFirstPrompt(forgotten, session);
  const filesGo = Boolean(session.fallbackTitle) && isEdit(forgotten);
  if (!titleGoes && !firstPromptGoes && !filesGo) return nothingToPutBack;

  const rest = (await capturedBy(kv, id)).filter((observation) => observation.id !== observationId);
  const { title, titleAt, fallbackTitle, firstPrompt } = session;
  const before: Titled = { title, titleAt, fallbackTitle, firstPrompt };
  const after = { ...before };
  if (firstPromptGoes) after.firstPrompt = firstPromptOf(storedPrompts(rest));
  if (filesGo) after.fallbackTitle = editedFiles(rest);
  if (titleGoes) {
    const given = rest.map(agentTitle).filter(Boolean).at(-1);
    Object.assign(after, { title: given, titleAt: undefined }, given ? {} : titleFromCapture({ ...session, ...after }, rest));
  }
  const write = async (text: Titled): Promise<void> => {
    await kv.update(KV.sessions, id, Object.entries(text).map(([path, value]) =>
      value === undefined ? { type: "remove", path } : { type: "set", path, value }));
  };
  await write(after);
  return () => write(before);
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
