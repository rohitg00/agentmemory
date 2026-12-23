import type { Post } from "../research";
import { REPO_URL } from "../site";

const src = (path: string) => `${REPO_URL}/blob/main/${path}`;
const RETRIEVAL = src("docs/benchmarks/2026-10-28-retrieval-evaluation.md");
const BASELINE = src("docs/benchmarks/2026-10-09-evaluation-baseline.md");
const CODING_LIFE = src("docs/benchmarks/2026-05-20-coding-agent-life-v1.md");
const TOKENS = src("benchmark/REAL-EMBEDDINGS.md");
const QA_RUNS = `${REPO_URL}/pull/1909`;
const EVAL_GUIDE = src("eval/README.md");

const pct = (n: number, d: number) => `${((n / d) * 100).toFixed(1)}%`;

const LME_TYPES: [string, number, number, number][] = [
  ["Single-session user", 64, 63, 60],
  ["Single-session assistant", 56, 55, 50],
  ["Single-session preference", 30, 25, 14],
  ["Knowledge update", 72, 70, 66],
  ["Temporal reasoning", 127, 99, 85],
  ["Multi-session", 121, 86, 64],
];

export const BEAT_GREP_FIRST: Post = {
  slug: "beat-grep-first",
  title: "Beat grep first",
  dek: "A simple keyword search exposed a ranking bug. Fixing it took AgentMemory from 309 to 398 complete matches on 470 LongMemEval-S questions.",
  date: "2026-12-07",
  order: 2,
  categories: ["research", "benchmarks"],
  author: "rohit-ghumare",
  tags: ["retrieval", "benchmarks", "LongMemEval", "grep baseline", "coding agents"],
  brief: {
    action: "Compare against plain keyword search on identical inputs. Inspect queries where an exact term loses to many partial matches.",
    limit: "The October retrieval test used the BM25 index directly. We inspected this dataset during development. End-to-end reader scores use a different denominator.",
    reference: 4,
  },
  next: "locomo-retrieval",
  body: [
    {
      kind: "p",
      text: "Type `redis` into a search box. Which record should come first? The one that says `redis` once, or the one that mentions `redistool`, `redisproxy` and `rediscache`? Our old ranker gave the second record three chances to win.",
    },
    {
      kind: "p",
      text: "We found that bug because a simple token-overlap baseline beat our index. We keep that baseline in the evaluation for a practical reason. A developer can already search the transcript. A separate memory service should earn its place.",
    },
    { kind: "h2", text: "Grep reads everything, and that is the cost" },
    {
      kind: "p",
      text: "Grep has no ranking budget. To use it as memory, an agent loads whatever matches, and on a real store that is most of the history. In the v0.6.0 experiment, a fixture of 240 observations from 30 sessions with 20 labelled queries, loading every match cost 19,462 tokens per query. agentmemory's BM25 index returned its top results in 1,571 tokens[^1].",
    },
    {
      kind: "bars",
      chart: {
        title: "Tokens per query on the v0.6.0 fixture",
        caption: "240 observations, 30 sessions, 20 labelled queries. Grep loads every match; BM25 returns ranked results. From benchmark/REAL-EMBEDDINGS.md; fixture-specific, not a per-session guarantee.",
        bars: [
          { label: "Grep, all matches", value: 19462, display: "19,462 tokens", tone: "before" },
          { label: "agentmemory BM25", value: 1571, display: "1,571 tokens", tone: "after" },
        ],
      },
    },
    {
      kind: "p",
      text: "Fewer tokens only matter if the right evidence is still in them. On the same fixture, recall@10 was 55.8% for grep, 55.9% for BM25 alone, and 64.1% with local MiniLM embeddings added. Vectors helped most on queries phrased differently from the record, such as \"database performance optimization\", which went from 0% to 40% recall@10[^1]. That experiment is old and small, so we treat it as a direction, not a result.",
    },
    { kind: "h2", text: "Where agentmemory wins" },
    {
      kind: "p",
      text: "The larger test is LongMemEval-S: 500 questions, each with its own haystack of chat sessions, 470 of them answerable. We index each haystack with agentmemory's production BM25 index and with a grep baseline, and count a question as solved only when every session that holds part of the answer is in the top five. We call that strict recall-all@5[^2].",
    },
    {
      kind: "bars",
      chart: {
        title: "Strict recall-all@5 on LongMemEval-S",
        max: 1,
        caption: "470 answerable questions, top 5 distinct sessions, every gold session required. agentmemory 0.9.31 BM25 component against a token-overlap grep baseline over identical inputs. From the 2026-10-28 retrieval report.",
        bars: [
          { label: "Grep, all questions", value: 339 / 470, display: `${pct(339, 470)} (339/470)`, tone: "before" },
          { label: "agentmemory, all questions", value: 398 / 470, display: `${pct(398, 470)} (398/470)`, tone: "after" },
          { label: "Grep, multi-session", value: 64 / 121, display: `${pct(64, 121)} (64/121)`, tone: "before" },
          { label: "agentmemory, multi-session", value: 86 / 121, display: `${pct(86, 121)} (86/121)`, tone: "after" },
          { label: "Grep, preference", value: 14 / 30, display: `${pct(14, 30)} (14/30)`, tone: "before" },
          { label: "agentmemory, preference", value: 25 / 30, display: `${pct(25, 30)} (25/30)`, tone: "after" },
        ],
      },
    },
    {
      kind: "table",
      caption: "Strict successes by LongMemEval question type",
      head: ["Question type", "Answerable", "agentmemory", "Grep"],
      rows: LME_TYPES.map(([type, n, am, grep]) => [type, String(n), `${am} (${pct(am, n)})`, `${grep} (${pct(grep, n)})`]),
    },
    {
      kind: "p",
      text: "The gap is widest where grep has the least to grip. A stated preference is rarely phrased the way it is later asked about, and a multi-session answer needs every piece, not the one session that shares the most words with the question. agentmemory solved 25 of 30 preference questions to grep's 14, and 86 of 121 multi-session questions to grep's 64. On single-session questions both are near the ceiling.",
    },
    { kind: "h2", text: "Where it does not" },
    {
      kind: "p",
      text: "Coding sessions are full of exact identifiers, and on those grep is hard to beat. On coding-agent-life-v1, our 15-question fixture of fictional Claude Code sessions on a Rust CLI, grep solved 15 of 15 and the BM25 component solved 14 of 15 in the October run[^2]. In May, the full hybrid path through the running server found every gold session where grep missed one, on a temporal question about what shipped on a given day[^3]. The fixture is saturated: it catches regressions but cannot rank systems.",
    },
    {
      kind: "p",
      text: "The grep baseline also caught a bug. In early October, BM25 solved 309 of 470 LongMemEval questions, fewer than grep's 339. The cause was prefix scoring: every vocabulary expansion of a query term added to the score, so a query for `redis` ranked a document full of `redistool`, `redisproxy` and `rediscache` above one that said `redis` once. Each term now counts only its strongest prefix match. That recovered 92 questions and lost 3, for 398 of 470[^4]. Without the dumb baseline next to it, the ranking bug would have looked like a hard benchmark.",
    },
    {
      kind: "bars",
      chart: {
        title: "LongMemEval-S strict recall-all@5, before and after the prefix fix",
        max: 1,
        caption: "Same 470 answerable questions and inputs. The fix changed how prefix matches add to a term's score. From the 2026-10-09 evaluation baseline.",
        bars: [
          { label: "agentmemory before the fix", value: 309 / 470, display: `${pct(309, 470)} (309/470)`, tone: "before" },
          { label: "Grep", value: 339 / 470, display: `${pct(339, 470)} (339/470)`, tone: "mid" },
          { label: "agentmemory after the fix", value: 398 / 470, display: `${pct(398, 470)} (398/470)`, tone: "after" },
        ],
      },
    },
    { kind: "h2", text: "Retrieval is no longer the bottleneck" },
    {
      kind: "p",
      text: "Retrieval scores say the evidence was found. They do not say the agent used it. So we ran LongMemEval-S end to end: agentmemory retrieves the top 10 sessions, a reader model answers, and the benchmark's own judge grades the answer. With `gpt-4o-mini-2024-07-18` as the reader and `gpt-4o-2024-08-06` as the judge, a full 500-question run scored 64.2%, while retrieval had put at least one gold session in front of the reader for 98.7% of the questions that have gold evidence sessions (the hit rate leaves out questions without them, while the 64.2% counts all 500)[^5].",
    },
    {
      kind: "p",
      text: "The receipts show where the answers went wrong. The reader got 4 of 30 preference questions right and about 47% of multi-session questions, which are the two types where retrieval beats grep by the widest margin. It ignored preferences stated in passing and miscounted across sessions while reading long raw transcripts.",
    },
    {
      kind: "p",
      text: "LongMemEval ships official reader modes for this. Rendering the history as JSON and asking for a reading note per session first (chain-of-note), plus step-by-step answering, took the same questions from 4 to 18 of 30 on preference and from 13 to 22 of the first 40 multi-session questions, with the same retrieval, reader model and judge[^5].",
    },
    {
      kind: "bars",
      chart: {
        title: "Same retrieval, different reading",
        max: 1,
        caption: "LongMemEval-S, reader gpt-4o-mini-2024-07-18, judge gpt-4o-2024-08-06, agentmemory k = 10. Before: the full run's receipts for the same question IDs. After: the official step-by-step, JSON history and chain-of-note modes. Development runs from PR #1909, not leaderboard scores.",
        bars: [
          { label: "Preference, default reader", value: 4 / 30, display: "4/30", tone: "before" },
          { label: "Preference, chain-of-note", value: 18 / 30, display: "18/30", tone: "after" },
          { label: "Multi-session (first 40), default", value: 13 / 40, display: "13/40", tone: "before" },
          { label: "Multi-session (first 40), chain-of-note", value: 22 / 40, display: "22/40", tone: "after" },
        ],
      },
    },
    {
      kind: "p",
      text: "That changes what a memory layer has to do. Handing back the right sessions is necessary and, on these questions, mostly solved. The work now is in what memory hands back: compact records instead of raw transcripts, dates attached, the stated preference surfaced as a preference, and a budget so the reader is not drowning. That is why agentmemory's recall returns ranked records under a token budget with ids to expand, and why consolidation turns sessions into facts, procedures and lessons instead of storing more transcript.",
    },
    { kind: "h2", text: "What this means for agentmemory" },
    {
      kind: "list",
      items: [
        "BM25 stays the default and stays keyless. It beat grep by 12.6 points on LongMemEval strict recall with no API key.",
        "Vectors stay optional. They helped on paraphrased queries in the v0.6.0 experiment, and they cost an embedding provider.",
        "Grep stays in every evaluation as the baseline, including the runs where it wins.",
        "The next gains are on the reading side: what recall returns and in what shape, measured end to end with the benchmark's own judge.",
      ],
    },
    { kind: "h2", text: "How we measured" },
    {
      kind: "p",
      text: "LongMemEval-S is the cleaned dataset pinned to revision `98d7416c` and checked by SHA256. The loader strips answer labels, replaces session ids with opaque ones and keeps dates. Each question gets a fresh index. The retrieval runs use agentmemory's production BM25 `SearchIndex` directly, without the server, hooks, compression, vectors or graph, and grep is token overlap over the same sessions. All 1,030 attempts in the October run completed without failures[^2]. Unanswerable questions are excluded from retrieval scores.",
    },
    {
      kind: "p",
      text: "The end-to-end runs use the harness in `eval/`, with the official LongMemEval reader and judge prompts, and write a manifest and a receipt per question[^6]. The full run used a smaller reader than the benchmark's default, and the chain-of-note runs used subsets and prompt variants, so none of these are leaderboard scores.",
    },
    { kind: "h2", text: "Limits" },
    {
      kind: "list",
      items: [
        "LongMemEval is chat memory, not coding memory. Our coding fixture is 15 questions and saturated. A larger coding benchmark built from real agent sessions does not exist yet.",
        "The LongMemEval data was inspected while diagnosing the prefix bug, so the 398/470 figure is development evidence, not a held-out result.",
        "No other memory product was run through these harnesses. Nothing here ranks agentmemory against them.",
        "The token experiment is from v0.6.0 on a 240-observation fixture. It shows the shape of the cost, not what a given session will use.",
      ],
    },
  ],
  reproduce: {
    intro: "The retrieval numbers need no API key. Download the pinned dataset, check its hash, and run both adapters:",
    commands: [
      "git clone https://github.com/rohitg00/agentmemory && cd agentmemory",
      "npm install",
      "mkdir -p benchmark/data",
      "curl -fL https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/98d7416c24c778c2fee6e6f3006e7a073259d48f/longmemeval_s_cleaned.json -o benchmark/data/longmemeval_s_cleaned.json",
      "shasum -a 256 benchmark/data/longmemeval_s_cleaned.json",
      "npm run eval:longmemeval -- --data benchmark/data/longmemeval_s_cleaned.json --adapters grep,bm25",
      "npm run eval:coding-life -- --adapters grep,bm25",
    ].join("\n"),
    links: [
      { label: "2026-10-28 retrieval report, with receipts", href: RETRIEVAL },
      { label: "2026-10-09 evaluation baseline and prefix fix", href: BASELINE },
      { label: "PR #1909: end-to-end LongMemEval-S runs", href: QA_RUNS },
      { label: "Evaluation guide", href: EVAL_GUIDE },
    ],
  },
  references: [
    { label: "agentmemory v0.6.0 real embeddings evaluation, benchmark/REAL-EMBEDDINGS.md", href: TOKENS },
    { label: "Retrieval evaluation, 2026-10-28", href: RETRIEVAL },
    { label: "coding-agent-life-v1, 2026-05-20", href: CODING_LIFE },
    { label: "Local evaluation baseline, 2026-10-09", href: BASELINE },
    { label: "PR #1909: LongMemEval-S json history and chain-of-note reader", href: QA_RUNS },
    { label: "agentmemory evaluation guide, eval/README.md", href: EVAL_GUIDE },
  ],
  ps: "agentmemory is open source and runs on your machine. [Install it](/#install) and run the grep baseline against your own sessions.",
};
