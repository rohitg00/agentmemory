import type { Point, Post } from "../research";
import { REPO_URL } from "../site";

const pr = (n: number) => `${REPO_URL}/pull/${n}`;
const EVAL_README = `${REPO_URL}/blob/main/eval/README.md`;
const DOLPHIN_REV = "81cb6f8405b40a9e76089cef650806a80af06ea2";
const DOLPHIN_RUNS = `https://github.com/mem0ai/dolphinbench/tree/${DOLPHIN_REV}/results/hermes/gpt-5.6-luna`;
const HATCHERY = "https://hatchery.build/blog/the-bitter-lesson-for-agent-memory";
const HATCHERY_HARNESS = "https://github.com/clavia-labs/agent-memory-benchmarks";

const dolphinRun = (label: string, dir: string, passed: number, cost: number, place?: Point["place"]): Point => ({
  label,
  place,
  cost,
  accuracy: (passed / 600) * 100,
  href: `${DOLPHIN_RUNS}/${dir}`,
});

const DOLPHIN_POINTS: Point[] = [
  dolphinRun("Built-in", "builtin", 394, 61.48),
  dolphinRun("Hindsight", "hindsight", 417, 84.65, "below"),
  dolphinRun("Mem0", "mem0", 424, 96.21),
  dolphinRun("Honcho", "honcho", 411, 142.85),
  dolphinRun("Supermemory", "supermemory", 355, 345.64),
];

