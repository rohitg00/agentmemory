import { z } from "zod";
import type { QaItem } from "../pipeline.js";
import { createChoiceReader } from "./compact.js";
import { historyTurns } from "./evidence.js";
import { extractAnswer } from "./scorer.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const response = z.object({
  id: z.string().min(1),
  model: z.string().trim().min(1),
  modelSha256: digest,
  setupSha256: digest,
  promptSha256: digest,
  inputTokens: z.number().int().positive(),
  outputTokens: z.number().int().nonnegative(),
  finish: z.enum(["stop", "length"]),
  output: z.string(),
}).strict().refine(row => row.outputTokens > 0 || !row.output.trim(), "Missing output token count");
const reply = z.object({ choice: z.enum(["a", "b", "c", "d"]) }).strict();

type Request = { id: string; prompt: string; promptSha256: string; tokens: number };
type Plan = Request | { id: string; local: string | null };
type Question = Pick<QaItem, "id" | "question" | "choices" | "haystack" | "groupKey">;

export function prepareChoices(items: Question[], compact = true): Plan[] {
  const groups = new Map<string, Question[]>();
  const ids = new Set<string>();
  for (const item of items) {
    if (ids.has(item.id)) throw new Error("Duplicate PersonaMem question");
    ids.add(item.id);
    const group = groups.get(item.groupKey);
    if (group) group.push(item);
    else groups.set(item.groupKey, [item]);
  }

  // Process each prefix before appending any later messages. Matching the
  // first turn only groups candidates. Every reused turn must be identical.
  const contexts = new Map<object | undefined, Question[][]>();
  for (const group of groups.values()) {
    const history = group[0].haystack;
    const start = history[0]?.turns?.[0];
    const context = contexts.get(start);
    if (context) context.push(group);
    else contexts.set(start, [group]);
  }
  const plans = new Map<string, Plan>();
  for (const context of contexts.values()) {
    let reader = createChoiceReader(compact);
    let previous: ReturnType<typeof historyTurns> = [];
    const prefixes = context.map(group => ({ group, turns: historyTurns(group[0].haystack) }));
    for (const { group, turns } of prefixes.sort((a, b) => a.turns.length - b.turns.length)) {
      if (previous.some((turn, i) => turn !== turns[i])) {
        reader = createChoiceReader(compact);
        previous = [];
      }
      for (let i = previous.length; i < turns.length; i++) reader.append(turns[i]);
      for (const { id, question, choices, haystack } of group) {
        if (!choices || haystack !== group[0].haystack) throw new Error("Invalid PersonaMem prefix");
        plans.set(id, { id, ...reader.read(question, choices) });
      }
      previous = turns;
    }
  }
  return [...groups.values()].flatMap(group => group.map(q => plans.get(q.id)!));
}

export function replayChoices(items: QaItem[], responses: unknown[], compact = true) {
  const plans = prepareChoices(items, compact);
  const calls = new Map<string, z.infer<typeof response>>();
  let reader: { model: string; modelSha256: string; setupSha256: string } | undefined;
  for (const row of responses) {
    const call = response.parse(row);
    if (calls.has(call.id)) throw new Error("Duplicate PersonaMem response");
    reader ??= { model: call.model, modelSha256: call.modelSha256, setupSha256: call.setupSha256 };
    if (reader.model !== call.model || reader.modelSha256 !== call.modelSha256 || reader.setupSha256 !== call.setupSha256) {
      throw new Error("Mixed PersonaMem readers");
    }
    calls.set(call.id, call);
  }
  const byId = new Map(items.map(q => [q.id, q]));
  const rows = plans.map(plan => {
    const { id, type, answer } = byId.get(plan.id)!;
    if ("local" in plan) {
      const output = plan.local;
      const correct = output !== null && extractAnswer(output, answer).correct;
      return { id, type, output, correct, inputTokens: 0, outputTokens: 0, failed: false };
    }
    const call = calls.get(id);
    if (!call || call.promptSha256 !== plan.promptSha256) throw new Error("Missing or stale PersonaMem response");
    calls.delete(id);
    const failed = call.finish !== "stop" || !call.output.trim();
    const output = failed ? null : "<final_answer>(" + reply.parse(JSON.parse(call.output)).choice + ")";
    const correct = output !== null && extractAnswer(output, answer).correct;
    return { id, type, output, correct, failed, inputTokens: call.inputTokens, outputTokens: call.outputTokens,
      promptSha256: call.promptSha256, finish: call.finish };
  });
  if (!rows.length || calls.size) throw new Error("Incomplete or unexpected PersonaMem results");
  const correct = rows.filter(r => r.correct).length;
  return {
    rows,
    metrics: {
      reader, questions: rows.length, modelCalls: responses.length,
      failed: rows.filter(r => r.failed).length,
      correct, accuracy: correct / rows.length,
      meanOutputTokens: rows.reduce((sum, r) => sum + r.outputTokens, 0) / rows.length,
      meanInputTokens: rows.reduce((sum, r) => sum + r.inputTokens, 0) / rows.length,
    },
  };
}
