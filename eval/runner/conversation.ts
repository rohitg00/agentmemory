import { indexTurns, type Passage } from "./passages.js";

export type Utterance = Passage & { speaker: string };

function phrase(value: string) {
  return (value.normalize("NFKC").toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? []).join(" ");
}

// Speaker names are supplied by the caller. Text that looks like a role label
// cannot change who authored a turn or which session contains the reply.
export async function indexConversation(
  sessions: Utterance[][],
  adapter?: Parameters<typeof indexTurns>[1],
  score?: Parameters<typeof indexTurns>[2],
) {
  const speakers = new Set<string>();
  const sources = new Map<string, { speaker: string; prompt?: string }>();
  for (const turns of sessions) {
    for (const [i, turn] of turns.entries()) {
      const speaker = phrase(turn.speaker);
      if (!speaker) throw new Error("Expected a speaker name");
      speakers.add(speaker);
      const previous = turns[i - 1];
      const replying = previous && phrase(previous.speaker) !== speaker && /[?？؟]/u.test(previous.content);
      sources.set(turn.id, { speaker, prompt: replying ? previous.id : undefined });
    }
  }
  const names = [...speakers].sort((a, b) => b.length - a.length);
  const search = await indexTurns(sessions, adapter, score);
  return async (question: string) => {
    const query = phrase(question) + " ";
    let named: string | undefined;
    // Match complete names left to right so "Ada Li" does not also name "Ada".
    for (let at = 0; at < query.length;) {
      const match = names.find(name => query.startsWith(name + " ", at));
      if (match && named && match !== named) { named = undefined; break; }
      if (match) named = match;
      at = match ? at + match.length + 1 : query.indexOf(" ", at) + 1;
    }
    const rows = await search(question);
    const scores = new Map(rows.map(row => [row.sessionId, row.score]));
    return rows.map(row => {
      const { speaker, prompt } = sources.get(row.sessionId)!;
      const attribution = named && named !== speaker ? 0.5 : 1;
      // Use the original prompt score once. A chain of replies cannot amplify itself.
      const support = prompt ? (scores.get(prompt) ?? 0) : 0;
      return { ...row, score: row.score * attribution * (1 + 0.15 * support) };
    }).sort((a, b) => b.score - a.score);
  };
}
