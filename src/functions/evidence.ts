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

function* slices(text: string) {
  for (let start = 0; start < text.length;) {
    let end = Math.min(text.length, start + MAX_WIDTH);
    if (end < text.length) {
      const boundary = Math.max(text.lastIndexOf("\n", end), text.lastIndexOf(" ", end));
      if (boundary > start + MAX_WIDTH / 2) end = boundary;
      if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    }
    yield { start, end, content: text.slice(start, end) };
    start = end;
  }
}

// A name or code identifier in the strongest match can connect a question
// to a second source that shares no terms with the original query.
function references(text: string, query: string): string[] {
  const known = new Set(query.toLowerCase().match(/[\p{L}\p{N}_-]+/gu));
  const names = new Set<string>();
  for (const match of text.matchAll(/[\p{L}\p{N}_-]{3,}/gu)) {
    const word = match[0];
    if (!known.has(word.toLowerCase()) && /[\p{Lu}\p{N}_-]/u.test(word) &&
        text[match.index + word.length] !== ":" && (match.index > 0 || /[\p{N}_-]/u.test(word))) {
      names.add(word);
    }
    if (names.size === 6) break;
  }
  return [...names];
}

export class EvidenceIndex {
  private readonly index = new SearchIndex();
  private readonly passages = new Map<string, Passage>();
  private readonly adjacent = new Map<string, string[]>();

  constructor(records: WorkspaceRecord[]) {
    const previous = new Map<string, string>();
    const ordered = [...records].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    for (const record of ordered) {
      if (record.forgottenAt) continue;
      for (const [message, row] of record.messages.entries()) {
        const date = row.timestamp === undefined ? undefined : new Date(row.timestamp).toISOString();
        for (const slice of slices(row.content)) {
          const id = [record.id, message, slice.start].join(".");
          const session = record.session;
          this.passages.set(id, { id, sourceId: record.id, session, author: record.author,
            role: row.role, message, ...slice, ...(date && { date }) });
          this.index.add({ id, sessionId: session, title: "", narrative: slice.content, type: "conversation",
            timestamp: date ?? record.createdAt, facts: [], files: [], concepts: [], importance: 5 });
          const last = previous.get(session);
          this.adjacent.set(id, last ? [last] : []);
          if (last) this.adjacent.get(last)!.push(id);
          previous.set(session, id);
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
        if (!names.length) continue;
        const links = this.index.search(names.join(" "), 6).filter(row => row.obsId !== seed.id);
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
