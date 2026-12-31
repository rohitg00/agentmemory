import answers from "@/public/longmemeval-answers.json";
import grades from "@/public/benchmark-grades.json";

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
  run?: (typeof grades.comparisons)[number];
};

export const gradeReport = "/benchmark-grades.json";

function compare(suite: Benchmark): Benchmark {
  const run = grades.comparisons.find(row => row.name === suite.name);
  if (!run) return suite;
  const local: Result = { name: "AgentMemory", score: run.score, tokens: run.tokens ?? undefined, source: gradeReport, label: "bottom-left" };
  return { ...suite, run, results: [local, ...suite.results].sort((a, b) => b.score - a.score) };
}

const gbrain = "https://github.com/garrytan/gbrain-evals/blob/main/docs/benchmarks/2026-10-04-longmemeval-opaque-followups.md";
const contextStream = "https://contextstream.io/benchmarks";
const hindsight = "https://benchmarks.hindsight.ai/benchmarks";
const mastra = "https://mastra.ai/research/observational-memory-beam";
const research = "https://supermemory.ai/research/";
const mem0 = "https://mem0.ai/blog/the-token-efficient-memory-algorithm-now-has-temporal-reasoning";
const zep = "https://arxiv.org/pdf/2501.13956#page=7";
const honcho = "https://honcho.dev/evals/";
const locomo = "https://arxiv.org/abs/2504.19413";
const atm = "https://arxiv.org/abs/2603.01990";
const dolphin = research + "dolphinbench/";

function beam(size: string, retained: number, total: number, rows: (Omit<Result, "source"> & { source?: string })[]): Benchmark {
  const source = research + "runs/beam-" + size.toLowerCase() + "/";
  return compare({
    name: "BEAM " + size,
    metric: "Rubric coverage",
    local: "#beam",
    decimal: true,
    note: `Supermemory scored ${retained} of ${total} questions and used event coverage for ordering tasks. Other studies used different evaluators or exclusions.`,
    results: rows.map(row => ({ source, ...row })),
  });
}

export const beamTiers = [
  beam("100K", 391, 400, [
    { name: "Mastra", score: .833, source: mastra },
    { name: "Supermemory", score: .753, tokens: 6095, label: "top-left" },
    { name: "Hindsight", score: .734, source: hindsight, tokens: 17655 },
    { name: "Mem0", score: .704 },
    { name: "Zep / Graphiti", score: .687 },
    { name: "Honcho", score: .630, tokens: 98000, estimate: true },
    { name: "LIGHT", score: .345 },
  ]),
  beam("500K", 680, 700, [
    { name: "Hindsight", score: .711, source: hindsight, tokens: 20530 },
    { name: "Supermemory", score: .708, tokens: 6096, label: "top-left" },
    { name: "Honcho", score: .649 },
    { name: "LIGHT", score: .335 },
  ]),
  beam("1M", 678, 700, [
    { name: "Mastra", score: .806, source: mastra },
    { name: "Hindsight", score: .739, source: hindsight, tokens: 23902 },
    { name: "Supermemory", score: .706, tokens: 6090, label: "top-left" },
    { name: "Mem0", score: .641, tokens: 6719 },
    { name: "Honcho", score: .631 },
    { name: "LIGHT", score: .336 },
  ]),
  beam("10M", 193, 200, [
    { name: "Supermemory", score: .705, tokens: 13868, label: "top-right" },
    { name: "Mastra", score: .664, source: mastra },
    { name: "Hindsight", score: .641, source: hindsight, tokens: 27342, label: "bottom-left" },
    { name: "Zep / Graphiti", score: .561, tokens: 176211, label: "bottom-left", source: "https://github.com/MemTensor/OmniMemEval/blob/f231d8c815a165b8be730cc11976e3c9b08710f2/docs/user_memory/benchmark_results/beam.md" },
    { name: "Mem0", score: .486, tokens: 6914, source: "https://mem0.ai/research" },
    { name: "Honcho", score: .406, source: "https://github.com/plastic-labs/honcho-benchmarks" },
    { name: "LIGHT", score: .226 },
  ]),
];

