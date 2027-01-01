import { evidenceAdapter } from "../../adapters/evidence.js";

const months = "january february march april may june july august september october november december".split(" ");
const monthPatterns = months.map((name, i) =>
  new RegExp("\\b(?:" + name.slice(0, 3) + "|[12]\\d{3}-" + String(i + 1).padStart(2, "0") + "-)", "i"));
const monthNumbers = new Map<string, number>();
months.forEach((name, index) => {
  monthNumbers.set(name, index + 1);
  monthNumbers.set(name.slice(0, 3), index + 1);
});
monthNumbers.set("sept", 9);
const namedDate = new RegExp(
  "\\b(?:(\\d{1,2})(?:st|nd|rd|th)?\\s+)?(" + [...monthNumbers.keys()].join("|") + ")\\b\\.?" +
  "(?:\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b)?(?:[\\s,]+([12]\\d{3})\\b)?", "gi");

type Hint = { month: number; day?: number; year?: number };

const sourceDay = /^\[Source session date: (\d{4}-\d\d-\d\d)(?=T|\])/;

function localDay(iso?: string) {
  // Interpret the date as written, without shifting midnight by the message's UTC offset.
  if (!iso) return;
  const date = new Date(iso);
  if (date.getUTCDate() !== Number(iso.slice(-2))) return;
  return date;
}

function datesIn(query: string) {
  const hints: Hint[] = [];
  for (const [, before, name, after, year] of query.matchAll(namedDate)) {
    const month = monthNumbers.get(name.toLowerCase())!;
    const day = before || after;
    if (month === 5 && !day && !year && query.trim().toLowerCase() !== "may") continue;
    if (day && new Date(Date.UTC(Number(year || 2000), month - 1, Number(day))).getUTCMonth() !== month - 1) continue;
    hints.push({ month, day: day ? Number(day) : undefined, year: year ? Number(year) : undefined });
  }
  for (const [iso] of query.matchAll(/\b[12]\d{3}-\d\d-\d\d\b/g)) {
    const date = localDay(iso);
    if (date) hints.push({ year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() });
  }
  return hints;
}

// Tokenization loses the case of names and punctuation within compound identifiers.
function literalTerms(query: string) {
  const terms = new Set<string>();
  for (const match of query.matchAll(/\b(?:[a-zA-Z0-9]+(?:[-_][a-zA-Z0-9]+)+|[A-Z][a-zA-Z0-9]{2,})\b/g)) {
    const token = match[0];
    if (!/[a-zA-Z]/.test(token) || monthNumbers.has(token.toLowerCase())) continue;
    if (!/[-_]/.test(token) && (!match.index || /[.?!]\s+$/.test(query.slice(0, match.index)))) continue;
    terms.add(token);
  }
  return terms;
}

function literalBoost(body: string, terms: Set<string>, hints: Hint[]) {
  let matches = 0;
  for (const term of terms) {
    for (let i = body.indexOf(term); i >= 0; i = body.indexOf(term, i + term.length)) {
      if ((i && /\w/.test(body[i - 1])) || /\w/.test(body[i + term.length] ?? "")) continue;
      matches++;
      break;
    }
    if (matches === 3) break;
  }
  const mentioned = hints.some(h => monthPatterns[h.month - 1].test(body)) &&
    datesIn(body).some(d => hints.some(h => d.month === h.month && (!h.day || d.day === h.day) &&
      (!h.year || !d.year || d.year === h.year)));
  return 0.15 * matches + (mentioned ? 0.25 : 0);
}

function dateBoost(date: Date, hints: Hint[]) {
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  let boost = 0;
  for (const hint of hints) {
    if (month !== hint.month || (hint.year && date.getUTCFullYear() !== hint.year)) continue;
    if (hint.day === day) {
      // A later hint can still pin an otherwise recurring day to a specific year.
      if (hint.year) return 1;
      boost = Math.max(boost, 1 / 3);
    }
    if (hint.day && Math.abs(day - hint.day) === 1) boost = Math.max(boost, 0.25);
    boost = Math.max(boost, hint.day ? 0.05 : hint.year ? 0.2 : 0.1);
  }
  return boost;
}

export const calendarEvidence: typeof evidenceAdapter = {
  name: "agentmemory-evidence-calendar",
  async init(sessions) {
    // Keep an undated message from posing as the date prefix added by sessionText.
    return evidenceAdapter.init(sessions.map(s => !s.timestamp && s.content.startsWith("[Source session date: ")
      ? { ...s, content: " " + s.content } : s));
  },
  async query(query, index, k) {
    const hints = datesIn(query);
    const monthOnly = hints.length ? monthNumbers.get(query.trim().toLowerCase()) : undefined;
    // Numeric month postings also match unrelated clock times. Only expand a bare month.
    const terms = monthOnly ? query + " " + String(monthOnly).padStart(2, "0") : query;
    const candidates = index.search(terms, 6 * k);
    const dates = candidates.map(hit => localDay(sourceDay.exec(hit.content)?.[1]));
    const anchors = candidates.slice(0, k).map(hit => hit.score / candidates[0].score);
    const times = anchors.map((_, i) => dates[i]?.getTime() ?? NaN);
    for (let i = 0; i < candidates.length; i++) {
      const hit = candidates[i];
      const date = dates[i];
      if (monthOnly && (!date || date.getUTCMonth() + 1 !== monthOnly) &&
          !Array.from(hit.content.matchAll(namedDate)).some(m => monthNumbers.get(m[2].toLowerCase()) === monthOnly)) {
        hit.score = 0;
        continue;
      }
      if (!date) continue;
      // Nearby independently relevant messages can describe different parts of the same event.
      let support = 0;
      const time = date.getTime();
      for (let j = 0; j < anchors.length; j++) {
        if (i !== j && Math.abs(times[j] - time) <= 86_400_000) {
          support += anchors[j];
          if (support >= 5) break;
        }
      }
      const boost = hints.length ? dateBoost(date, hints) : 0;
      hit.score = (hit.score + (boost ? 0.5 : 0)) * (1 + boost + 0.15 * Math.min(5, support));
    }
    const shortlist = candidates.sort((a, b) => b.score - a.score).slice(0, 2 * k);
    const literal = literalTerms(query);
    if (literal.size || hints.length) {
      for (const hit of shortlist) {
        // A message may discuss an event that happened on a different date.
        const body = hit.content.startsWith("[Source session date: ") ? hit.content.slice(hit.content.indexOf("\n") + 1) : hit.content;
        hit.score *= 1 + literalBoost(body, literal, hints);
      }
      shortlist.sort((a, b) => b.score - a.score);
    }
    return shortlist.slice(0, k)
      .filter(hit => hit.score > 0).map(({ id, content, score }) => ({ sessionId: id, content, score }));
  },
};
