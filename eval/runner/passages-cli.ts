import { createInterface } from "node:readline";
import { z } from "zod";
import { evidenceModel, pairModel } from "./adapters/evidence-model.js";
import { indexTurns, rankArticles } from "./passages.js";

const passage = z.object({ id: z.string().min(1), content: z.string().min(1) }).strict();
const questions = z.array(z.string().trim().min(1)).min(1);
const input = z.union([
  z.object({ sessions: z.array(z.array(passage)).min(1), questions }).strict(),
  z.object({ articles: z.array(passage.extend({ title: z.string().optional() })).min(1).max(100), questions }).strict(),
]);

let line = 0;
try {
  for await (const raw of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    line++;
    const data = input.parse(JSON.parse(raw));
    const turns = "sessions" in data;
    const search = turns ? await indexTurns(data.sessions) : (q: string) => rankArticles(q, data.articles);
    for (const [index, question] of data.questions.entries()) {
      const ranked = await search(question);
      console.log(JSON.stringify({ line, index, mode: turns ? "turns" : "articles",
        embedding: evidenceModel, reranker: { ...pairModel, maxTokens: turns ? 192 : 384 },
        ranked: ranked.map(({ sessionId, score }) => ({ id: sessionId, score })) }));
    }
  }
} catch {
  // Inputs may contain private transcripts, including malformed JSON.
  console.error("Passage ranking failed on input line " + line + ". Check the input and run npm run eval:models -- --pairs.");
  process.exitCode = 1;
}
