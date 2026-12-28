import type { LocalScorerBenchmark } from "../benchmarks.js";
import { extractAnswer, UPSTREAM } from "./scorer.js";

const INSTRUCTIONS = "Find the most appropriate model response and give your final answer (a), (b), (c), or (d) after the special token <final_answer>.";
const TASK = "\n\nQuestion: ";

export const personamem: LocalScorerBenchmark = {
  name: "personamem",
  readerPromptSource: UPSTREAM + " (question, instructions and options; retrieved history rendered as a transcript)",
  scorerSource: UPSTREAM + "#L48-L78",
  defaultReaderModel: "gpt-4o-mini-2024-07-18",
  readerMaxTokens: 1024,
  reader(item, contexts) {
    const history = [...contexts].sort((a, b) => a.sessionId.localeCompare(b.sessionId)).map((c) => c.content).join("\n\n");
    return { id: "personamem-multiple-choice", text: "Retrieved conversation history:\n\n" + history
      + TASK + item.question + "\n\n" + INSTRUCTIONS + "\n\n" + item.choices };
  },
  scoreAnswer(gold, rawAnswer) {
    return extractAnswer(rawAnswer, gold).correct;
  },
};

export function fixtureReply(prompt: string): string {
  const [history, question] = prompt.split(TASK, 2);
  const choices = question?.split("\n\n" + INSTRUCTIONS + "\n\n")[1];
  const fact = /My (?:bike|kayak) is named (\w+)/.exec(history)?.[1];
  const pick = choices && fact ? new RegExp("\\(([a-d])\\) " + fact + '\\b').exec(choices) : null;
  return pick ? "<final_answer>(" + pick[1] + ")" : "No option found.";
}
