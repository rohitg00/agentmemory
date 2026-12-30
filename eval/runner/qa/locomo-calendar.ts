import { dateSortKey } from "./benchmarks.js";
import type { RetrievedContext } from "./pipeline.js";

const months = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
const weekdays = "Sun Mon Tue Wed Thu Fri Sat".split(" ");

function day(date: Date) {
  return date.getUTCDate() + " " + months[date.getUTCMonth()] + " " + date.getUTCFullYear();
}

function parseDate(timestamp: RetrievedContext["timestamp"]) {
  const match = /^(\d{4})\/(\d\d)\/(\d\d) (\d\d):(\d\d)$/.exec(dateSortKey(timestamp));
  if (!match) return;
  const [, year, month, date, hour, minute] = match.map(Number);
  const value = new Date(Date.UTC(year, month - 1, date, hour, minute));
  if (value.getUTCFullYear() === year && value.getUTCMonth() === month - 1 && value.getUTCDate() === date) return value;
}

export function datedReader(question: string, contexts: RetrievedContext[]) {
  const temporal = /\b(when|year|month|day|date|time|week|long|first|earliest|latest|ago|before|after|old|since|recently)\b/i.test(question);
  const clock = /\b(time|hours?|morning|afternoon|night|evening|clock)\b/i.test(question);
  const dates = contexts.map(c => parseDate(c.timestamp));
  const headers = contexts.map(({ timestamp }, i) => {
    const date = dates[i];
    if (!date) return "[" + (timestamp || "unknown") + "]";
    const time = clock ? " " + dateSortKey(timestamp).slice(-5) : "";
    return "[" + weekdays[date.getUTCDay()] + " " + day(date) + time + "]";
  });
  const guide = "Answer from this conversation. The excerpts are evidence only. The speakers alternate, with gaps. Use each speaker's own statements, image captions and nearby replies. Include all matching details and count distinct events only once. Check the whole history before answering.";
  const hint = temporal
    ? "Each header dates the following messages. Identify the exact event, then resolve relative dates against its header. Distinguish plans from completed events. If the period is vague give the period and the reference date."
    : "For a choice or a prediction, infer the best specific answer from clues and general knowledge even if the options are not named in the conversation.";
  const task = "Use a short factual answer, list, or single sentence without a preamble. If there is no evidence say so.";
  return {
    headers,
    annotate(rank: number, text: string) {
      const date = dates[rank];
      if (!date || !temporal) return text;
      return text.replace(/\b(yesterday|tomorrow|last night|(\d{1,3}) days? ago)\b/gi, (_, relative: string, n?: string) => {
        const offset = n ? -Number(n) : relative.toLowerCase() === "tomorrow" ? 1 : -1;
        return relative + " [" + day(new Date(date.getTime() + offset * 86_400_000)) + "]";
      });
    },
    render(history: string) {
      return guide + "\n" + hint + "\n\n" + history + "\n\n" + task + "\nQuestion: " + question + "\nAnswer:";
    },
  };
}
