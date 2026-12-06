import type { Post } from "../research";

const ESSAY = "https://rohitghumare.com/blog/llm-wiki-v2/";
const GIST = "https://gist.github.com/rohitg00/2067ab416f7bbe447c1977edaaa681e2";
const KARPATHY = "https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f";

export const LLM_WIKI_V2: Post = {
  slug: "llm-wiki-v2",
  title: "LLM Wiki v2",
  dek: "The design agentmemory implements: Karpathy's LLM wiki pattern, extended with what broke when I ran it across thousands of agent sessions.",
  date: "2026-04-06",
  order: 1,
  categories: ["research"],
  author: "rohit-ghumare",
  tags: ["LLM wiki", "memory design", "agentmemory"],
  canonicalUrl: ESSAY,
  basedOn: [
    { label: "LLM Wiki v2: What Breaks at Scale", href: ESSAY },
    { label: "LLM Wiki v2 (gist)", href: GIST },
  ],
  body: [
    {
      kind: "p",
      text: `This is a short pointer. The full text lives in two places: the [original gist](${GIST}) from April 2026[^1], and the longer essay [LLM Wiki v2: What Breaks at Scale](${ESSAY}) from August 2026[^2]. Read those. This page explains where the idea fits in agentmemory and lists the papers that cite it.`,
    },
    { kind: "h2", text: "What it is" },
    {
      kind: "p",
      text: `Andrej Karpathy's [LLM Wiki idea file](${KARPATHY})[^3] describes a model that keeps a folder of markdown pages current from raw sources, using three operations: ingest, query and lint. LLM Wiki v2 keeps all of that and adds what I had to patch while building agentmemory, once the pattern ran across thousands of sessions, past a few hundred pages, with more than one agent writing.`,
    },
    {
      kind: "p",
      text: "The additions are a memory lifecycle (confidence scores, supersession instead of annotation, and forgetting on a retention curve), consolidation tiers that promote observations into longer-lived facts, a typed entity graph next to the pages, hybrid search that fuses BM25, vectors and graph traversal, hooks that run the bookkeeping on their own, and quality controls so the wiki does not fill with plausible noise.",
    },
    {
      kind: "quote",
      text: "The wiki is the output. The schema is the program, and it is the part worth writing carefully.",
      cite: "LLM Wiki v2: What Breaks at Scale",
    },
    { kind: "h2", text: "How agentmemory uses it" },
    {
      kind: "p",
      text: "agentmemory is the running version of that design for coding agents. Hooks capture each session, observations are summarized and consolidated, retrieval fuses keyword, vector and graph results, and the store is local to your machine. The essay is about the pattern, so it applies to any wiki an LLM maintains, with or without agentmemory.",
    },
    { kind: "h2", text: "Papers that cite it" },
    {
      kind: "p",
      text: "Researchers writing about memory for AI agents have cited LLM Wiki v2. Each entry links to the paper. The same list, together with papers that cite agentmemory itself, is on [How it works](/how-it-works#research).",
    },
    { kind: "papers", cites: "LLM Wiki v2" },
  ],
  references: [
    { label: "Rohit Ghumare, LLM Wiki v2 (gist), April 2026", href: GIST },
    { label: "Rohit Ghumare, LLM Wiki v2: What Breaks at Scale, August 2026", href: ESSAY },
    { label: "Andrej Karpathy, LLM Wiki idea file", href: KARPATHY },
  ],
};