export const HOW_WE_MEASURE: Post = {
  slug: "how-we-measure-memory",
  title: "How we measure memory",
  dek: "The benchmark harnesses on agentmemory's main branch: what each one runs, what every run records, when a score counts as comparable, and what we have not measured yet.",
  date: "2026-12-06",
  order: 2,
  categories: ["research", "benchmarks"],
  author: "rohit-ghumare",
  tags: ["evaluation", "LongMemEval", "LoCoMo", "BEAM", "MemoryAgentBench", "PersonaMem", "DolphinBench", "ATM-Bench"],
  body: [
    {
      kind: "p",
      text: "A memory score is only worth publishing if someone else can rerun it and get the same number. Before we publish any agentmemory answer-accuracy scores, we wanted the harness in the open: pinned data, the benchmark's own judge, and a receipt for every question.",
    },
    {
      kind: "p",
      text: "This post describes that harness as it is on main. It contains no agentmemory scores. A results post will follow once full runs are done, with every receipt linked.",
    },
    { kind: "h2", text: "Why scores are hard to compare" },
    {
      kind: "p",
      text: "Two memory scores on the same benchmark often differ in more than the memory system. The dataset revision, the split, the number of retrieved items, the reader model and its prompt, the judge model and its prompt, retries, and how failed questions are counted all move the number. A headline score that does not state these cannot be checked.",
    },
    {
      kind: "p",
      text: `Our evaluation guide[^1] sets the bar for a public comparison: the same dataset revision and split, ingestion semantics, context budget, reader, judge, retries and failure accounting across systems, with per-case receipts and failure rates published. The harnesses below are built to meet that bar for agentmemory's own runs.`,
    },
    { kind: "h2", text: "The benchmarks" },
    {
      kind: "p",
      text: "Each harness has one command for a full run and a keyless smoke mode. The sizes are full runs on the pinned data.",
    },
    {
      kind: "table",
      caption: "Benchmark harnesses on main",
      head: ["Benchmark", "History", "Size", "Tests", "Setup"],
      rows: [
        ["LongMemEval-S[^2]", "Multi-session chat histories", "500 questions", "Answer accuracy, official per-task judge prompts", "`npm run eval:longmemeval:qa`"],
        ["LoCoMo-10[^2]", "Long two-speaker conversations", "1,540 questions in categories 1 to 4", "Answer accuracy with Mem0's judge, plus LoCoMo token F1", "`npm run eval:locomo`"],
        ["BEAM[^3]", "Long conversation threads", "400, 700, 700 and 200 questions at 100K, 500K, 1M and 10M", "Official nugget rubric, each criterion 0, 0.5 or 1", "`npm run eval:beam -- --tier 100K`"],
        ["MemoryAgentBench[^4]", "146 corpora from 22 sources", "3,671 questions", "Four competencies, each with its published metric", "`npm run eval:memoryagentbench`"],
        ["PersonaMem[^5]", "Persona conversation histories", "589 questions in the 32k split", "Multiple choice, official answer extraction", "`npm run eval:personamem`"],
        ["DolphinBench[^6]", "Dated persona histories", "600 tasks", "Actions in simulated apps, upstream scorer", "`npm run eval:dolphinbench`"],
        ["ATM-Bench[^7]", "Archive of 11,034 emails, photos and videos", "1,013 questions, 31 in the hard split", "Evidence retrieval, official recall@10 scorer", "`npm run eval:atmbench`"],
      ],
    },
    {
      kind: "p",
      text: "Six of these are end to end: agentmemory retrieves, a reader model answers, and the benchmark's own judge or scorer grades the answer. ATM-Bench is retrieval only. It indexes the archive with agentmemory's local BM25 component and makes no model calls.",
    },
    { kind: "h2", text: "What every run records" },
    { kind: "h3", text: "Pinned, checksummed data" },
    {
      kind: "p",
      text: "Each harness downloads its dataset from a fixed revision and checks the SHA256 of every file before use. LongMemEval-S, for example, is pinned to `xiaowu0162/longmemeval-cleaned@98d7416c`, 277,383,467 bytes, SHA256 `d6f21ea9…c442`. A file whose hash differs is refused. LongMemEval-S and LoCoMo accept `--allow-unpinned`, which runs anyway and marks the run non-comparable. The other harnesses always require the pinned files.",
    },
    { kind: "h3", text: "The benchmark's own prompts and judges" },
    {
      kind: "list",
      items: [
        "LongMemEval-S uses the reader template from `run_generation.py` and the judge prompts from `evaluate_qa.py`, copied verbatim from LongMemEval `9e0b455f`.",
        "LoCoMo uses Mem0's judge prompt from `aae5989e`. Its reader is adapted from Mem0 `d85fcda`.",
        "BEAM uses the official nugget prompt byte for byte, and Kendall τ-b for event ordering as in BEAM's reporter.",
        "MemoryAgentBench ports the upstream reader templates, chunking and evaluators from `53802608` and runs them in a Python worker.",
        "PersonaMem's answer extraction is a TypeScript port of the upstream scorer; it matched the Python version on 23,328 cases[^5].",
        "DolphinBench and ATM-Bench run the upstream scorers themselves. ATM-Bench's `comprehensive_eval.py` is vendored byte for byte.",
      ],
    },
    { kind: "h3", text: "Manifests and receipts" },
    {
      kind: "p",
      text: "Every run writes a new directory under `eval/reports/`. LongMemEval-S, LoCoMo, BEAM, MemoryAgentBench and PersonaMem share one QA pipeline and one report format. `manifest.json` holds the git revision and dirty flag, source and dependency digests, the exact command, the dataset URL, revision and both expected and actual SHA256, and the reader and judge model IDs with their request settings. It never holds a key.",
    },
    {
      kind: "p",
      text: "`receipts.ndjson` has one line per question: the ranked retrieved IDs with scores and content hashes, the prompt hashes, requested and returned model IDs, request IDs, token usage, latency, raw outputs, the label, and the phase that failed if one did. For LongMemEval-S, `hypotheses.jsonl` is in the format the official `evaluate_qa.py` reads, so anyone can re-judge a run with that script. `summary.json` holds the scores.",
    },
    {
      kind: "p",
      text: "The other two harnesses write their own formats. DolphinBench writes `manifest.json`, one receipt per task with the retrieved messages, answer, app calls and scorer evidence, and a `summary.json` with a single `comparable` field that requires a complete, clean, non-smoke run with no failures. ATM-Bench is retrieval only: it writes `summary.json` with the command, source fingerprint, dataset and scorer hashes and the scores, plus the official `retrieval_recall_details.json`. It has no comparable flag.",
    },
    { kind: "h3", text: "The comparable flag" },
    {
      kind: "p",
      text: "In the shared QA pipeline, `summary.json` carries `comparable` and a list of `comparableBlockers`. A run is comparable with published scores only when all of these hold:",
    },
    {
      kind: "list",
      items: [
        "a clean git tree;",
        "the full pinned dataset, with no `--limit`, `--stratify` or `--types` subset;",
        "the standard `k` of 10;",
        "the standard judge at the default OpenAI endpoint;",
        "a reader on the OpenAI or Anthropic API that answers as the requested model, for LongMemEval-S and LoCoMo, where the reader is a free choice as on their leaderboards; BEAM, MemoryAgentBench and PersonaMem keep the standard reader;",
        "no failed question. Errors count as wrong answers, and on BEAM any failure suppresses the aggregate score.",
      ],
    },
    {
      kind: "p",
      text: "Prompt variants that change the protocol, such as LongMemEval's step-by-step and chain-of-note readers or LoCoMo with adversarial questions, add their own blocker (#1898, #1909)[^8].",
    },
    { kind: "h3", text: "Keyless smoke runs" },
    {
      kind: "p",
      text: "Each harness has a smoke mode that runs without an API key: `npm run eval:qa:smoke`, `npm run eval:beam -- --smoke`, and the `:smoke` scripts for MemoryAgentBench, PersonaMem, DolphinBench and ATM-Bench. The end-to-end smokes use small fixtures with a local mock or deterministic reader and judge, and exercise real agentmemory retrieval. Their numbers measure the mock, and their summaries are marked non-comparable. The ATM-Bench smoke runs the same BM25 retrieval and official scorer on a synthetic fixture and records `smoke: true` in its summary, which has no comparable field.",
    },
    { kind: "h2", text: "Where we differ from upstream" },
    {
      kind: "list",
      items: [
        "MemoryAgentBench: we send the official 4,096-token chunks through agentmemory and retrieve the top 10, instead of upstream's optional fact-only agentmemory bridge. The InfiniteBench judge prompts go through normal chat requests instead of the Batch API.",
        "PersonaMem: the reader sees retrieved excerpts, not the whole conversation the official baseline uses, so a score is a retrieval-augmented PersonaMem result.",
        "BEAM: each conversation is ingested as chunks of at most 8,000 characters, and the reader sees the top 10 in conversation order.",
        "DolphinBench: the output is local evidence, not the leaderboard's separate submission ZIP.",
      ],
    },
    { kind: "h2", text: "Related work" },
    {
      kind: "p",
      text: "DolphinBench publishes its official runs with costs, grades and conversations in its repository. The chart shows the five runs at the revision our harness pins, so a future agentmemory run lands on the same axes. agentmemory has no point on it yet.",
    },
    {
      kind: "scatter",
      chart: {
        title: "Official DolphinBench runs: cost and tasks passed",
        xLabel: "Complete run cost (USD, log scale)",
        yLabel: "Tasks passed",
        xTicks: [50, 100, 200, 400],
        yTicks: [55, 60, 65, 70, 75],
        points: DOLPHIN_POINTS,
        caption: `Hermes agent with gpt-5.6-luna, 600 tasks, mem0ai/dolphinbench at \`${DOLPHIN_REV.slice(0, 8)}\`. Tasks passed out of 600 and complete run cost, both from each run's README and cost.json.`,
        sources: DOLPHIN_POINTS.map((p) => ({ label: p.label, href: p.href })),
      },
    },
    {
      kind: "p",
      text: `Hatchery's post "The bitter lesson for agent memory"[^9] argues that an agent running SQL and full-text search over its own raw event log matches or beats specialised memory systems on DolphinBench, LongMemEval and BEAM, and gets better as the model gets stronger. Their harness is open[^10]. Their figures are their own runs, and some of the comparison points they plot are self-reported by other vendors; we have not rerun any of them. Their argument is a useful test for agentmemory: a memory system should at least match a strong model searching raw history, and the harness above is how we will check.`,
    },
    { kind: "h2", text: "What we have not measured" },
    {
      kind: "list",
      items: [
        "No real-model agentmemory score is published yet, on any of these benchmarks.",
        "Development runs used to debug the LongMemEval-S reader are in PR #1909. They used subsets or prompt variants and are not results.",
        "We have not run any other memory system through these harnesses.",
        "Capture-based coding tasks, where the memory comes from real agent sessions, have no harness yet.",
        "Latency in the receipts is diagnostic: no warmup and no repeated trials.",
      ],
    },
    { kind: "h2", text: "What comes next" },
    {
      kind: "p",
      text: "The next post in this series will report full runs with the comparable flag set, and link the manifest, receipts and summary for each. If a run fails a check, the post will say which one. If you find a step in the harness that does not match a benchmark's protocol, open an issue; that is the kind of review this setup exists for.",
    },
  ],
  reproduce: {
    intro: "Every smoke run below works without an API key. Some need Python 3 and download pinned upstream code or the iii engine on first use. A full run needs the keys named in the evaluation guide.",
    commands: [
      "git clone https://github.com/rohitg00/agentmemory && cd agentmemory",
      "npm install && npm run build",
      "npm run eval:check",
      "npm run eval:qa:smoke",
      "npm run eval:beam -- --smoke",
      "npm run eval:memoryagentbench:smoke",
      "npm run eval:personamem:smoke",
      "npm run eval:dolphinbench:smoke",
      "npm run eval:atmbench:smoke",
    ].join("\n"),
    links: [
      { label: "Evaluation guide (eval/README.md)", href: EVAL_README },
      { label: "PR #1895: LongMemEval-S QA and LoCoMo", href: pr(1895) },
      { label: "PR #1897: BEAM 100K to 10M", href: pr(1897) },
      { label: "PR #1898: MemoryAgentBench", href: pr(1898) },
      { label: "PR #1899: PersonaMem", href: pr(1899) },
      { label: "PR #1900: DolphinBench", href: pr(1900) },
      { label: "PR #1908, #1909: reader endpoints and LongMemEval-S modes", href: pr(1909) },
      { label: "PR #1911, #1914: ATM-Bench", href: pr(1911) },
    ],
  },
  references: [
    { label: "agentmemory evaluation guide, eval/README.md", href: EVAL_README },
    { label: "PR #1895: end-to-end LongMemEval-S QA and LoCoMo with official judges and run receipts", href: pr(1895) },
    { label: "PR #1897: run BEAM end to end (100K/500K/1M/10M)", href: pr(1897) },
    { label: "PR #1898: MemoryAgentBench end to end", href: pr(1898) },
    { label: "PR #1899: PersonaMem end-to-end evaluation", href: pr(1899) },
    { label: "PR #1900: end-to-end DolphinBench evaluation", href: pr(1900) },
    { label: "PR #1911: ATM-Bench retrieval harness", href: pr(1911) },
    { label: "PR #1909: LongMemEval-S json history and chain-of-note reader", href: pr(1909) },
    { label: "Hatchery, The bitter lesson for agent memory, December 2, 2026", href: HATCHERY },
    { label: "clavia-labs/agent-memory-benchmarks", href: HATCHERY_HARNESS },
  ],
  ps: "agentmemory is open source and runs on your machine. [Install it](/#install) if you want to run these harnesses against your own setup.",
};
