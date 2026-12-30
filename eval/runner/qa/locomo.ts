import { readFileSync } from "node:fs";
import { z } from "zod";
import { opaqueSessionId } from "../load.js";
import type { Session } from "../types.js";
import type { QaItem } from "./pipeline.js";

export const LOCOMO_CATEGORIES: Record<number, string> = {
  1: "multi-hop", 2: "temporal", 3: "open-domain", 4: "single-hop", 5: "adversarial",
};

export const ADVERSARIAL_GOLD = "Not mentioned in the conversation";

const turn = z.object({ speaker: z.string().min(1), dia_id: z.string(), text: z.string(),
  blip_caption: z.string().optional() }).passthrough();
const sample = z.object({
  sample_id: z.string().min(1),
  conversation: z.record(z.string(), z.unknown()),
  qa: z.array(z.object({
    question: z.string().trim().min(1),
    answer: z.union([z.string(), z.number()]).optional(),
    adversarial_answer: z.string().optional(),
    evidence: z.array(z.string()).optional(),
    category: z.number().int().min(1).max(5),
  }).passthrough()),
}).passthrough();

export interface LocomoOptions {
  includeAdversarial: boolean;
}

export function loadLocomo(path: string, options: LocomoOptions, markedTurns?: Map<string, Set<string>>): QaItem[] {
  const samples = z.array(sample).parse(JSON.parse(readFileSync(path, "utf8")));
  const seen = new Set<string>();
  return samples.flatMap((s) => {
    if (seen.has(s.sample_id)) throw new Error("Duplicate LoCoMo sample: " + s.sample_id);
    seen.add(s.sample_id);
    const conversation = s.conversation;
    const speakers = [String(conversation.speaker_a ?? ""), String(conversation.speaker_b ?? "")];
    const numbers = Object.keys(conversation).map((key) => /^session_(\d+)$/.exec(key)?.[1])
      .filter((n): n is string => n !== undefined).map(Number).sort((a, b) => a - b);
    const ids = new Map<number, string>();
    const turnKeys = new Map<string, string | null>();
    const haystack: Session[] = numbers.flatMap((n) => {
      const turns = z.array(turn).parse(conversation["session_" + n]);
      if (!turns.length) return [];
      const id = opaqueSessionId(s.sample_id, "S" + n);
      ids.set(n, id);
      const date = conversation["session_" + n + "_date_time"];
      const messages = turns.map((t, i) => {
        if (markedTurns) turnKeys.set(t.dia_id, turnKeys.has(t.dia_id) ? null : id + ":" + i);
        return { role: t.speaker, content: t.text + (t.blip_caption ? " [shares an image: " + t.blip_caption + "]" : "") };
      });
      return [{
        id, timestamp: typeof date === "string" && date.trim() ? date.trim() : undefined,
        content: messages.map(t => t.role + ": " + t.content).join("\n"),
        ...(markedTurns && { turns: messages }),
      }];
    });
    if (!haystack.length) throw new Error("LoCoMo sample " + s.sample_id + " has no sessions");
    return s.qa.flatMap((qa, index): QaItem[] => {
      const adversarial = qa.category === 5;
      if (adversarial && !options.includeAdversarial) return [];
      if (!adversarial && qa.answer === undefined) throw new Error("LoCoMo " + s.sample_id + " question " + index + " has no answer");
      const evidence = (qa.evidence ?? []).flatMap((e) => e.split(/[\s;,]+/).filter(Boolean))
        .map((e) => ({ raw: e, id: ids.get(Number(/^D(\d+):\d+$/.exec(e)?.[1])) }));
      const gold = [...new Set(evidence.flatMap((e) => e.id ? [e.id] : []))];
      const unresolvedEvidence = evidence.flatMap((e) => e.id ? [] : [e.raw]);
      const id = s.sample_id + ":" + index;
      // Only the coverage report receives evidence labels. A missing or
      // ambiguous citation makes the entire question unscorable for coverage.
      if (markedTurns && !adversarial && evidence.length && !unresolvedEvidence.length) {
        const keys = evidence.map(e => turnKeys.get(e.raw));
        if (keys.every((key): key is string => !!key)) markedTurns.set(id, new Set(keys));
      }
      return [{
        id, groupKey: s.sample_id, type: LOCOMO_CATEGORIES[qa.category],
        category: qa.category, question: qa.question,
        answer: adversarial ? ADVERSARIAL_GOLD : String(qa.answer),
        answerability: adversarial ? "unanswerable" : "answerable",
        goldSessionIds: adversarial ? [] : gold, haystack, speakers,
        ...(!adversarial && unresolvedEvidence.length ? { unresolvedEvidence } : {}),
      }];
    });
  });
}
