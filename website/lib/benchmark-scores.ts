import answers from "@/public/longmemeval-answers.json";

export type Result = {
  name: string;
  score: number;
  source: string;
  tokens?: number;
  estimate?: boolean;
  label?: "top-left" | "top-right" | "bottom-left";
  baseline?: boolean;
};

export type Benchmark = {
  name: string;
  metric: string;
  decimal?: boolean;
  note: string;
  local: string;
  results: Result[];
};

const research = "https://supermemory.ai/research/";
const mem0 = "https://mem0.ai/blog/the-token-efficient-memory-algorithm-now-has-temporal-reasoning";
const zep = "https://arxiv.org/pdf/2501.13956#page=7";
const honcho = "https://honcho.dev/evals/";
const locomo = "https://arxiv.org/abs/2504.19413";
const atm = "https://arxiv.org/abs/2603.01990";
const dolphin = research + "dolphinbench/";

export const answerAnchor = "longmemeval-answers";
export const answerReport = "/longmemeval-answers.json";
export const longMemEval: Benchmark = {
  name: "LongMemEval-S",
  metric: "Answer accuracy",
  local: "#longmemeval-s",
  note: "The full-history baseline and Zep use GPT-4o in the same study. Mem0 reports retrieved tokens only. Honcho’s context size is approximate.",
  results: [
    { name: "AgentMemory", score: answers.accuracy, tokens: answers.prompt.mean, label: "bottom-left", source: answerReport },
    { name: "Mem0", score: .944, source: mem0 },
    { name: "Supermemory", score: .94, tokens: 5012, label: "top-left", source: research + "runs/longmemeval/" },
    { name: "Honcho", score: .904, tokens: 12000, label: "top-right", estimate: true, source: honcho },
    { name: "Zep", score: .712, tokens: 1600, label: "top-right", source: zep },
    { name: "Full history", score: .602, tokens: 115000, label: "bottom-left", source: zep, baseline: true },
  ],
};

export const benchmarks: Benchmark[] = [
  longMemEval,
  {
    name: "LoCoMo",
    metric: "Answer accuracy",
    local: "#locomo",
    note: "These runs grade answers across four question categories. The full conversation and Zep results use GPT-4o mini. Honcho’s context size is approximate.",
    results: [
      { name: "Supermemory", score: .93, tokens: 4760, label: "top-left", source: research + "runs/locomo/" },
      { name: "Mem0", score: .925, source: mem0 },
      { name: "Honcho", score: .899, tokens: 9600, label: "top-right", estimate: true, source: honcho },
      { name: "Full conversation", score: .729, tokens: 26031, label: "bottom-left", source: locomo, baseline: true },
      { name: "Zep", score: .66, tokens: 3911, label: "top-left", source: locomo },
      { name: "LangMem", score: .581, tokens: 127, source: locomo },
      { name: "OpenAI memory", score: .529, tokens: 4437, label: "top-right", source: locomo },
    ],
  },
  {
    name: "BEAM 10M",
    metric: "Event coverage",
    decimal: true,
    local: "#beam",
    note: "Supermemory corrected grading issues and scored 193 of 200 questions. Other published runs used different evaluator versions.",
    results: [
      { name: "Supermemory", score: .705, tokens: 13868, label: "top-right", source: research + "runs/beam-10m/" },
      { name: "Hindsight", score: .641, tokens: 27342, label: "bottom-left", source: research },
      { name: "Zep / Graphiti", score: .561, tokens: 176211, label: "bottom-left", source: "https://github.com/MemTensor/OmniMemEval/blob/f231d8c815a165b8be730cc11976e3c9b08710f2/docs/user_memory/benchmark_results/beam.md" },
      { name: "Mem0", score: .486, tokens: 6914, source: "https://mem0.ai/research" },
      { name: "Honcho", score: .406, source: "https://github.com/plastic-labs/honcho-benchmarks" },
      { name: "LIGHT", score: .226, source: research },
    ],
  },
  {
    name: "ATM-Bench",
    metric: "Mixed question score",
    decimal: true,
    local: "#atmbench",
    note: "This score combines list, number and open-ended questions. Only Supermemory reports input size here.",
    results: [
      { name: "Supermemory", score: .768, tokens: 5267, source: research + "runs/atm-bench/" },
      { name: "ATM-RAG", score: .51, source: atm, baseline: true },
      { name: "Self-RAG", score: .503, source: atm },
      { name: "HippoRAG2", score: .477, source: atm },
      { name: "A-Mem", score: .461, source: atm },
      { name: "Mem0", score: .435, source: atm },
    ],
  },
  {
    name: "DolphinBench",
    metric: "Task pass rate",
    local: "#dolphinbench",
    note: "Each run tests an agent on 600 tasks. These results do not report input size per question.",
    results: [
      { name: "Supermemory", score: .83, source: dolphin },
      { name: "Mem0", score: .707, source: dolphin },
      { name: "Hindsight", score: .695, source: dolphin },
      { name: "Honcho", score: .685, source: dolphin },
      { name: "Hermes built-in", score: .657, source: dolphin, baseline: true },
    ],
  },
];

export function displayScore(benchmark: Benchmark, score: number) {
  return benchmark.decimal ? score.toFixed(3) : (score * 100).toFixed(1) + "%";
}
