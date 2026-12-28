import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Tokenizer } from "@huggingface/tokenizers";
import { z } from "zod";
import { ensureDataset } from "../eval/runner/qa/datasets.js";
import { EvidenceIndex } from "../src/functions/evidence.js";
import { stripPrivateData } from "../src/functions/privacy.js";

export const tokenizerRevision = "c1899de289a04d12100db370d81485cdf75e47ca";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const normalize = (text: string) => text.trim().replace(/\s+/gu, " ");

export async function studyTokenizer() {
  async function load(file: string, bytes: number, sha256: string) {
    const defaultPath = resolve("eval/reports/qwen3-study", file);
    const { path } = await ensureDataset({
      name: "Qwen3-0.6B tokenizer", revision: tokenizerRevision, file, defaultPath, bytes, sha256,
      url: `https://huggingface.co/Qwen/Qwen3-0.6B/resolve/${tokenizerRevision}/${file}`,
    }, defaultPath, { download: true, allowUnpinned: false });
    return JSON.parse(readFileSync(path, "utf8"));
  }
  return new Tokenizer(
    await load("tokenizer.json", 11_422_654, "aeb13307a71acd8fe81861d94ad54ab689df773318809eed3cbe794b4492dae4"),
    await load("tokenizer_config.json", 9_732, "d5d09f07b48c3086c508b30d1c9114bd1189145b74e982a265350c923acd8101"),
  );
}

export function coverage(hits: string[], gold: readonly string[], tokenizer: Tokenizer) {
  if (hits.length > 100 || !gold.length || gold.some(text => !normalize(text))) throw new Error("Invalid evidence");
  const support = gold.map(normalize);
  function covers(context: string) {
    const text = normalize(context);
    return support.every(sentence => text.includes(sentence));
  }
  const full = hits.join("\n");
  const five = covers(hits.slice(0, 5).join("\n"));
  if (!covers(full)) return { five, compact: false, short: false, long: false };
  const encode = (text: string) => tokenizer.encode(text, { add_special_tokens: false }).ids;
  const ids = encode(full);
  function fits(budget: number) {
    if (ids.length <= budget) return true;
    let prefix = tokenizer.decode(ids.slice(0, budget), { clean_up_tokenization_spaces: false });
    // A cutoff may land inside a multibyte character. Never score a replacement glyph.
    while (prefix && (!full.startsWith(prefix) || encode(prefix).length > budget)) {
      prefix = prefix.slice(0, -1);
    }
    return covers(prefix);
  }
  return { five, compact: fits(200), short: fits(400), long: fits(1200) };
}

type Coverage = ReturnType<typeof coverage>;
export type Outcome = { id: string; previous: Coverage; candidate: Coverage };

const turn = z.object({ speaker: z.string(), text: z.string(), dia_id: z.string(), blip_caption: z.string().optional() });
const sample = z.object({
  sample_id: z.string(), conversation: z.record(z.string(), z.unknown()),
  qa: z.array(z.object({ question: z.string().trim(), category: z.number(), evidence: z.array(z.string()).optional() })),
});

function timestamp(date: unknown) {
  const match = /^(\d+):(\d+) (am|pm) on (\d+) (\w+), (\d+)$/i.exec(String(date));
  if (!match) throw new Error("Unknown conversation timestamp");
  const [, hour, minute, period, day, month, year] = match;
  const hours = Number(hour) % 12 + (period.toLowerCase() === "pm" ? 12 : 0);
  return Date.parse(`${day} ${month} ${year} 00:00 UTC`) + (hours * 60 + Number(minute)) * 60000;
}

export function conversationCases(path: string) {
  const cases = z.array(sample).parse(JSON.parse(readFileSync(path, "utf8"))).map(({ sample_id, conversation, qa }) => {
    const turns = new Map<string, string>();
    const sessions = Object.entries(conversation).flatMap(([key, rows]) => {
      if (!/^session_\d+$/.test(key)) return [];
      const messages = z.array(turn).parse(rows).map(({ speaker, text, dia_id, blip_caption }) => {
        const content = speaker + ": " + text + (blip_caption ? " [shares an image: " + blip_caption + "]" : "");
        turns.set(dia_id, content);
        return { content, role: speaker === conversation.speaker_a ? "user" : "assistant",
          timestamp: timestamp(conversation[key + "_date_time"]) };
      });
      return messages.length ? [[key, messages] as const] : [];
    });
    const questions = qa.flatMap(({ question, category, evidence }, i) => {
      const refs = [...new Set((evidence ?? []).flatMap(s => s.split(/[\s;,]+/).filter(Boolean)))];
      if (category === 5 || !refs.length || refs.some(id => !turns.has(id))) return [];
      return [[sample_id + ":" + i, question, refs.map(id => turns.get(id)!)] as const];
    });
    return [sample_id, sessions, questions] as const;
  });
  const digest = sha(JSON.stringify(cases));
  if (digest !== "9f710ea4345813015ed84db1fba326e0984a05f95fd7b2b9d1576dae9d99af67") {
    throw new Error("LoCoMo turns or evidence differ from the archived study");
  }
  return { digest, cases };
}

export function replayTurns(path: string, Previous: typeof EvidenceIndex, tokenizer: Tokenizer) {
  const { cases, digest } = conversationCases(path);
  const results: Outcome[] = [];
  for (const [user, sessions, questions] of cases) {
    const records = sessions.map(([key, messages]) => {
      const session = sha(user + " / " + key).slice(0, 24);
      return { id: session, session, messages, createdAt: new Date(messages[0].timestamp).toISOString(),
        author: sha(user).slice(0, 20), fingerprint: sha(JSON.stringify(messages)) };
    });
    const previous = new Previous(records);
    const candidate = new EvidenceIndex(records);
    for (const [id, question, gold] of questions) {
      const retrieve = (index: EvidenceIndex) => index.search(stripPrivateData(question), 100, true).map(p => p.content);
      const before = retrieve(previous);
      const after = retrieve(candidate);
      results.push({ id, previous: coverage(before, gold, tokenizer), candidate: coverage(after, gold, tokenizer) });
    }
  }
  return { digest, results };
}
