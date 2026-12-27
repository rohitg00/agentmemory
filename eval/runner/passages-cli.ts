import { createInterface } from "node:readline";
import { z } from "zod";
import { evidenceModel, pairModel } from "./adapters/evidence-model.js";
import { indexConversation } from "./conversation.js";
import { packEvidence, packForReader, rankBridges, readerPrompts, readerSettings, scoreSentences } from "./multi-hop.js";
import { articleScores, indexTurns, rankArticles } from "./passages.js";
import { budgetTokenizer, loadTokenCounter } from "./token-budget.js";

const passage = z.object({ id: z.string().min(1), content: z.string().min(1) }).strict();
const articles = z.array(passage.extend({ title: z.string().optional() })).min(1).max(100);
const questions = z.array(z.string().trim().min(1)).min(1);
const input = z.union([
  z.object({ sessions: z.array(z.array(passage)).min(1), questions }).strict(),
  z.object({ dialogue: z.array(z.array(passage.extend({ speaker: z.string() }))).min(1), questions }).strict(),
  z.object({ articles, questions }).strict(),
  z.object({
    multiHop: articles, questions, budgets: z.array(z.number().int().positive()).min(1).max(8),
    reader: z.boolean().optional(),
    readerPrompt: z.enum(readerPrompts).optional(),
  }).strict().refine(data => data.readerPrompt === undefined || data.reader === true),
]);

let line = 0;
let count: Awaited<ReturnType<typeof loadTokenCounter>> | undefined;
try {
  for await (const raw of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    line++;
    const data = input.parse(JSON.parse(raw));
    const turns = "sessions" in data ? await indexTurns(data.sessions)
      : "dialogue" in data ? await indexConversation(data.dialogue) : undefined;
    for (const [index, question] of data.questions.entries()) {
      const receipt = { line, index, embedding: evidenceModel, reranker: { ...pairModel, maxTokens: turns ? 192 : 384 } };
      if ("multiHop" in data) {
        count ??= await loadTokenCounter();
        const { cosine, logits } = await articleScores(question, data.multiHop);
        const rows = rankBridges(question, data.multiHop, cosine, logits);
        const candidates = await scoreSentences(question, rows);
        const pack = data.reader ? packForReader : packEvidence;
        const packs = data.budgets.map(budget => pack(candidates, budget, count!));
        console.log(JSON.stringify({ ...receipt, mode: "multi-hop", tokenizer: budgetTokenizer, sentenceMaxTokens: 192,
          ...(data.reader ? readerSettings(question, data.readerPrompt) : {}),
          ranked: rows.map(({ id, score }) => ({ id, score })), packs }));
      } else {
        const ranked = "articles" in data ? await rankArticles(question, data.articles) : await turns!(question);
        const mode = "articles" in data ? "articles" : "dialogue" in data ? "dialogue" : "turns";
        console.log(JSON.stringify({ ...receipt, mode,
          ranked: ranked.map(({ sessionId, score }) => ({ id: sessionId, score })) }));
      }
    }
  }
} catch (error) {
  // Never log a malformed input line. It may contain private transcripts.
  if (error instanceof z.ZodError) {
    console.error("Invalid passage request on input line " + line + ".");
  } else {
    console.error("Passage ranking failed on input line " + line +
      ". Check the input and run npm run eval:models -- --pairs --budget.");
  }
  process.exitCode = 1;
}
