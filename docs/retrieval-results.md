# Archived retrieval studies and comparisons

[AgentMemory](../README.md) · [Documentation](https://www.agent-memory.dev/docs)

See the [benchmark guide](benchmarks/README.md) for the latest reports and reproduction steps. The studies below describe the builds and samples tested on their respective dates.

## Which agent memory tools retrieved the most evidence?

In the December 15, 2026 local comparison, the **0.9.37 candidate** ranked first at all three cutoffs on both datasets. At 400 tokens it covered 30 more HotpotQA questions and 64 more LoCoMo questions than Mem0. At 1,200 tokens the HotpotQA lead narrowed to one question.

| Tool | HotpotQA top 5 | 400 tokens | 1,200 tokens | LoCoMo top 5 | 400 tokens | 1,200 tokens |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **AgentMemory 0.9.37** | **94%** | **87.5%** | **96.5%** | **56.11%** | **63.88%** | **74%** |
| Mem0 | 85% | 72.5% | 96% | 53.69% | 59.7% | 70.61% |
| Supermemory Local | 76% | 66.5% | 91% | 44.42% | 55.52% | 67.6% |
| LangGraph | 79% | 69% | 94% | 43.83% | 54.41% | 68.91% |
| Hindsight | 61% | 39.5% | 91.5% | 22.86% | 36.25% | 62.18% |
| SQLite FTS5 | 73.5% | 55.5% | 91.5% | 42.78% | 50.16% | 61.33% |
| AgentMemory 0.9.36 | 71.5% | 59% | 90% | 49.51% | 57.54% | 69.63% |

Each score counts questions with every required sentence or conversation turn in the retrieved text. We reran the 0.9.37 candidate and 0.9.36 on 15 December 2026. The other rows come from archived local runs on 12 December. These samples informed development. The comparison measures retrieval only.

[Counts, configurations and limitations](benchmarks/2026-12-15-retrieval.md) · [Download the data](../website/public/retrieval-0.9.37.json) · [Explore all eight suites](https://www.agent-memory.dev/benchmarks#suites) · [Reproduce the evaluations](benchmarks/README.md)

## HotpotQA with 200 tokens of evidence

For each of 450 questions, two versions of AgentMemory chose sentences from the same five passages. This opt-in evaluation measured sentence selection and reader instructions. It used the same search results for both versions.

| HotpotQA, 450 questions | Previous | Revised |
|---|---:|---:|
| Every supporting sentence included | 363 (80.7%) | **369 (82.0%)** |
| GPT-6.3 Astra exact match | 277 (61.6%) | 278 (61.8%) |
| Claude Fable 5.2 exact match | 286 (63.6%) | 292 (64.9%) |

Both readers missed 93 questions even when the excerpts included every supporting sentence. [Compare token budgets](https://www.agent-memory.dev/benchmarks#multi-hop) or [see the methods, gains and regressions](benchmarks/2026-12-14-multi-hop-evidence.md).

## Smaller readers and API costs

With short instructions, **Qwen3 1.7B** matched 204 of 450 answers at 128 evidence tokens, 210 at 200 and 205 at 400. The 200-token setting needed at most 376 tokens including instructions, question and a 64-token answer allowance. [Compare both local models and prompts](benchmarks/2026-12-14-multi-hop-evidence.md#small-local-readers).

On a [separate 200-question sample](benchmarks/2026-12-14-multi-hop-evidence.md#earlier-budget-test-on-200-different-questions), GPT-4.1 mini matched 121 answers at 128 tokens and 122 at 200. Estimated reader API cost rose from $0.09 to $0.12 per 1,000 questions at the rates used for the run. [Check the cost assumptions](benchmarks/2026-12-14-multi-hop-evidence.md#estimated-api-cost-per-1000-questions).

## Earlier LongMemEval-S comparison with grep

| LongMemEval-S, top 5 distinct sessions | AgentMemory BM25 | grep baseline |
|---|---:|---:|
| Every required source found (strict recall-all@5) | **84.7%** (398/470) | 72.1% (339/470) |
| At least one relevant source found (any-hit@5) | **96.2%** (452/470) | 88.7% (417/470) |

AgentMemory found every required source **12.6 percentage points more often** than grep on the same inputs, without an embedding model or paid API. On 28 October 2026, both adapters completed all 500 questions. Retrieval scoring covered the 470 answerable questions.

This component test measures retrieval from supplied sessions. Full-system answer quality, hybrid retrieval and competitor rankings require separate evaluations. [Read the complete results, including the smaller coding fixture, limitations and reproduction steps](benchmarks/2026-10-28-retrieval-evaluation.md).

## Choosing a memory system

**AgentMemory is built for the coding workflow you already have.** Capture supported agent activity automatically, share project history across tools, retrieve scoped memories, and inspect the original sources in a local viewer. Lessons, actions, versioned memories and import/export ship in the Apache-2.0 project; keyword recall needs no account or model API key.

Choose by workload and deployment. Other products also offer local deployment or agent plugins, so those alone are not useful differentiators.

| Project | Best starting point for |
|---|---|
| **AgentMemory** | Shared local memory for existing coding agents, automatic capture, scoped recall and a live viewer |
| [Mem0](https://docs.mem0.ai/introduction) | Memory APIs, hosted or self-hosted, with SDKs and agent plugins |
| [Supermemory](https://supermemory.ai/docs/self-hosting/overview) | Memory and document context through a hosted API or local server |
| [Hindsight](https://hindsight.ai/oss) | Retaining and reflecting on past experiences in a memory bank |
| [LangGraph Store](https://docs.langchain.com/oss/python/langgraph/stores) | Sharing application data across graph threads |
| [Zep / Graphiti](https://github.com/getzep/graphiti) | Enterprise context and temporal knowledge graphs |
| [Letta](https://docs.letta.com/) | Building stateful agents with their own managed memory |
| [Cognee](https://github.com/topoteretes/cognee) | Turning documents, code and conversations into searchable knowledge |
| [claude-mem](https://github.com/thedotmack/claude-mem) | Capturing and summarizing coding sessions across supported agents |

[Compare measured evidence coverage](https://www.agent-memory.dev/vs) on the same questions, then check the [test setup and limitations](benchmarks/README.md). The [comparison guide](../benchmark/COMPARISON.md) separates retrieval measurements from deployment and integration choices.

## vs built-in agent memory

Agent instructions and memory files remain useful for stable project guidance. AgentMemory adds searchable session history, source-linked memories and coordination across connected agents.

| | Built-in (CLAUDE.md) | agentmemory |
|---|---|---|
| Upkeep | Manually curated instructions | Indexed session history and memories |
| Search | Loads everything into context | BM25 + vector + graph (top-K only) |
| Context budget | Depends on the files included | Configurable recall budget with source expansion |
| Cross-agent | Per-agent files | MCP + REST (any agent) |
| Coordination | Depends on the agent | Leases, signals, actions, routines |
| Observability | Read files manually | Real-time viewer on :3113 |
