import { z } from "zod";
import { packForReader, rankBridges, scoreSentences } from "./multi-hop.js";
import { articleScores } from "./passages.js";
import { loadTokenCounter } from "./token-budget.js";

const request = z.object({
  query: z.string().trim().min(1),
  budget: z.number().int().positive(),
  recall: z.object({
    format: z.literal("narrative"),
    truncated: z.literal(false),
    results: z.array(z.object({
      obsId: z.string().refine(id => !!id.trim()),
      title: z.string(),
      narrative: z.string(),
      content_truncated: z.literal(false).optional(),
    })).max(100).refine(rows => new Set(rows.map(row => row.obsId)).size === rows.length),
  }),
}).strict();

let counter: ReturnType<typeof loadTokenCounter> | undefined;

export async function packRecall(input: unknown, mode: "neural" | "lexical" = "neural") {
  const { query, budget, recall } = request.parse(input);
  const offsets = new Map<string, number>();
  const articles = recall.results.filter(row => row.narrative.trim()).map(({ obsId, title, narrative }) => {
    // Rank with the title, but keep provenance relative to the original narrative.
    const prefix = title && !narrative.startsWith(title + "\n") ? title + "\n" : "";
    offsets.set(obsId, prefix.length);
    return { id: obsId, title, content: prefix + narrative };
  });
  if (!articles.length) return { budget, tokens: 0, spans: [], text: "" };

  const count = await (counter ??= loadTokenCounter());
  // Constant model signals leave only lexical coverage, links and source order.
  const lexical = mode === "lexical";
  const { cosine, logits } = lexical
    ? { cosine: articles.map(() => 0), logits: articles.map(() => 0) }
    : await articleScores(query, articles);
  const rows = rankBridges(query, articles, cosine, logits);
  const candidates = await scoreSentences(query, rows,
    lexical ? async (_query, texts) => texts.map(() => 0) : undefined);
  const packed = packForReader(candidates, budget, count);
  const spans = packed.spans.map(({ id, start, end }) => {
    const offset = offsets.get(id)!;
    return { obsId: id, start: start - offset, end: end - offset };
  });
  return { ...packed, spans };
}
