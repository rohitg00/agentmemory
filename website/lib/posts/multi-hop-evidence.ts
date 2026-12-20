import type { Post } from "../research";
import { REPO_URL, SITE_URL } from "../site";
import run from "@/public/multi-hop-evidence.json";

const { n, budgets, readers } = run.primary;

export const MULTI_HOP_EVIDENCE: Post = {
  slug: "multi-hop-evidence",
  title: "What fits in 200 tokens of evidence?",
  dek: "AgentMemory fit every supporting sentence into 200 tokens for 369 of 450 HotpotQA questions. On 93 of those questions, both models still missed the answer.",
  date: "2026-12-14",
  order: 4,
  categories: ["benchmarks", "engineering"],
  author: "rohit-ghumare",
  tags: ["HotpotQA", "multi-hop retrieval", "evidence selection", "exact match"],
  brief: {
    action: "Keep the shortlist fixed. Check which supporting sentences survive the cutoff, then score the model’s answer separately.",
    limit: "This was an opt-in HotpotQA experiment. The 200 tokens cover the excerpts, headings and separators. The question and instructions cost extra.",
    reference: 3,
  },
  next: "retrieval-budgets",
  body: [
    {
      kind: "p",
      text: "Which of two writers was born first? Search can find both biographies and still leave a model guessing. Spend the last line of the excerpt on a book title and you may cut off the second birth date.",
    },
    {
      kind: "p",
      text: "We held the search results fixed and changed which sentences AgentMemory kept. Each version got the same five passages per question. We counted a success only when the excerpt included every sentence marked as evidence by HotpotQA. We used the Qwen3 0.6B tokenizer to count the evidence, including headings and separators. The question and instructions were extra.[^1]",
    },
    { kind: "h2", text: "Six more complete excerpts" },
    {
      kind: "p",
      text: "The revised selector gives more weight to the property the question asks about, keeps punctuation inside known titles and discounts repeated sources. At 200 tokens, it recovered 12 questions and lost six. At 128 tokens, the losses outnumbered the gains.[^2]",
    },
    {
      kind: "table",
      caption: `Complete evidence on ${n} questions. Gained and lost count questions that changed sides.`,
      head: ["Tokens", "Before", "After", "Gained", "Lost"],
      rows: budgets.map((b) => [b.tokens, b.before, b.after, b.gained, b.lost].map(String)),
    },
    {
      kind: "p",
      text: "Of the 81 incomplete excerpts at 200 tokens, 16 lacked a required sentence in the original five passages. That left 65 cases where we had the evidence and dropped some of it. Giving the selector 400 tokens restored complete evidence on 51 of the 81.",
    },
    { kind: "h2", text: "What the readers got right" },
    {
      kind: "p",
      text: "We gave both models the 200-token excerpts. We also changed the instructions for questions with “or” to ask the reader to compare the options and preserve names. We scored answers against the reference text after normalizing case, punctuation, articles and whitespace.[^3]",
    },
    {
      kind: "table",
      caption: `Exact answers out of ${n} with each change in isolation and together.`,
      head: ["Reader", "Before", "Selector only", "Instructions only", "Both"],
      rows: readers.map((r) => [r.name, r.before, r.selectionOnly, r.instructionsOnly, r.after].map(String)),
    },
    {
      kind: "p",
      text: "GPT gained one exact answer and Claude gained six. The paired 95% confidence intervals for both changes include zero. On 150 questions both readers missed the answer. In 93 of those cases the excerpt already included every supporting sentence. Adding more text alone may do little for these questions.",
    },
    { kind: "h2", text: "What a smaller model costs" },
    {
      kind: "p",
      text: "An evidence budget is only part of a prompt. The model also reads the question, instructions and chat template. We ran two Qwen3 models locally on an NVIDIA L4, with thinking disabled and a 64-token output limit. Both local models saw identical excerpts at each budget.[^3]",
    },
    {
      kind: "p",
      text: "With the full instructions at 200 tokens, Qwen3 0.6B matched only 16 answers. It answered yes or no on 446 of 450 questions, including 37 that began with “who”. We tried a shorter instruction after seeing those failures, so this is an exploratory comparison.",
    },
    {
      kind: "table",
      compact: true,
      caption: "Exact answers out of 450. Average input includes the question, evidence, short instruction and chat template.",
      head: ["Reader", "Tokens", "Full", "Short", "Avg. input"],
      rows: run.primary.localReaders.flatMap((r) => r.compact.map((b) => [
        r.name, String(b.tokens), String(r.standard.find((v) => v.tokens === b.tokens)!.correct),
        String(b.correct), String(Math.round(b.inputTokens / n)),
      ])),
    },
    {
      kind: "p",
      text: "With the shorter instruction, Qwen3 0.6B matched 118 answers at 200 tokens. Its best result came at 128 tokens, with 124 exact answers. At 400 tokens the selector found all the evidence more often, but the model gave only 101 exact answers.",
    },
    {
      kind: "p",
      text: "For Qwen3 1.7B, the 200-token setting gave the most exact answers with short instructions. Dropping to 128 saved about 72 input tokens per question and cost six exact answers across the sample. At 200, even the longest prompt plus the full answer allowance fit in 376 tokens.",
    },
    { kind: "p", text: "We kept the question and excerpt format fixed. The shorter system instruction was the same for every question." },
    { kind: "code", text: run.primary.shortInstruction },
    {
      kind: "p",
      text: "For a lower-cost API, an earlier test gives a useful tradeoff. On 200 different questions, doubling the evidence allowance from 200 to 400 tokens added five exact answers for GPT-4.1 mini. Claude Haiku answered eight fewer correctly. The larger budget also produced more incomplete Haiku answers. These tests used plain excerpts without headings, an earlier selector and a different instruction.[^4]",
    },
    {
      kind: "table",
      caption: "Earlier sample of 200. Incomplete replies count as misses. Estimated reader API cost in USD per 1,000 questions.",
      head: ["Reader", "Evidence", "Exact", "Incomplete", "API cost"],
      rows: run.earlier.readers.flatMap((r) => r.budgets.map((b) => [
        r.name, String(b.tokens), String(b.correct), String(b.incomplete), "$" + b.usdPerThousand.toFixed(2),
      ])),
    },
    { kind: "p", text: run.costBasis },
    { kind: "h2", text: "Two tokens at the start of a reply" },
    {
      kind: "p",
      text: "On the first 150 questions, removing just the yes/no guidance cut binary replies from 148 to two for Qwen3 0.6B. Exact answers barely moved, from four to seven. The short prompt got 36 right. Keeping that prompt and starting the assistant’s reply with “Answer:” raised the count to 55.",
    },
    {
      kind: "p",
      text: "We chose that prefix before testing 300 new questions. Both models read the same passages for all three formats at each budget. The prefix cost two extra input tokens. We scored the continuation exactly as generated, with the same normalization as before.",
    },
    {
      kind: "table",
      compact: true,
      caption: "Exact answers out of 300. Prefill uses the short instruction plus two input tokens.",
      head: ["Reader", "Tokens", "Full", "Short", "Prefill"],
      rows: run.localFollowUp.results.map((r) => [
        r.name, String(r.tokens), String(r.standard.correct), String(r.compact.correct), String(r.prefill.correct),
      ]),
    },
    {
      kind: "p",
      text: "At 200 tokens, Qwen3 1.7B gained 23 exact answers and lost seven when we added the prefix. With 128 tokens and the same prefix it got 148 right, just one fewer than at 200. Doubling the budget from 200 to 400 improved evidence coverage from 252 to 286 questions, yet the reader gave five fewer exact answers.",
    },
    { kind: "h2", text: "Where the comparison results split" },
    {
      kind: "p",
      text: "Only 97 of the 450 questions asked for a comparison. We added the next 160 comparisons to look more closely. On those additional questions, complete evidence fell from 148 to 146. GPT went from 111 to 116 correct and Claude went from 124 to 123.",
    },
    {
      kind: "p",
      text: "Across all 257 comparisons, Claude gained nine exact answers and lost nine. GPT gained five on balance. These questions overlap the original sample, so the two sets contain 610 distinct questions in total.",
    },
    {
      kind: "p",
      text: "This experiment used the opt-in passage evaluator. It leaves default memory search unchanged. [Explore the three budgets](/benchmarks#multi-hop) or see the [separate cross-tool tests](/vs) for runs with other memory providers.",
    },
  ],
  reproduce: {
    intro: "Start with zero-based rows 2200 through 2649 of the HotpotQA distractor validation split. Keep the shortlist identical across both revisions. The prefix test uses rows 3500 through 3799. The aggregate file includes paired gains and losses. Repeating the reader run requires model access.",
    links: [
      ...run.primary.localReaders.map((r) => ({
        label: r.name + " model revision", href: "https://huggingface.co/" + r.model + "/tree/" + r.revision,
      })),
      { label: "Previous selector", href: `${REPO_URL}/blob/${run.before}/eval/runner/multi-hop.ts` },
      { label: "Revised selector", href: `${REPO_URL}/blob/${run.after}/eval/runner/multi-hop.ts` },
      { label: "Local reader example", href: `${REPO_URL}/blob/4088b082d94f22162b8ecd4a599767646dcde83a/eval/README.md#prepare-evidence-for-a-short-answer-reader` },
      { label: "Passage evaluator instructions", href: `${REPO_URL}/blob/${run.after}/eval/README.md#prepare-evidence-for-a-short-answer-reader` },
    ],
  },
  references: [
    { label: "HotpotQA validation data", href: "https://huggingface.co/datasets/hotpotqa/hotpot_qa" },
    { label: "AgentMemory evidence coverage by token budget", href: SITE_URL + "/benchmarks#multi-hop" },
    { label: "Paired results, model IDs and revisions (JSON)", href: SITE_URL + "/multi-hop-evidence.json" },
    { label: "Selector used for the earlier API run", href: REPO_URL + "/blob/" + run.earlier.revision + "/eval/runner/multi-hop.ts" },
  ],
};
