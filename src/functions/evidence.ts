import type { IIIClient } from "iii-sdk";
import { MAX_VECTOR_PASSAGES, WorkspaceVectors } from "./workspace-vectors.js";
import { SearchIndex } from "../state/search-index.js";
import type { WorkspaceRecord } from "../types.js";

interface Passage {
  id: string;
  sourceId: string;
  session: string;
  author: string;
  role: string;
  message: number;
  start: number;
  end: number;
  content: string;
  date?: string;
  summary?: string;
}

interface Filters {
  groupBy?: "session";
  session?: string;
  from?: number;
  until?: number;
  exclude?: string[];
}

function scopeFilter(filters: Filters) {
  const excluded = new Set(filters.exclude);
  return (p: Passage) => {
    if (filters.session !== undefined && p.session !== filters.session) return false;
    if (excluded.has(p.id)) return false;
    if (filters.from === undefined && filters.until === undefined) return true;
    if (p.date === undefined) return false;
    const time = Date.parse(p.date);
    return (filters.from === undefined || time >= filters.from) &&
      (filters.until === undefined || time < filters.until);
  };
}

function reciprocalRank(rank: number) {
  return 1 / (60 + rank + 1);
}

function distinctSessions<T extends Passage>(hits: T[]): T[] {
  const seen = new Set<string>();
  return hits.filter(hit => {
    const key = conversationKey(hit);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const MAX_WIDTH = 900;
const OPENERS = new Set((
  "and but for from how that the then this these those there use what when where which who why " +
  "she her hers herself him his himself itself our ours ourselves they their theirs them themselves you your yours yourself yourselves " +
  "are was were can could did does had has have may might must shall should will would"
).split(" "));

function conversationKey(record: Pick<WorkspaceRecord, "author" | "session">) {
  return JSON.stringify([record.author, record.session]);
}

function* slices(text: string) {
  for (let start = 0; start < text.length;) {
    let end = Math.min(text.length, start + MAX_WIDTH);
    if (end < text.length) {
      if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
      const chunk = text.slice(start, end);
      const boundary = Math.max(chunk.lastIndexOf("\n"), chunk.lastIndexOf(" "));
      if (boundary > MAX_WIDTH / 2) {
        end = start + boundary;
      } else if (/[\p{L}\p{N}./\\_-]/u.test(text[end])) {
        // Keep identifiers intact in compact logs without spaces.
        const tail = /[\p{L}\p{N}./\\_-]+$/u.exec(chunk);
        if (tail?.index) end = start + tail.index;
      }
    }
    yield { start, end, content: text.slice(start, end) };
    start = end;
  }
}

function startsSentence(text: string, index: number): boolean {
  return /(?:^|[.!?\n])[\s"'`([{>*-]*$/u.test(text.slice(0, index));
}

function nameContext(text: string, match: RegExpExecArray) {
  const word = match[0];
  if (/[\p{N}_-]|\p{L}\p{Lu}/u.test(word)) return "identifier";
  if (text[match.index - 1] === "`" && text[match.index + word.length] === "`") return "quoted";
  if (OPENERS.has(word.toLowerCase())) return "plain";
  if (!startsSentence(text, match.index)) return /\p{Lu}/u.test(word) ? "identifier" : "plain";
  const suffix = text.slice(match.index + word.length);
  // In "Order can lids for the kitchen", "can" modifies a noun. Verbs like "process" and "focus" also end in s.
  const object = /^\s+can\s+([a-z]+s)\s+(?:for|from|with|in|on|at|of|to)\b/u.exec(suffix);
  if (object && !/(?:ss|us)$/u.test(object[1])) return "possibleSubject";
  if (/^(?:['’]s\b|\s+(?:is|are|was|were|has|have|had|do|does|did|will|would|can|could|may|might|must|shall|should|went)\b)/u.test(suffix)) {
    return "subject";
  }
  // A verb ending can also be a plural noun in a command such as "Build assets".
  return /^\s+[a-z]{2,}(?:s|ed)\b/u.test(suffix) ? "possibleSubject" : "plain";
}

const referenceStrength = { plain: 0, possibleSubject: 1, subject: 2, quoted: 3, identifier: 4 };

function isSubject(context: ReturnType<typeof nameContext>) {
  return context === "subject" || context === "possibleSubject";
}

// A name or code identifier in the strongest match can connect a question
// to a second source that shares no terms with the original query.
function references(text: string, query: string) {
  const known = new Set(query.toLowerCase().match(/[\p{L}\p{N}_-]+/gu));
  const names = new Map<string, {
    word: string;
    context: ReturnType<typeof nameContext>;
    quoted: Set<string>;
  }>();
  for (const match of text.matchAll(/[\p{L}\p{N}_-]{3,}/gu)) {
    const word = match[0];
    const key = word.toLowerCase();
    if (known.has(key) || text[match.index + word.length] === ":") continue;
    const previous = names.get(key);
    if (!previous && names.size === 6) continue;
    const context = nameContext(text, match);
    if (context !== "identifier" && context !== "quoted" && (OPENERS.has(key) || !/\p{Lu}/u.test(word))) continue;
    const quoted = previous?.quoted ?? new Set<string>();
    if (context === "quoted") quoted.add(word);
    if (!previous || referenceStrength[context] > referenceStrength[previous.context]) {
      names.set(key, { word, context, quoted });
    }
  }
  return names;
}

function sharesReference(text: string, names: ReturnType<typeof references>): boolean {
  for (const match of text.matchAll(/[\p{L}\p{N}_-]+/gu)) {
    const key = match[0].toLowerCase();
    const seed = names.get(key);
    if (!seed) continue;
    if (seed.context === "identifier" && !OPENERS.has(key)) return true;
    const context = nameContext(text, match);
    if (context === "identifier" || context === "quoted") return true;
    if (isSubject(context) && isSubject(seed.context)) return true;
    if (context === "subject" && seed.quoted.has(match[0]) && /\p{Lu}/u.test(match[0])) return true;
  }
  return false;
}

function compareRecords(a: WorkspaceRecord, b: WorkspaceRecord) {
  return a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
}

function addSession(index: SearchIndex, sessionId: string, eligible: Passage[]) {
  index.add({
    id: sessionId, sessionId, type: "conversation", title: "",
    narrative: eligible.map(p => p.summary ? p.summary + "\n" + p.content : p.content).join("\n"),
    timestamp: eligible[0].date ?? "", facts: [], files: [], concepts: [], importance: 5,
  });
}

type Speakers = { user: string; assistant: string };

// Require consistent labels over repeated turns. A lone heading or a quoted
// email header does not establish who is speaking.
function dialogueSpeakers(messages: WorkspaceRecord["messages"]): Speakers | undefined {
  if (messages.length < 4) return;
  const names = { user: "", assistant: "" };
  const counts = { user: 0, assistant: 0 };
  for (const { role, content } of messages) {
    if (role !== "user" && role !== "assistant") return;
    const name = /^(\p{Lu}\p{Ll}{1,39}):[ \t]+[^\s>]/u.exec(content)?.[1].toLowerCase();
    if (!name || /^(from|to|subject|date|sent)$/.test(name)) return;
    if (names[role] && names[role] !== name) return;
    names[role] = name;
    counts[role]++;
  }
  if (counts.user >= 2 && counts.assistant >= 2 && names.user !== names.assistant) return names;
}

function dialogueWeight(hit: Passage, speakers: Speakers, words: Set<string>): number {
  if (hit.start || /[\r\n]/.test(hit.content)) return 1;
  const user = words.has(speakers.user);
  if (user === words.has(speakers.assistant)) return 1;
  // A question and its reply often share words. Prefer first-person evidence
  // from the named participant over a question addressed to them.
  const named = hit.role === (user ? "user" : "assistant");
  const firstPerson = /\b(?:my|me|i|we|our)\b/i.test(hit.content);
  const weight = named ? (firstPerson ? 2 : 1.5) : 1;
  return /[?？]\s*$/.test(hit.content) ? weight * 0.8 : weight;
}

export class EvidenceIndex {
  private readonly speakers = new Map<string, Speakers>();
  private readonly vectors = new WorkspaceVectors();
  private readonly index = new SearchIndex({ indexType: false });
  private sessionIndex?: SearchIndex;
  private readonly passages = new Map<string, Passage>();
  private readonly sessions = new Map<string, Passage[]>();
  private readonly positions = new Map<string, number>();

  private last?: WorkspaceRecord;

  constructor(records: WorkspaceRecord[]) {
    for (const record of [...records].sort(compareRecords)) {
      if (!record.forgottenAt) this.add(record);
    }
  }

  // Only independent, ordered sessions preserve the same posting order and
  // passage windows as a cold rebuild. Fall back to a rebuild for other writes.
  append(record: WorkspaceRecord) {
    const key = conversationKey(record);
    if (record.forgottenAt || record.supersedes || this.sessions.has(key) ||
        (this.last && compareRecords(this.last, record) >= 0)) return false;
    this.add(record);
    const timeline = this.sessions.get(key);
    if (this.sessionIndex && timeline) addSession(this.sessionIndex, key, timeline);
    return true;
  }

  private add(record: WorkspaceRecord) {
    this.last = record;
    const speakers = dialogueSpeakers(record.messages);
    if (speakers) this.speakers.set(record.id, speakers);
    const key = conversationKey(record);
    for (const [message, row] of record.messages.entries()) {
      const date = row.timestamp === undefined ? undefined : new Date(row.timestamp).toISOString();
      for (const slice of slices(row.content)) {
        const id = [record.id, message, slice.start].join(".");
        const session = record.session;
        const summary = message === 0 && slice.start === 0 ? record.summary : undefined;
        const passage = { id, sourceId: record.id, session, author: record.author,
          role: row.role, message, ...slice, ...(date && { date }), ...(summary && { summary }) };
        this.passages.set(id, passage);
        this.index.add({ id, sessionId: session, title: summary ?? "", narrative: slice.content, type: "conversation",
          timestamp: date ?? record.createdAt, facts: [], files: [], concepts: [], importance: 5 });
        const timeline = this.sessions.get(key) ?? [];
        this.positions.set(id, timeline.length);
        timeline.push(passage);
        this.sessions.set(key, timeline);
      }
    }
  }

  get indexedSessions() {
    return this.sessions.size;
  }

  window(sourceId: string, anchor: { message: number; start: number; before: number; after: number }) {
    const id = [sourceId, anchor.message, anchor.start].join(".");
    const passage = this.passages.get(id);
    if (!passage) return;
    const timeline = this.sessions.get(conversationKey(passage))!;
    const at = this.positions.get(id)!;
    const start = Math.max(0, at - anchor.before);
    const end = at + anchor.after + 1;
    return { anchor: id, passages: timeline.slice(start, end), hasBefore: start > 0, hasAfter: end < timeline.length };
  }

  private neighbors(p: Passage) {
    const timeline = this.sessions.get(conversationKey(p))!;
    const at = this.positions.get(p.id)!;
    return [timeline[at - 1], timeline[at + 1]].filter(Boolean);
  }

  private sessionScores(query: string, filters: Filters) {
    const reusable = filters.session === undefined && filters.from === undefined &&
      filters.until === undefined && !filters.exclude?.length;
    let index = reusable ? this.sessionIndex : undefined;
    if (!index) {
      index = new SearchIndex({ indexType: false });
      const accepts = scopeFilter(filters);
      for (const [sessionId, timeline] of this.sessions) {
        const eligible = timeline.filter(accepts);
        if (!eligible.length) continue;
        addSession(index, sessionId, eligible);
      }
      if (reusable) this.sessionIndex = index;
    }
    return new Map(index.search(query, index.size).map((hit, rank) => [hit.sessionId, reciprocalRank(rank)]));
  }

  private candidatePool(filters: Filters, lexical: Passage[]) {
    const accepts = scopeFilter(filters);
    const eligible: Passage[] = [];
    // Long transcripts can exhaust the cold embedding deadline at low passage counts.
    let remaining = 128 * 1024;
    for (const passage of this.passages.values()) {
      if (!accepts(passage)) continue;
      remaining -= passage.content.length;
      if (remaining < 0 || eligible.length === MAX_VECTOR_PASSAGES) return lexical;
      eligible.push(passage);
    }
    return eligible;
  }

  async hybrid(sdk: IIIClient, query: string, limit: number, expand = true, filters: Filters = {}) {
    const lexical = this.search(query, 100, expand, filters);
    const candidates = this.candidatePool(filters, lexical);
    const ranked = await this.vectors.rank(sdk, query, candidates, lexical);
    if (expand && ranked.length > 2) {
      // A short reply may omit its subject. Use only strong adjacent turns from
      // another role, and freeze their scores so a boost cannot propagate.
      const scores = new Map(ranked.map(p => [p.id, p.score]));
      const mean = ranked.reduce((sum, p) => sum + p.score, 0) / ranked.length;
      const variance = ranked.reduce((sum, p) => sum + (p.score - mean) ** 2, 0) / ranked.length;
      const threshold = mean + Math.sqrt(variance);
      for (const hit of ranked) {
        let best = threshold;
        for (const other of this.neighbors(hit)) {
          const score = scores.get(other.id);
          if (other.role !== hit.role && score !== undefined && score > best) best = score;
        }
        hit.score += (best - threshold) * 0.35;
      }
    }
    ranked.sort((a, b) => b.score - a.score);
    return (filters.groupBy ? distinctSessions(ranked) : ranked).slice(0, limit);
  }

  search(query: string, limit: number, expand = true, filters: Filters = {}) {
    if (filters.groupBy && !this.sessions.size) this.sessionIndex ??= new SearchIndex({ indexType: false });
    const matches = scopeFilter(filters);
    const accepts = (id: string) => matches(this.passages.get(id)!);
    const count = filters.groupBy ? this.index.size : Math.max(20, limit * 2);
    const direct = this.index.search(query, count, "all", accepts);
    if (!direct.length) return [];
    const scores = new Map(direct.map(hit => [hit.obsId, hit.score]));
    const reasons = new Map<string, { via: string; relation: "reference" | "neighbor" }>();
    const promote = (id: string, score: number, via: string, relation: "reference" | "neighbor") => {
      if (score <= (scores.get(id) ?? 0)) return;
      scores.set(id, score);
      reasons.set(id, { via, relation });
    };
    if (expand) {
      for (const [rank, hit] of direct.slice(0, 5).entries()) {
        const seed = this.passages.get(hit.obsId)!;
        const weight = hit.score / (1 + rank * 0.15);
        for (const neighbor of this.neighbors(seed)) {
          if (matches(neighbor)) promote(neighbor.id, weight * 0.57, seed.id, "neighbor");
        }
        if (rank > 1) continue;
        const names = references(seed.content, query);
        if (!names.size) continue;
        const terms = Array.from(names.values(), name => name.word).join(" ");
        const links = this.index.search(terms, 6, "all", id =>
          id !== seed.id && accepts(id) && sharesReference(this.passages.get(id)!.content, names));
        for (const [i, link] of links.entries()) {
          promote(link.obsId, weight * 0.7 * (link.score / links[0].score) / (1 + i * 0.3), seed.id, "reference");
        }
      }
    }
    if (expand && this.speakers.size && !filters.exclude?.length &&
        filters.from === undefined && filters.until === undefined && /[?？]\s*$/u.test(query)) {
      const words = new Set(query.toLowerCase().match(/[\p{L}\p{M}]+/gu));
      for (const [id, score] of scores) {
        const hit = this.passages.get(id)!;
        const speakers = this.speakers.get(hit.sourceId);
        if (speakers) scores.set(id, score * dialogueWeight(hit, speakers, words));
      }
    }
    const ordered = [...scores].sort((a, b) => b[1] - a[1]);
    const hits = (filters.groupBy ? ordered : ordered.slice(0, limit)).map(([id, score]) => ({
      ...this.passages.get(id)!, score, ...reasons.get(id),
    }));
    if (!filters.groupBy) return hits;
    // A query can span several messages even when only one of them is shown.
    const best = distinctSessions(hits);
    if (best.length > 1) {
      const sessions = this.sessionScores(query, filters);
      for (const [rank, hit] of best.entries()) hit.score = reciprocalRank(rank) + (sessions.get(conversationKey(hit)) ?? 0);
      best.sort((a, b) => b.score - a.score);
    }
    return best.slice(0, limit);
  }
}
