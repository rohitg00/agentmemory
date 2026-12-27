import type { Post } from "../research";
import { REPO_URL } from "../site";

const ESSAY = "https://rohitghumare.com/blog/llm-wiki-v2/";
const GIST = "https://gist.github.com/rohitg00/2067ab416f7bbe447c1977edaaa681e2";
const KARPATHY = "https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f";
const src = (path: string) => `${REPO_URL}/blob/main/${path}`;

const DECAY_PERIOD_DAYS = 30;
const DECAY_FACTOR = 0.9;
const strengthAfter = (days: number) => DECAY_FACTOR ** (days > DECAY_PERIOD_DAYS ? Math.floor(days / DECAY_PERIOD_DAYS) : 0);

export const LLM_WIKI_V2: Post = {
  slug: "llm-wiki-v2",
  title: "LLM Wiki v2",
  dek: "What should an agent remember when two notes disagree? We traced how AgentMemory updates, reinforces and eventually forgets a fact.",
  date: "2026-04-06",
  order: 1,
  categories: ["research"],
  author: "rohit-ghumare",
  tags: ["LLM wiki", "memory design", "decay", "consolidation", "agentmemory"],
  canonicalUrl: ESSAY,
  basedOn: [
    { label: "LLM Wiki v2: What Breaks at Scale", href: ESSAY },
    { label: "LLM Wiki v2 (gist)", href: GIST },
  ],
  brief: {
    action: "Keep the source of each decision and check which version is current before reusing it across agents.",
    limit: "This is an implementation walkthrough. Overlap between nearly identical records can flag an update, but it cannot settle conflicting claims with different wording.",
    reference: 8,
  },
  next: "beat-grep-first",
  body: [
    {
      kind: "p",
      text: `A team moves its test suite from npm to pnpm. Both setup notes survive in the project wiki. Six weeks later a new agent finds the old command first. The search worked. The wiki lost track of which note still applies.[^1][^2]`,
    },
    { kind: "h2", text: "The argument" },
    {
      kind: "p",
      text: `Andrej Karpathy's LLM Wiki idea file[^3] has a model keep a folder of markdown pages current from raw sources, with three operations: ingest, query and lint. It works. Run it across thousands of sessions, past a few hundred pages, with more than one agent writing, and it degrades in predictable ways: every claim is treated as equally true forever, the index gets too long to read, and the bookkeeping depends on someone remembering to do it.`,
    },
    {
      kind: "p",
      text: "LLM Wiki v2 says the missing piece is a lifecycle. Facts carry confidence. New facts supersede old ones instead of being stapled next to them. Unused facts fade. Raw observations get promoted into longer-lived knowledge only as evidence accumulates. Entities and typed relations sit next to the pages, search fuses keyword, vector and graph results, and hooks run the maintenance on their own.",
    },
    {
      kind: "quote",
      text: "The wiki is the output. The schema is the program, and it is the part worth writing carefully.",
      cite: "LLM Wiki v2: What Breaks at Scale",
    },
    { kind: "h2", text: "How agentmemory implements it" },
    {
      kind: "table",
      caption: "Essay idea, agentmemory component and where it lives",
      head: ["Idea in the essay", "agentmemory", "Source"],
      rows: [
        ["Event-driven ingest", "Lifecycle hooks post every prompt and tool call as an observation", "`src/hooks/`"],
        ["Compression of raw sources", "Zero-LLM synthetic compression by default; LLM compression opt-in", "`src/functions/compress-synthetic.ts`"],
        ["Consolidation tiers", "Semantic, procedural, reflect and decay tiers; lessons with confidence", "`src/functions/consolidation-pipeline.ts`, `lessons.ts`"],
        ["Typed entity graph", "Heuristic graph extraction from observations; LLM relation extraction opt-in", "`src/functions/graph.ts`"],
        ["Supersession and forgetting", "Hourly auto-forget: expiry, near-duplicate supersession, stale low-value observations", "`src/functions/auto-forget.ts`"],
        ["Decay and reinforcement", "Strength decays per 30 idle days; lesson confidence rises on reinforcement", "`consolidation-pipeline.ts`, `lessons.ts`"],
        ["Hybrid search", "BM25, vectors and graph fused with reciprocal rank fusion", "`src/state/hybrid-search.ts`"],
      ],
    },
    { kind: "h3", text: "Observations" },
    {
      kind: "p",
      text: "The wiki in the essay is fed by a person dropping in sources. agentmemory is fed by the agent's own lifecycle. The Claude Code plugin registers 12 hooks[^4], covering session start and end, each prompt, each tool call before and after, tool failures, subagents, compaction and task completion. Each event goes to the local server with a restart-safe id, or into an on-disk spool when the server is down. Nothing depends on the agent deciding to save something.",
    },
    { kind: "h3", text: "Compression" },
    {
      kind: "p",
      text: "Raw tool output is too large to keep in context and too noisy to search well. Since 0.8.8, observations are compressed by a synthetic, zero-LLM path by default, so capture costs no model tokens. Setting `AGENTMEMORY_AUTO_COMPRESS=true` switches to LLM compression for richer summaries, at the cost of tokens per tool call[^5].",
    },
    { kind: "h3", text: "Consolidated memories and lessons" },
    {
      kind: "p",
      text: "The essay's tiers go from working memory to episodic, semantic and procedural. agentmemory's consolidation pipeline has a semantic tier that merges facts across sessions, a procedural tier that extracts workflows, a reflect tier that clusters facts into insights, and a decay tier[^6]. It runs only when an LLM provider is configured, or when `CONSOLIDATION_ENABLED` forces it.",
    },
    {
      kind: "p",
      text: "Lessons are the closest thing to the essay's confidence scores. A reinforced lesson moves 10% of the way to full confidence, so 0.5 becomes 0.55 and 0.9 becomes 0.91. A lesson that is not reinforced loses 0.05 confidence per week, never drops below 0.05, and is retired once it is at or below 0.1 with no reinforcements[^7].",
    },
    { kind: "h3", text: "The knowledge graph" },
    {
      kind: "p",
      text: "agentmemory extracts graph nodes and edges from observations with heuristics, with no model involved, and keeps a retrieval index over them. With `GRAPH_EXTRACTION_ENABLED=true` and an LLM provider it also asks the model for entities and typed relations[^11]. The graph is one of the three search streams, so a query can reach a record through a related entity that shares no keyword with it.",
    },
    { kind: "h3", text: "Decay and reinforcement" },
    {
      kind: "p",
      text: "The essay borrows Ebbinghaus: retention decays with time, and each review resets the curve. AgentMemory checks the time since the most recent access or decay. Once that interval exceeds 30 days, it reduces strength by 10% per full 30-day period, down to a floor of 0.1. Access resets the clock[^6].",
    },
    {
      kind: "bars",
      chart: {
        title: "Strength left in a memory that is never accessed",
        max: 1,
        caption: "Calculated strength after one decay pass at each age, starting from 1.0. The default interval is 30 days. Exactly 30 days leaves strength unchanged. By day 31 it falls to 0.9.[^6]",
        bars: [31, 90, 180, 365].map((days, i) => ({
          label: `${days} days`,
          value: strengthAfter(days),
          display: `${Math.round(strengthAfter(days) * 100)}%`,
          tone: i === 3 ? "before" : i === 0 ? "after" : "mid",
        })),
      },
    },
    {
      kind: "p",
      text: "Supersession and forgetting run on a timer, hourly by default[^8]. A memory past its `forgetAfter` date is deleted. Two current memories in the same scope that share a concept and are more than 90% identical by word overlap are treated as an update: the older one is marked as no longer latest and removed from the search indexes, but kept with an audit record. Observations older than 180 days with importance 2 or lower are deleted.",
    },
    { kind: "h3", text: "Recall" },
    {
      kind: "p",
      text: "The essay says `index.md` stops working past a few hundred pages and calls for real search. agentmemory fuses BM25, vector and graph rankings with reciprocal rank fusion, k = 60[^9]. BM25 works with no API key; vectors need an embedding provider, local or remote. Recall takes a token budget and returns the top matches first, with references to what did not fit so the agent can expand them by id[^10].",
    },
    { kind: "h2", text: "Where the code does less than the essay" },
    {
      kind: "list",
      items: [
        "Contradiction handling is lexical. The essay proposes picking the more likely claim from recency, authority and support. agentmemory supersedes the older of two near-identical memories by word overlap; it does not judge two differently worded claims that disagree.",
        "Decay is stepwise. Strength drops by a fixed factor per 30-day period instead of following a continuous curve per kind of fact, and an architecture decision decays at the same rate as a transient bug.",
        "With the default zero-LLM compression every observation gets importance 5, so the 180-day low-value rule only applies when LLM compression scores an observation 2 or lower.",
        "Consolidation, LLM relation extraction and LLM compression need a model. With no key, agentmemory is capture, synthetic compression, a heuristic graph, BM25 recall and auto-forget. That is a deliberate default, and it means the lifecycle in the essay is partly opt-in.",
      ],
    },
    { kind: "h2", text: "Papers that build on it" },
    {
      kind: "p",
      text: "Researchers writing about memory for AI agents cite LLM Wiki v2 as prior art. Each entry links to the paper. The same list, together with papers that cite agentmemory itself, is on [How it works](/how-it-works#research).",
    },
    { kind: "papers", cites: "LLM Wiki v2" },
  ],
  references: [
    { label: "Rohit Ghumare, LLM Wiki v2 (gist), April 2026", href: GIST },
    { label: "Rohit Ghumare, LLM Wiki v2: What Breaks at Scale, August 2026", href: ESSAY },
    { label: "Andrej Karpathy, LLM Wiki idea file", href: KARPATHY },
    { label: "agentmemory hooks, src/hooks/", href: `${REPO_URL}/tree/main/src/hooks` },
    { label: "isAutoCompressEnabled, src/config.ts", href: src("src/config.ts") },
    { label: "Consolidation pipeline and applyDecay, src/functions/consolidation-pipeline.ts", href: src("src/functions/consolidation-pipeline.ts") },
    { label: "reinforceLesson and decayLesson, src/functions/lessons.ts", href: src("src/functions/lessons.ts") },
    { label: "mem::auto-forget, src/functions/auto-forget.ts", href: src("src/functions/auto-forget.ts") },
    { label: "Reciprocal rank fusion, src/state/hybrid-search.ts", href: src("src/state/hybrid-search.ts") },
    { label: "Budgeted recall, docs/recall.md", href: src("docs/recall.md") },
    { label: "Heuristic and LLM graph extraction, src/functions/graph.ts", href: src("src/functions/graph.ts") },
  ],
  ps: "agentmemory is open source and runs on your machine. [Install it](/#install) to give your coding agent the lifecycle described here.",
};
