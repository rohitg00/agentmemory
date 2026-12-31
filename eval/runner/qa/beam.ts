import { BEAM_EVENT_SYSTEM, BEAM_NUGGET_PROMPT, BEAM_SOURCE } from "./beam-prompts.js";
import type { BuiltPrompt, QaBenchmark } from "./benchmarks.js";
import { BUDGET_EXHAUSTED } from "./llm.js";
import type { ModelCall, QaItem, QaReceipt } from "./pipeline.js";

export interface BeamJudgeReceipt {
  nuggets: Array<ModelCall & { criterion: string; score: 0 | 0.5 | 1 | null; reason: string | null }>;
  eventMatches: Array<ModelCall & { reference: string; prediction: string; equivalent: boolean | null }>;
}

export const beam: Extract<QaBenchmark, { name: "beam" }> = {
  name: "beam",
  readerPromptSource: "agentmemory beam-reader-v1 (retrieved role/content only)",
  judgePromptSource: BEAM_SOURCE + "src/prompts.py#L11547 (unified_llm_judge_base_prompt); " +
    BEAM_SOURCE + "src/evaluation/compute_metrics.py (llm_equivalence, event_ordering_score)",
  defaultReaderModel: "gpt-4.1-mini-2025-04-14",
  defaultJudgeModel: "gpt-4.1-mini-2025-04-14",
  comparableJudgeModels: ["gpt-4.1-mini", "gpt-4.1-mini-2025-04-14"],
  readerMaxTokens: 800,
  judgeMaxTokens: 512,
  reader(item, contexts) {
    const chunkIndex = (id: string) => Number(id.slice(id.lastIndexOf("/chunk-") + 7));
    const history = [...contexts].sort((a, b) => chunkIndex(a.sessionId) - chunkIndex(b.sessionId)).map((c) => c.content).join("\n\n");
    const instructions = item.type === "event_ordering"
      ? "List events in chronological order, one event per line, without explanations."
      : "If the excerpts do not support an answer, say that the information is not available.";
    return { id: "beam-reader-v1", text: "Answer using only the following conversation excerpts. " + instructions +
      "\n\nConversation excerpts:\n" + history + "\n\nQuestion: " + item.question + "\nAnswer:" };
  },
};

export function beamNuggetPrompt(criterion: string, response: string) {
  return BEAM_NUGGET_PROMPT.replace(/<rubric_item>|<llm_response>/g,
    token => token === "<rubric_item>" ? criterion : response);
}

export function parseNugget(text: string): { score: 0 | 0.5 | 1; reason: string } {
  const fenced = /^```(?:json)?\s*([\s\S]+?)\s*```$/i.exec(text.trim());
  const data = JSON.parse(fenced?.[1] ?? text) as { score?: unknown; reason?: unknown } | null;
  const rawScore = data?.score;
  const score = typeof rawScore === "string" && /^(?:0(?:\.0+|\.50*)?|1(?:\.0+)?)$/.test(rawScore) ? Number(rawScore) : rawScore;
  if ((score !== 0 && score !== 0.5 && score !== 1) || typeof data?.reason !== "string" || !data.reason.trim()) {
    throw new Error("BEAM judge must return a score of 0, 0.5, or 1 and a nonempty reason");
  }
  return { score, reason: data.reason };
}

const mean = (scores: number[]): number => scores.reduce((sum, n) => sum + n, 0) / scores.length;

export function eventOrderingTau(reference: string[], prediction: string[]): number {
  const union = [...new Set([...reference, ...prediction])];
  const toRank = (seq: string[]) => new Map(seq.map((event, i) => [event, i + 1]));
  const a = toRank(reference);
  const b = toRank(prediction);
  const fallback = union.length + 1;
  let concordant = 0, discordant = 0, tiedA = 0, tiedB = 0;
  for (let i = 0; i < union.length; i++) {
    for (let j = i + 1; j < union.length; j++) {
      const dA = Math.sign((a.get(union[i]) ?? fallback) - (a.get(union[j]) ?? fallback));
      const dB = Math.sign((b.get(union[i]) ?? fallback) - (b.get(union[j]) ?? fallback));
      if (dA === 0 && dB === 0) continue;
      if (dA === 0) tiedA++;
      else if (dB === 0) tiedB++;
      else if (dA === dB) concordant++;
      else discordant++;
    }
  }
  const comparable = concordant + discordant;
  const denominator = Math.sqrt((comparable + tiedA) * (comparable + tiedB));
  return denominator ? (1 + (concordant - discordant) / denominator) / 2 : 0;
}

export async function judgeBeam(item: QaItem, response: string, receipt: BeamJudgeReceipt,
  request: (prompt: BuiltPrompt) => Promise<ModelCall>): Promise<Record<string, number>> {
  if (!item.rubric?.length) throw new Error("Missing BEAM rubric for " + item.id);
  const { rubric } = item;
  let eventOrderingTauNorm: number | undefined;
  if (item.type === "event_ordering") {
    const used = new Set<number>();
    const aligned: string[] = [];
    for (const prediction of response.split("\n")) {
      let match = -1;
      for (const [i, reference] of rubric.entries()) {
        if (used.has(i)) continue;
        const call = await request({ id: "beam-event-equivalence", system: BEAM_EVENT_SYSTEM,
          text: "First snippet: " + reference + " \n                       Second snippet: " + prediction + "\n                    " });
        const equivalent = call.truncated ? null : call.output.toLowerCase().includes("yes");
        receipt.eventMatches.push({ ...call, reference, prediction, equivalent });
        if (call.truncated) throw new Error(BUDGET_EXHAUSTED);
        if (equivalent) { match = i; break; }
      }
      if (match >= 0) used.add(match);
      aligned.push(match >= 0 ? rubric[match] : prediction);
    }
    eventOrderingTauNorm = eventOrderingTau(rubric, aligned);
  }
  const scores = [];
  for (const criterion of rubric) {
    const call = await request({ id: "beam-nugget", text: beamNuggetPrompt(criterion, response) });
    const snapshot: BeamJudgeReceipt["nuggets"][number] = { ...call, criterion, score: null, reason: null };
    receipt.nuggets.push(snapshot);
    if (call.truncated) throw new Error(BUDGET_EXHAUSTED);
    const result = parseNugget(call.output);
    Object.assign(snapshot, result);
    scores.push(result.score);
  }
  const nuggetMean = mean(scores);
  return eventOrderingTauNorm === undefined ? { beam: nuggetMean, nuggetMean }
    : { beam: eventOrderingTauNorm, nuggetMean, eventOrderingTauNorm };
}

export function summarizeBeam(receipts: Pick<QaReceipt, "groupKey" | "questionType" | "status" | "scores">[]) {
  const conversationTypes = new Map<string, Map<string, number[]>>();
  for (const r of receipts) {
    const types = conversationTypes.get(r.groupKey) ?? new Map<string, number[]>();
    conversationTypes.set(r.groupKey, types);
    if (r.status !== "ok" || typeof r.scores.beam !== "number") return { overall: null, byType: {} };
    const scores = types.get(r.questionType) ?? [];
    scores.push(r.scores.beam);
    types.set(r.questionType, scores);
  }
  const scoresByType = new Map<string, number[]>();
  for (const types of conversationTypes.values()) {
    for (const [type, scores] of types) {
      const perConversation = scoresByType.get(type) ?? [];
      perConversation.push(mean(scores));
      scoresByType.set(type, perConversation);
    }
  }
  const byType = Object.fromEntries([...scoresByType].map(([type, scores]) => [type, mean(scores)]));
  return { overall: receipts.length ? mean(Object.values(byType)) : null, byType };
}
