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
  if (text[match.index - 1] === "`" && text[match.index + word.length] === "`") return "identifier";
  if (/[\p{N}_-]|\p{L}\p{Lu}/u.test(word)) return "identifier";
  if (OPENERS.has(word.toLowerCase())) return "plain";
  if (!startsSentence(text, match.index)) return /\p{Lu}/u.test(word) ? "identifier" : "plain";
  const suffix = text.slice(match.index + word.length);
  return /^(?:['’]s\b|\s+(?:is|are|was|were|has|have|had|do|does|did|will|would|can|could|may|might|must|shall|should|went|[a-z]{2,}(?:s|ed))\b)/u.test(suffix)
    ? "subject" : "plain";
}

// A name or code identifier in the strongest match can connect a question
// to a second source that shares no terms with the original query.
function references(text: string, query: string) {
  const known = new Set(query.toLowerCase().match(/[\p{L}\p{N}_-]+/gu));
  const names = new Map<string, { word: string; context: ReturnType<typeof nameContext> }>();
  for (const match of text.matchAll(/[\p{L}\p{N}_-]{3,}/gu)) {
    const word = match[0];
    const key = word.toLowerCase();
    if (known.has(key) || text[match.index + word.length] === ":") continue;
    const previous = names.get(key)?.context;
    if (!previous && names.size === 6) continue;
    const context = nameContext(text, match);
    if (context !== "identifier" && (OPENERS.has(key) || !/\p{Lu}/u.test(word))) continue;
    if (!previous || context === "identifier" || (previous === "plain" && context === "subject")) {
      names.set(key, { word, context });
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
    // Initial capitalization alone cannot distinguish a name from a command.
    const context = nameContext(text, match);
    if (context === "identifier" || (context === "subject" && seed.context === "subject")) return true;
  }
  return false;
}

export class EvidenceIndex {
  private readonly index = new SearchIndex({ indexType: false });
  private readonly passages = new Map<string, Passage>();
  private readonly adjacent = new Map<string, string[]>();

  constructor(records: WorkspaceRecord[]) {
    const previous = new Map<string, string>();
    const ordered = [...records].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    for (const record of ordered) {
      if (record.forgottenAt) continue;
      const key = conversationKey(record);
      for (const [message, row] of record.messages.entries()) {
        const date = row.timestamp === undefined ? undefined : new Date(row.timestamp).toISOString();
        for (const slice of slices(row.content)) {
          const id = [record.id, message, slice.start].join(".");
          const session = record.session;
          this.passages.set(id, { id, sourceId: record.id, session, author: record.author,
            role: row.role, message, ...slice, ...(date && { date }) });
          this.index.add({ id, sessionId: session, title: "", narrative: slice.content, type: "conversation",
            timestamp: date ?? record.createdAt, facts: [], files: [], concepts: [], importance: 5 });
          const last = previous.get(key);
          this.adjacent.set(id, last ? [last] : []);
          if (last) this.adjacent.get(last)!.push(id);
          previous.set(key, id);
        }
      }
    }
  }

  search(query: string, limit: number, expand = true) {
    const direct = this.index.search(query, Math.max(20, limit * 2));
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
        for (const id of this.adjacent.get(seed.id) ?? []) promote(id, weight * 0.57, seed.id, "neighbor");
        if (rank > 1) continue;
        const names = references(seed.content, query);
        if (!names.size) continue;
        const terms = Array.from(names.values(), name => name.word).join(" ");
        const links = this.index.search(terms, 6, "all", id =>
          id !== seed.id && sharesReference(this.passages.get(id)!.content, names));
        for (const [i, link] of links.entries()) {
          promote(link.obsId, weight * 0.7 * (link.score / links[0].score) / (1 + i * 0.3), seed.id, "reference");
        }
      }
    }
    return [...scores].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([id, score]) => ({
      ...this.passages.get(id)!, score, ...reasons.get(id),
    }));
  }
}
