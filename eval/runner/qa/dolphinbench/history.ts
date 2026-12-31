import { createHash } from "node:crypto";
import type { Session } from "../../types.js";
import { countInput } from "../compact-text.js";

type Hit = Session & { rank: number; score: number };
type Entry = { hit: Hit; stamp: string | undefined; line: string; tokens: number };
const offsetTime = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)([+-]\d\d):(\d\d)$/;

export function packHistory(ranked: Hit[], limit: number) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Invalid history token budget");
  const selected: Entry[] = [];
  const skipped: Entry[] = [];
  let originalRemaining = limit;
  let tokens = 0;
  for (const hit of ranked) {
    const date = hit.timestamp;
    const stamp = date?.replace(offsetTime, "$1$2$3T$4$5$6$7$8");
    const line = JSON.stringify({ date: stamp ?? null, message: hit.content }) + "\n";
    const cost = countInput(line);
    if (cost > limit - tokens) continue;
    // ISO 8601 basic form keeps seconds and the offset. Both forms begin
    // and end in digits, isolating their token counts from the JSON quotes.
    const saved = date && stamp && stamp !== date ? countInput(date) - countInput(stamp) : 0;
    const entry = { hit, stamp, line, tokens: cost };
    if (cost + saved <= originalRemaining) {
      selected.push(entry);
      originalRemaining -= cost + saved;
      tokens += cost;
      if (tokens === limit) break;
    } else {
      skipped.push(entry);
    }
  }
  // Preserve every previously selected message. Spend savings in rank order.
  for (const entry of skipped) {
    if (tokens + entry.tokens > limit) continue;
    selected.push(entry);
    tokens += entry.tokens;
  }
  selected.sort((a, b) =>
    (a.hit.timestamp ?? "").localeCompare(b.hit.timestamp ?? "") || a.hit.rank - b.hit.rank);
  // Each line ends in a newline and the next starts with '{'. The tokenizer
  // cannot merge across this boundary, so the per-line counts are exact.
  const hash = createHash("sha256");
  const items = selected.map(({ hit, line, stamp }) => {
    hash.update(line);
    return stamp === hit.timestamp ? hit : { ...hit, timestamp: stamp };
  });
  return { items, history: { limit, tokens, sha256: hash.digest("hex") } };
}
