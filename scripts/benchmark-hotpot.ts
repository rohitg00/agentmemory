import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { asyncBufferFromFile, parquetReadObjects } from "hyparquet";
import { z } from "zod";
import { coverage, type studyTokenizer } from "./benchmark-passages.js";
import { isolateQuestion } from "../eval/runner/load.js";
import { ensureDataset } from "../eval/runner/qa/datasets.js";
import type { Adapter } from "../eval/runner/types.js";
import type * as searchModule from "../src/functions/search.js";
import { buildEvidenceResponse } from "../src/functions/recall-evidence.js";
import { KV } from "../src/state/schema.js";
import type { Memory, SearchResult } from "../src/types.js";

const revision = "1908d6afbbead072334abe2965f91bd2709910ab";
const file = "distractor/validation-00000-of-00001.parquet";
const row = z.object({
  id: z.string(), type: z.string(), question: z.string(),
  context: z.object({ title: z.array(z.string().min(1)), sentences: z.array(z.array(z.string()).min(1)) }),
  supporting_facts: z.object({ title: z.array(z.string()).min(1) }),
});

export async function hotpotSample() {
  const defaultPath = resolve("eval/reports/hotpot-validation.parquet");
  const { path } = await ensureDataset({
    name: "HotpotQA", file, revision, defaultPath, bytes: 27_452_575,
    url: `https://huggingface.co/datasets/hotpotqa/hotpot_qa/resolve/${revision}/${file}`,
    sha256: "c20b638ca82b21d04fe12e14ff417ad05153d4d215a65de54497fca4e972f7c6",
  }, defaultPath, { download: true, allowUnpinned: false });
  const rows = await parquetReadObjects({
    file: await asyncBufferFromFile(path), rowStart: 6000, rowEnd: 6200,
    columns: ["id", "type", "question", "context", "supporting_facts"],
  });
  const questions = z.array(row).length(200).parse(rows).map(({ id, type, question, context, supporting_facts }) => {
    if (context.title.length !== context.sentences.length) throw new Error("Mismatched HotpotQA title count");
    const haystack = context.title.map((title, i) => ({
      id: title, content: title + "\n" + context.sentences[i].join(" "),
    }));
    const isolated = isolateQuestion({ id, type, question, haystack, goldSessionIds: [...new Set(supporting_facts.title)] });
    isolated.haystack.sort((a, b) => a.id.localeCompare(b.id));
    return isolated;
  });
  return { questions, path };
}

type Handler = (request: Record<string, unknown>) => Promise<{ results: SearchResult[] }>;

const retrieve = async (handler: Handler, query: string, limit: number) =>
  (await handler({ query, limit, targetLayer: "memory", project: "benchmark", agentId: "benchmark" })).results;

