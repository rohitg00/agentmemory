import type { Bar, BarChart, Post } from "../research";
import overlap from "@/public/locomo-overlap-2026-12-12.json";

const DATA = "/locomo-overlap-2026-12-12.json";
const RESULTS = "/comparison-runs.json";
const LOCOMO = "https://github.com/snap-research/locomo/blob/cbfbc1dba6bc53d00625212a0f22d55ffee7c1fc/data/locomo10.json";

function coverage(cutoff: keyof typeof overlap.cutoffs, caption: string): BarChart {
  const bars = overlap.systems.map<Bar>((label) => {
    const value = overlap.patterns.reduce((sum, row) => sum + (row.covered.includes(label) ? row[cutoff] : 0), 0);
    const pct = (100 * value / overlap.questions).toFixed(2);
    return {
      label,
      value,
      display: `${value.toLocaleString("en-US")} · ${pct}%`,
      tone: label === "AgentMemory" ? "after" : "mid",
    };
  });
  return {
    title: "Complete evidence out of 1,531 questions",
    max: overlap.questions,
    bars: bars.sort((a, b) => b.value - a.value),
    caption,
  };
}

export const LOCOMO_RETRIEVAL: Post = {
  slug: "locomo-retrieval",
  title: "Where AgentMemory ranked first on LoCoMo",
  dek: "On the same 1,531 LoCoMo questions, our hybrid search trailed Mem0 by 52 at five results and led by 30 at 1,200 tokens. A recipe request helps explain the reversal.",
  date: "2026-12-12",
  order: 3,
  categories: ["benchmarks", "research"],
  author: "rohit-ghumare",
  tags: ["LoCoMo", "retrieval", "memory benchmarks", "Mem0", "Supermemory", "Hindsight", "LangGraph"],
  brief: {
    action: "Check whether the answer is in the reply to a matching turn. Compare a fixed number of results with a fixed token budget.",
    limit: "This earlier run used a development build and ten conversations. It scored complete evidence in local retrieval. Subsequent runs use different builds.",
    reference: 3,
  },
  next: "retrieval-budgets",
  body: [
    {
      kind: "p",
      text: "Tim wanted John's recipe for honey garlic chicken. John offered to write it down and mail it. The reply never mentions chicken, garlic or even the word recipe. When LoCoMo asks how John planned to share it, that short reply is the evidence an agent needs.[^1]",
    },
    {
      kind: "p",
      text: "AgentMemory's hybrid search put Tim's request first and John's reply eighth. The first five results identify the dish but leave out how John planned to send the recipe. Even a 400-token budget had room for all eight.",
    },
    { kind: "h2", text: "What fits in the prompt" },
    {
      kind: "p",
      text: "We tested five local retrieval setups on the same 1,531 questions. For each question, we counted a hit only if the returned text contained every turn the dataset cites, in full. At 1,200 tokens, **AgentMemory covered 1,111 questions (72.57%)**. That was 30 more than Mem0, 56 more than LangGraph, 76 more than Supermemory and 159 more than Hindsight.[^2]",
    },
    {
      kind: "barViews",
      label: "LoCoMo retrieval limit",
      views: [
        {
          label: "1,200 tokens",
          chart: coverage("long", "AgentMemory led Mem0 by 1.96 percentage points. [Compare the same questions](/vs#locomo/all/long/hybrid/original/mem0)."),
        },
        {
          label: "400 tokens",
          chart: coverage("short", "The lead narrowed to three questions. [Inspect the 400-token results](/vs#locomo/all/short/hybrid/original/mem0)."),
        },
        {
          label: "5 results",
          chart: coverage("five", "Mem0 covered 52 more questions than AgentMemory. [Inspect the first five results](/vs#locomo/all/five/hybrid/original/mem0)."),
        },
      ],
    },
    {
      kind: "p",
      text: "When we kept just the first five results, Mem0 led 822 to 770. Counting the first 1,200 tokens instead added 341 hits for AgentMemory and 259 for Mem0. A result can be a sentence or a paragraph. If your agent always takes five records, use the five-result view. If it reserves space in the prompt for memory, measure how much evidence fits in that space.",
    },
    { kind: "h2", text: "Which questions made the difference" },
    {
      kind: "p",
      text: "At 1,200 tokens, AgentMemory and Mem0 both found the evidence for 971 questions. They split another 250. AgentMemory found 140 that Mem0 missed, and Mem0 found 110 that AgentMemory missed. The two systems missed the same 310 questions.[^2]",
    },
    {
      kind: "table",
      caption: "Complete evidence at 1,200 tokens",
      compact: true,
      head: ["Type", "AgentMemory", "Mem0", "Net"],
      rows: [
        ["[Single-hop](/vs#locomo/single-hop/long/hybrid/original/mem0)", "726 / 840", "682 / 840", "+44"],
        ["[Temporal](/vs#locomo/temporal/long/hybrid/original/mem0)", "256 / 320", "262 / 320", "−6"],
        ["[Multi-hop](/vs#locomo/multi-hop/long/hybrid/original/mem0)", "93 / 279", "97 / 279", "−4"],
        ["[Open-domain](/vs#locomo/open-domain/long/hybrid/original/mem0)", "36 / 92", "40 / 92", "−4"],
      ],
    },
    {
      kind: "p",
      text: "**The entire lead came from single-hop questions** like the recipe request, where one fact settles the question. The 44 extra hits in that group outweighed 14 fewer hits across the other three categories. Mem0 did better on questions about timing and questions that required connecting several facts.",
    },
    {
      kind: "p",
      text: "We also checked how often just one of the five systems found all the evidence. AgentMemory did that 42 times, including John's reply. Mem0 did it 25 times, Supermemory and Hindsight eight times each, and LangGraph once. All five missed 255 questions.[^3]",
    },
    { kind: "h2", text: "How a short reply moves up" },
    {
      kind: "p",
      text: "How did John's reply move from 46th in our keyword ranking to eighth in hybrid search? The hybrid path compares each candidate with the question using a local MiniLM model and adds a small bonus for a strong keyword match. It also looks one turn on either side of a strong match. A reply from the other speaker can borrow some of that score. The boost stops there.",
    },
    {
      kind: "p",
      text: "That matters when one person names the subject and the next person just says what to do. In a code review, the first message might name a failing migration. The next might say to roll it back after the export finishes. A search that returns only the first message leaves the next agent guessing about timing.",
    },
    {
      kind: "p",
      text: "Across the full set, switching from [lexical search](/vs#locomo/all/long/lexical/original/mem0) to hybrid raised coverage from 1,066 to 1,111. We changed both semantic scoring and the way neighboring replies contribute. This comparison cannot tell us how much of the gain came from either change alone.",
    },
    { kind: "h2", text: "When the ranking changes" },
    {
      kind: "p",
      text: "We kept each system's original order for the main comparison. In a separate experiment, we combined each system's ranking with the ranking from the same BGE embedding model. [With that extra step](/vs#locomo/all/long/hybrid/reranked/mem0), Mem0 led hybrid AgentMemory by 1,150 to 1,134 at 1,200 tokens. Hindsight jumped from 952 to 1,077. That reranking step ran outside all five systems.",
    },
    {
      kind: "p",
      text: "For a new agent, start with a few handoffs you can check by hand. Mark the exact messages the next agent needs. Run the search, trim the results to your real prompt budget and read what survived. A missing decision and a decision the model ignored call for different fixes.",
    },
    { kind: "h2", text: "What we measured" },
    {
      kind: "p",
      text: "We used 5,882 turns from ten conversations in the LoCoMo dataset.[^4] We excluded adversarial questions, four questions without evidence and five with turn IDs we could not resolve. We joined up to 100 results with line breaks, counted tokens with the Qwen3 tokenizer and normalized whitespace before matching. Identical text could satisfy multiple citations. No model generated or graded answers.[^1][^2]",
    },
    {
      kind: "p",
      text: "We ran AgentMemory development build `b1bf403b` and LangGraph InMemoryStore locally. We verified archived results for Mem0 with local Qdrant and inference off, Supermemory standalone with chunk search, and Hindsight with chunks only. The [run record](/comparison-runs.json) lists versions and disabled features. Hosted services may behave differently.",
    },
    {
      kind: "p",
      text: "We used these conversations during development and chose the featured settings after seeing the results. Questions within a conversation share context. We need fresh conversations to find out whether the 30-question lead holds up.",
    },
  ],
  reproduce: {
    intro: "Download the overlap file and run this command in the same directory with Node.js. It reconstructs the chart from aggregate counts. Each line gives the system name, then the number of hits at 1,200 tokens, 400 tokens and five results. This checks the arithmetic without rerunning the providers.",
    commands: `node <<'JS'
const run = require('./locomo-overlap-2026-12-12.json')
for (const name of run.systems) {
  const rows = run.patterns.filter(r => r.covered.includes(name))
  const sum = key => rows.reduce((n, r) => n + r[key], 0)
  console.log(name, sum('long'), sum('short'), sum('five'))
}
JS`,
    links: [
      { label: "Download the five-system overlap counts (JSON)", href: DATA },
      { label: "Explore the local comparisons", href: "/vs#locomo/all/long/hybrid/original/mem0" },
    ],
  },
  references: [
    { label: "LoCoMo dataset, conversation conv-43, session 15, turns D15:33 and D15:34", href: LOCOMO },
    { label: "Local retrieval scores, tokenizer, versions and scoring rules", href: RESULTS },
    { label: "Five-system overlap counts for all three cutoffs, December 12, 2026", href: DATA },
    { label: "Maharana et al., Evaluating Very Long-Term Conversational Memory of LLM Agents", href: "https://snap-research.github.io/locomo/" },
  ],
};
