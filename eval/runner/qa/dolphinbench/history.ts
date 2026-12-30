import { createHash } from "node:crypto";
import type { Session } from "../../types.js";
import { countInput } from "../compact-text.js";

type Hit = Session & { rank: number; score: number };

export function packHistory(ranked: Hit[], limit: number) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Invalid history token budget");
  const selected: { hit: Hit; line: string }[] = [];
  let used = 0;
  // Each JSON line is self-contained. Skip oversized entries without
  // truncating a message or blocking a shorter, lower-ranked match.
  for (const hit of ranked) {
    const line = JSON.stringify({ date: hit.timestamp ?? null, message: hit.content }) + "\n";
    const cost = countInput(line);
    if (used + cost > limit) continue;
    used += cost;
    selected.push({ hit, line });
    if (used === limit) break;
  }
  // Recount the serialized input and trim by rank, not by date.
  for (;;) {
    const ordered = selected.slice().sort((a, b) =>
      (a.hit.timestamp ?? "").localeCompare(b.hit.timestamp ?? "") || a.hit.rank - b.hit.rank);
    const text = ordered.map(item => item.line).join("");
    const tokens = countInput(text);
    if (tokens <= limit) {
      const sha256 = createHash("sha256").update(text).digest("hex");
      return { items: ordered.map(item => item.hit), history: { limit, tokens, sha256 } };
    }
    selected.pop();
  }
}