export const allAnchor = "all-benchmarks";
export const answerAnchor = "longmemeval-answers";
export const answerReport = "/longmemeval-answers.json";
export const longMemEval: Benchmark = {
  name: "LongMemEval-S",
  metric: "Answer accuracy",
  local: "#longmemeval-s",
  note: `AgentMemory capped each user message at ${answers.prompt.cap.toLocaleString("en-US")} tokens. ContextStream used Claude Opus 5.5 on all 500 questions. Each study chose its own reader and context budget.`,
  results: [
    { name: "ContextStream", score: .968, source: contextStream },
    { name: "Hindsight", score: .946, source: hindsight },
    { name: "Mem0", score: .944, source: mem0 },
    { name: "Supermemory", score: .94, tokens: 5012, label: "top-left", source: research + "runs/longmemeval/" },
    { name: "AgentMemory", score: answers.accuracy, tokens: answers.prompt.mean, label: "bottom-left", source: answerReport },
    { name: "Honcho", score: .904, tokens: 12000, label: "top-right", estimate: true, source: honcho },
    { name: "Zep", score: .712, tokens: 1600, label: "top-right", source: zep },
    { name: "Full history", score: .602, tokens: 115000, label: "bottom-left", source: zep, baseline: true },
  ],
};

const treeMem = "https://arxiv.org/pdf/2605.04811#page=6";
const memOnce = "https://clare-nie.github.io/MemOnce/";
const mab = "https://arxiv.org/pdf/2507.05257#page=8";
const longMemOS = "https://arxiv.org/pdf/2612.04831#page=8";
const cmc = "https://arxiv.org/pdf/2609.32658#page=8";
const adaptiq = "https://adaptiqai.com/benchmarks";

function persona(size: string, results: Result[]) {
  return compare({
    name: "PersonaMem " + size,
    metric: "Answer accuracy",
    local: "#personamem",
    note: "History size is the original conversation length. TreeMem reports a Qwen comparison. " +
      (size === "32K" ? "The AMB runs used Gemini 3.1 Pro." : "MemOnce reports its 4B reader. Published question counts can differ."),
    results,
  });
}

function memoryTask(name: string, metric: string, results: Result[]) {
  return compare({
    name,
    metric,
    local: "#memoryagentbench",
    note: "This is one MemoryAgentBench task. The studies use different readers and can differ in history length and scoring.",
    results,
  });
}

export const personaTiers = [
  persona("32K", [
    { name: "Hindsight", score: .866, source: hindsight },
    { name: "AMB hybrid", score: .844, source: hindsight, baseline: true },
    { name: "Cognee", score: .818, source: hindsight },
    { name: "TreeMem", score: .69, source: treeMem },
    { name: "CoMAM", score: .64, source: treeMem },
    { name: "Mem0", score: .56, source: treeMem },
  ]),
  persona("128K", [
    { name: "TreeMem", score: .75, source: treeMem },
    { name: "CoMAM", score: .70, source: treeMem },
    { name: "Mem0", score: .55, source: treeMem },
    { name: "MemOnce", score: .536, source: memOnce },
  ]),
  persona("1M", [
    { name: "TreeMem", score: .71, source: treeMem },
    { name: "CoMAM", score: .66, source: treeMem },
    { name: "Mem0", score: .56, source: treeMem },
    { name: "MemOnce", score: .48, source: memOnce },
  ]),
];

export const memoryTasks = [
  memoryTask("EventQA", "Next event accuracy", [
    { name: "MiMo + NCM", score: .978, source: adaptiq },
    { name: "CMC", score: .908, source: cmc },
    { name: "LongMemOS", score: .842, source: longMemOS },
    { name: "GPT-4.1 mini", score: .826, source: mab },
    { name: "BM25", score: .746, source: mab, baseline: true },
  ]),
  memoryTask("Classification", "Label accuracy", [
    { name: "MiMo + NCM", score: .981, source: adaptiq },
    { name: "LongMemOS", score: .914, source: longMemOS },
    { name: "Claude 3.7", score: .894, source: mab },
    { name: "CMC", score: .862, source: cmc },
    { name: "BM25", score: .754, source: mab, baseline: true },
  ]),
  memoryTask("Facts · single hop", "Single-hop accuracy", [
    { name: "MiMo + NCM", score: .99, source: adaptiq },
    { name: "CMC", score: .95, source: cmc },
    { name: "LongMemOS", score: .91, source: longMemOS },
    { name: "GPT-5 mini", score: .78, source: mab },
    { name: "BM25", score: .48, source: mab, baseline: true },
  ]),
  memoryTask("Facts · multi-hop", "Multi-hop accuracy", [
    { name: "MiMo + NCM", score: .866, source: adaptiq },
    { name: "CMC", score: .61, source: cmc },
    { name: "GPT-5 mini", score: .28, source: mab },
    { name: "LongMemOS", score: .10, source: longMemOS },
    { name: "BM25", score: .03, source: mab, baseline: true },
  ]),
  memoryTask("ReDial", "Movie recall@5", [
    { name: "Claude 3.7", score: .183, source: mab },
    { name: "GPT-4.1 mini", score: .167, source: mab },
    { name: "MiMo + NCM", score: .159, source: adaptiq },
    { name: "LongMemOS", score: .1408, source: longMemOS },
    { name: "BM25", score: .136, source: mab, baseline: true },
  ]),
];

