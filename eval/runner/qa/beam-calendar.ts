import type { Session } from "../types.js";
import { sliceUtf16Safe } from "../../../src/utils/utf16.js";
import { countInput } from "./compact-text.js";
import { beamProfile, beamUserText } from "./beam-hybrid.js";

export type BeamChunk = Session & { opening?: string };
type Opening = { date: string; text: string };

const months = "January February March April May June July August September October November December".split(" ");
const dayMs = 86_400_000;

export function beamDate(value: unknown) {
  if (typeof value !== "string") return;
  const parts = /^([A-Za-z]+)-(\d{1,2})-(\d{4})$/.exec(value);
  if (!parts) return;
  const month = months.indexOf(parts[1]);
  const day = Number(parts[2]);
  const year = Number(parts[3]);
  if (month < 0 || year < 100 || day < 1) return;
  const date = new Date(Date.UTC(year, month, day));
  if (date.getUTCDate() === day) return date.toISOString().slice(0, 10);
}

function label(date: string) {
  const [year, month, day] = date.split("-").map(Number);
  return months[month - 1] + " " + day + ", " + year;
}

export function beamBrief(sessions: readonly BeamChunk[], limit: number, dated: boolean) {
  const instructions = beamProfile(sessions, limit);
  if (!dated) return instructions;
  const openings: Opening[] = [];
  for (const { opening, timestamp } of sessions) {
    if (!opening || !timestamp) continue;
    const text = beamUserText(opening).replace(/\s+/g, " ");
    if (text) openings.push({ date: timestamp, text: sliceUtf16Safe(text, 449) });
  }
  return { instructions, openings };
}

export type BeamBrief = ReturnType<typeof beamBrief>;

const sequence = /\b(?:order|sequence|chronolog\w*|time[ -]?line|progression|evolv\w*|over time)\b/i;
const interval = /\b(?:how (?:long|much time)|(?:day|week|month|year|hour|minute)s?|dates?|when|duration|elapsed|between|since|earl(?:y|iest)|latest)\b/i;
const range = /\b(?:between|from)\s+(\d{4}-\d\d-\d\d)\s+(?:and|to|through|until)\s+(\d{4}-\d\d-\d\d)\b/i;
const duration = /\b(?:between|duration|elapsed|passed|since|how (?:long|much time|many (?:days?|weeks?|months?|years?|hours?|minutes?)))\b/i;
const heading = "Session openings, in conversation order. Dates identify when the user spoke. Day numbers are relative to the first dated chat. ";

export function beamTimeline(question: string, openings: readonly Opening[], cap: number) {
  const ordered = sequence.test(question);
  if (!openings.length || (!ordered && !interval.test(question))) return;
  const bounds = range.exec(question);
  const dates = bounds ? openings.filter(({ date }) => date >= bounds[1] && date <= bounds[2]) : openings;
  const rows = dates.length ? dates : openings;
  const first = Date.parse(openings[0].date);
  let guidance = "Use explicit dates for past and future events. The date of a message can differ from the event date.";
  if (ordered) {
    guidance = "Use the full time span. Give the requested number of distinct stages in order, one event per line. Do not combine separate steps or invent steps.";
  } else if (duration.test(question)) {
    guidance = "Report both endpoints and the elapsed time in the requested units. Subtract day offsets only for events happening at the time of the messages. Prefer explicit dates for past and future events.";
  }
  const header = heading + guidance + "\n";
  const overhead = countInput(header + "\n");
  const available = cap - overhead;
  if (available < 30) return;
  const width = Math.min(448, Math.max(64, Math.floor((available / rows.length - 17) * 3.6)));
  const lines = rows.map(({ date, text }) => {
    const excerpt = text.length <= width ? text : sliceUtf16Safe(text, width).replace(/\s+\S*$/u, "") + "…";
    return label(date) + " [day " + (Date.parse(date) - first) / dayMs + "] " + excerpt + "\n";
  });
  // Sample across the entire history if all openings will not fit.
  for (let n = lines.length; n; ) {
    const items = n === lines.length ? lines : Array.from({ length: n }, (_, i) =>
      lines[Math.round(i * (lines.length - 1) / Math.max(1, n - 1))]);
    const text = header + items.join("") + "\n";
    const tokens = countInput(text);
    if (tokens <= cap) return { text, labelTurns: !ordered };
    n = Math.min(n - 1, Math.floor(n * available / (tokens - overhead)));
  }
}

export function beamTurnDate(timestamp: string | undefined) {
  return timestamp && /^\d{4}-\d\d-\d\d$/.test(timestamp) ? "[" + label(timestamp) + "] " : "";
}