export function savedMemory(name: string, search: typeof searchModule): Adapter<Handler> {
  return {
    name,
    async init(sessions) {
      // Exercise the registered search handler with the same isolated article store on each ref.
      const records = new Map<string, Memory>();
      const kv = {
        async get(scope: string, id: string) { return scope === KV.memories ? records.get(id) ?? null : null; },
        async set() {}, // Access logs must not persist between cases.
      };
      const handlers = new Map<string, Handler>();
      const sdk = { registerFunction(id: string, fn: Handler) { handlers.set(id, fn); } };
      search.getSearchIndex().clear();
      search.registerSearchFunction(sdk as never, kv as never);
      for (const session of sessions) {
        const split = session.content.indexOf("\n");
        const memory: Memory = {
          id: "mem_" + session.id, title: split < 0 ? "" : session.content.slice(0, split), content: session.content.slice(split + 1),
          type: "fact", strength: 7, isLatest: true, version: 1, project: "benchmark", agentId: "benchmark",
          createdAt: "2020-01-01T00:00:00Z", updatedAt: "2020-01-01T00:00:00Z",
          concepts: [], files: [], sessionIds: [],
        };
        records.set(memory.id, memory);
        await search.indexMemory(kv as never, memory);
      }
      if (search.getSearchIndex().size !== sessions.length) throw new Error("Incomplete article index");
      const handler = handlers.get("mem::search");
      if (!handler) throw new Error("Missing mem::search");
      return handler;
    },
    async query(query, handler, limit) {
      return (await retrieve(handler, query, limit)).map(({ observation, score }) => ({ sessionId: observation.id.slice(4), score }));
    },
  };
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

// Reconstruct the archived passage boundaries before either system sees a question.
export function passages(lines: string[]) {
  const chunks: string[] = [];
  let current = "";
  for (let line of lines) {
    if (current && current.length + line.length > 900) {
      chunks.push(current.trim());
      current = "";
    }
    while (line.length > 900) {
      let end = /[\uD800-\uDBFF]/.test(line[899]) ? 899 : 900;
      const space = line.lastIndexOf(" ", end - 1);
      if (space > end / 2) end = space;
      chunks.push(line.slice(0, end).trim());
      line = line.slice(end);
    }
    current += line;
  }
  return [...chunks, current.trim()].filter(Boolean);
}

export async function citedCoverage(ranked: SearchResult[], query: string, gold: readonly string[],
  count: (text: string) => number) {
  const first = ranked.slice(0, 5);
  const packet = await buildEvidenceResponse(first, query, 200, false, count);
  if (count(JSON.stringify(packet)) > 200) throw new Error("Oversized evidence packet");
  const quotes: string[] = [];
  const sources = new Map(first.map(r => [r.observation.id, r.observation.narrative]));
  const normalize = (text: string) => text.trim().replace(/\s+/gu, " ");
  for (const [source, ...pairs] of packet.evidence) {
    const text = typeof source === "string" ? sources.get(source) : undefined;
    if (!text || !pairs.length || pairs.length % 2) throw new Error("Invalid evidence source");
    for (let i = 0; i < pairs.length; i += 2) {
      const start = pairs[i], quote = pairs[i + 1];
      if (typeof start !== "number" || !Number.isInteger(start) || start < 0 || typeof quote !== "string" ||
          !quote || text.slice(start, start + quote.length) !== quote) throw new Error("Unverified evidence quote");
      quotes.push(normalize(quote));
    }
  }
  return gold.every(g => quotes.some(q => q.includes(normalize(g))));
}

export async function replayPassages(path: string, previous: typeof searchModule, candidate: typeof searchModule,
  tokenizer: Awaited<ReturnType<typeof studyTokenizer>>) {
  const rows = await parquetReadObjects({ file: await asyncBufferFromFile(path), rowEnd: 200,
    columns: ["id", "type", "question", "context", "supporting_facts"] });
  const schema = row.extend({ supporting_facts: row.shape.supporting_facts.extend({
    sent_id: z.array(z.number().int().nonnegative()),
  }) });
  const cases = z.array(schema).length(200).parse(rows).map(({ id, question, context, supporting_facts: facts }) => {
    const docs = new Map(context.title.map((title, i) => [title, context.sentences[i]]));
    const ordered = [...docs.keys()].sort((a, b) => sha("freeze:" + a).localeCompare(sha("freeze:" + b)));
    const chunks = ordered.flatMap(title => passages([title + "\n", ...docs.get(title)!]));
    const gold = facts.title.map((title, i) => docs.get(title)![facts.sent_id[i]].trim());
    return [id, question.trim(), chunks, gold] as const;
  });
  const digest = sha(JSON.stringify(cases));
  if (digest !== "ca689cf286f864e9751e32a527474573e2f96c1d77e9470f821c340e7b9c272c") {
    throw new Error("HotpotQA passages or evidence differ from the archived study");
  }
  const adapters = [savedMemory("previous", previous), savedMemory("candidate", candidate)];
  const results = [];
  const cited = [];
  const count = (text: string) => tokenizer.encode(text, { add_special_tokens: false }).ids.length;
  for (const [id, query, chunks, gold] of cases) {
    const sessions = chunks.map((content, i) => ({ id: sha(id + "/" + i).slice(0, 20), content }));
    const byId = new Map(sessions.map(session => [session.id, session.content]));
    const outcomes = [];
    const packets = [];
    for (const adapter of adapters) {
      const ranked = await retrieve(await adapter.init(sessions), query, 100);
      const hits = ranked.map(r => ({ sessionId: r.observation.id.slice(4) }));
      if (hits.length > 100 || new Set(hits.map(hit => hit.sessionId)).size !== hits.length ||
          hits.some(hit => !byId.has(hit.sessionId))) throw new Error("Invalid passage retrieval");
      packets.push(await citedCoverage(ranked, query, gold, count));
      outcomes.push(coverage(hits.map(hit => byId.get(hit.sessionId)!), gold, tokenizer));
    }
    cited.push({ id, previous: packets[0], candidate: packets[1] });
    results.push({ id, previous: outcomes[0], candidate: outcomes[1] });
  }
  return { digest, results, cited };
}