export const benchmarks: Benchmark[] = [
  longMemEval,
  compare({
    name: "LongMemEval-S retrieval",
    metric: "All@5",
    local: "#longmemeval-s",
    note: "Both studies checked for every required session on 470 questions. AgentMemory returns five distinct sessions. gbrain counts the sessions represented by its first five chunks, which can include repeats.",
    results: [
      { name: "gbrain + Voyage", score: 451 / 470, source: gbrain },
      { name: "gbrain", score: 434 / 470, source: gbrain },
    ],
  }),
  compare({
    name: "LoCoMo",
    metric: "Answer accuracy",
    local: "#locomo",
    note: "These runs grade answers across four question categories. The full conversation and Zep results use GPT-4o mini. Honcho’s context size is approximate.",
    results: [
      { name: "ContextStream", score: 1474 / 1540, source: contextStream },
      { name: "livemem", score: .947, tokens: 5000, estimate: true, label: "top-right", source: "https://todofor.ai/blog/agent-memory-benchmarks-livemem" },
      { name: "Supermemory", score: .93, tokens: 4760, label: "top-left", source: research + "runs/locomo/" },
      { name: "Mem0", score: .925, source: mem0 },
      { name: "Hindsight", score: .92, source: hindsight },
      { name: "Honcho", score: .899, tokens: 9600, estimate: true, source: honcho },
      { name: "Full conversation", score: .729, tokens: 26031, label: "bottom-left", source: locomo, baseline: true },
      { name: "Zep", score: .66, tokens: 3911, label: "top-left", source: locomo },
      { name: "LangMem", score: .581, tokens: 127, source: locomo },
      { name: "OpenAI memory", score: .529, tokens: 4437, label: "top-right", source: locomo },
    ],
  }),
  ...beamTiers,
  compare({
    name: "ATM-Bench",
    metric: "Mixed question score",
    decimal: true,
    local: "#atmbench",
    note: "This score combines list, number and open-ended questions. Input sizes cover different parts of the prompt.",
    results: [
      { name: "Supermemory", score: .768, tokens: 5267, source: research + "runs/atm-bench/" },
      { name: "ATM-RAG", score: .51, source: atm, baseline: true },
      { name: "Self-RAG", score: .503, source: atm },
      { name: "HippoRAG2", score: .477, source: atm },
      { name: "A-Mem", score: .461, source: atm },
      { name: "Mem0", score: .435, source: atm },
    ],
  }),
  compare({
    name: "ATM retrieval",
    metric: "Evidence recall@10",
    local: "#atmbench",
    note: "These AMB results measure retrieval over photos, videos and emails. Systems can index different representations. The answer benchmark requires a separate reader.",
    results: [
      { name: "Hindsight", score: .931, source: hindsight },
      { name: "Memexa v2", score: .923, source: hindsight },
      { name: "RE-call", score: .901, source: hindsight },
      { name: "Graphon V1", score: .90, source: hindsight },
      { name: "MediaFind", score: .778, source: hindsight },
    ],
  }),
  compare({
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
  }),
  ...personaTiers,
  ...memoryTasks,
  compare({
    name: "EnterpriseRAG-Bench",
    metric: "Document recall@10",
    local: "#enterpriseragbench",
    note: "SAG2 evaluates 470 answerable queries. HydraDB reports a separate run with updated reference sets for 14 questions. Onyx reports its original retrieval baselines.",
    results: [
      { name: "HydraDB*", score: .967, source: "https://benchmarks.hydradb.com/enterprise-rag-bench" },
      { name: "SAG2", score: .8112, source: "https://arxiv.org/pdf/2610.22588#page=20" },
      { name: "BM25", score: .684, source: "https://arxiv.org/pdf/2605.05253#page=10", baseline: true },
      { name: "Vector", score: .46, source: "https://arxiv.org/pdf/2605.05253#page=10" },
    ],
  }),
];

export function displayScore(benchmark: Benchmark, score: number) {
  return benchmark.decimal ? score.toFixed(3) : (score * 100).toFixed(1) + "%";
}
