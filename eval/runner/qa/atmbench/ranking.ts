import { EvidenceIndex } from "../../../../src/state/evidence-index.js";
import type { Adapter, Session } from "../../types.js";

const months = "january february march april may june july august september october november december".split(" ");

function utcDay(iso?: string) {
  if (!iso) return NaN;
  const ms = Date.parse(iso + "T00:00:00Z");
  // Date.parse can normalize impossible dates into the following month.
  return Number.isFinite(ms) && new Date(ms).toISOString().startsWith(iso) ? ms / 86_400_000 : NaN;
}

function record(session: Session) {
  const text = session.content.replace(/^ID: [^\n]*(?:\n|$)/, "");
  const header = /^(?:Type: (image|video)\n)?Timestamp: (\d{4}-\d{2}-\d{2}(?=\s|T|$))?/.exec(text);
  return { session, text, kind: header?.[1] ?? "email", day: utcDay(header?.[2]) };
}

function queryDate(question: string) {
  const dates = /\b(?:(\d{4}-\d\d-\d\d)|([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4}))\b/gi;
  for (const [, iso, name, day, year] of question.matchAll(dates)) {
    if (iso) return utcDay(iso);
    const word = name.toLowerCase().replace(/^sept$/, "sep");
    const month = months.findIndex(m => m === word || m.slice(0, 3) === word) + 1;
    if (month) return utcDay([year, String(month).padStart(2, "0"), day.padStart(2, "0")].join("-"));
  }
  return NaN;
}

function sourcePreference(question: string) {
  if (/\b(?:videos?|footage|clips?)\b/i.test(question)) return "video";
  if (/\b(?:photos?|photographs?|images?|pictures?|snapshots?)\b/i.test(question)) return "image";
  if (/\be-?mails?\b/i.test(question)) return "email";
  if (/\b(?:saw|see|seeing|seen|visited|visiting|looked|remember)\b/i.test(question)) return "media";
}

function proximity(a: number, b: number, days: number) {
  return Number.isFinite(a) && Number.isFinite(b) ? Math.exp(-Math.abs(a - b) / days) : 0;
}

function build(sessions: Session[]) {
  const records = sessions.map(record);
  // Source IDs can encode dates. Only the released text and timestamp should affect ranks or ties.
  const index = new EvidenceIndex(records.map(({ text }, i) => ({ id: String(i), content: text })));
  return { index, records };
}

export const atmCalendarAdapter: Adapter<ReturnType<typeof build>> = {
  name: "agentmemory-atm-calendar",
  async init(sessions) {
    return build(sessions);
  },
  async query(question, { index, records }, k) {
    if (!Number.isSafeInteger(k) || k < 1) throw new Error("Invalid ATM-Bench retrieval limit");
    const preferred = sourcePreference(question);
    const day = queryDate(question);
    const ranked = index.search(question, Math.max(300, k)).map(hit => {
      const { session, kind, day: recorded } = records[Number(hit.id)];
      const boost = preferred === kind ? 3 : preferred === "media" && kind !== "email" ? 2 : 1;
      return { session, recorded, score: hit.score * boost * (1 + proximity(day, recorded, 5)) };
    }).sort((a, b) => b.score - a.score);

    // Multiple independent matches close in time can identify a shared event.
    // Freeze the seed scores so boosting one result never changes the next.
    const anchors = ranked.slice(0, 3);
    const best = anchors[0]?.score ?? 0;
    if (!(best > 0)) return [];
    return ranked.map(hit => {
      let support = 0;
      for (const anchor of anchors) {
        if (anchor !== hit) support += proximity(anchor.recorded, hit.recorded, 3) * anchor.score / best;
      }
      return { sessionId: hit.session.id, content: hit.session.content, score: hit.score * (1 + 0.3 * support) };
    }).sort((a, b) => b.score - a.score).slice(0, k);
  },
};
