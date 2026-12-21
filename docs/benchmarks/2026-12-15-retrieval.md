# AgentMemory ranked first in six local retrieval comparisons

On 15 December 2026, the AgentMemory 0.9.37 candidate had the highest evidence coverage at three cutoffs on both HotpotQA and LoCoMo. We compared it with archived local runs of Mem0, Supermemory Local, LangGraph, Hindsight and a SQLite FTS5 baseline. Each question was scored three ways. The six comparisons use two datasets.

At 400 tokens, AgentMemory retrieved every supporting sentence for **175 of 200 HotpotQA questions (87.5%)**. Mem0 covered 145 (72.5%). On LoCoMo, AgentMemory found all required turns for **978 of 1,531 questions (63.88%)**. Mem0 covered 914 (59.70%).

[Download counts and revisions](../../website/public/retrieval-0.9.37.json) · [Inspect archived configurations](../../website/public/comparison-runs.json) · [Explore the results](https://www.agent-memory.dev/benchmarks#retrieval)

## Which tool retrieved the most evidence?

| Tool | HotpotQA top 5 | 400 tokens | 1,200 tokens | LoCoMo top 5 | 400 tokens | 1,200 tokens |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **AgentMemory 0.9.37** | **94%** | **87.5%** | **96.5%** | **56.11%** | **63.88%** | **74%** |
| Mem0 | 85% | 72.5% | 96% | 53.69% | 59.7% | 70.61% |
| Supermemory Local | 76% | 66.5% | 91% | 44.42% | 55.52% | 67.6% |
| LangGraph | 79% | 69% | 94% | 43.83% | 54.41% | 68.91% |
| Hindsight | 61% | 39.5% | 91.5% | 22.86% | 36.25% | 62.18% |
| SQLite FTS5 | 73.5% | 55.5% | 91.5% | 42.78% | 50.16% | 61.33% |
| AgentMemory 0.9.36 | 71.5% | 59% | 90% | 49.51% | 57.54% | 69.63% |

## How large was the lead?

| Dataset | Cutoff | AgentMemory | Nearest peer | Difference |
| --- | --- | ---: | ---: | ---: |
| HotpotQA | First five results | 188/200 | Mem0 170/200 | +18 |
| HotpotQA | First 400 tokens | 175/200 | Mem0 145/200 | +30 |
| HotpotQA | First 1,200 tokens | 193/200 | Mem0 192/200 | +1 |
| LoCoMo | First five results | 859/1531 | Mem0 822/1531 | +37 |
| LoCoMo | First 400 tokens | 978/1531 | Mem0 914/1531 | +64 |
| LoCoMo | First 1,200 tokens | 1133/1531 | Mem0 1081/1531 | +52 |

The largest percentage point gain over the nearest peer was on HotpotQA at 400 tokens. At 1,200 tokens the difference narrowed to a single question. These are observed rankings on development samples. A one-question lead gives little reason to expect the order to hold on fresh data.

## What counted as a hit?

Every annotated supporting sentence or conversation turn had to appear in full in the retrieved text after whitespace normalization. Identical text can match more than one annotation. We kept each system’s original order. We checked the first five results and, separately, the first 400 and 1,200 tokens. The budget includes newline separators. We used the [Qwen3 tokenizer](https://huggingface.co/Qwen/Qwen3-0.6B/tree/c1899de289a04d12100db370d81485cdf75e47ca) without special tokens.

- **HotpotQA** used the first 200 distractor validation questions. Each search used only the supplied articles for that question, in passages of up to 900 UTF-16 code units.
- **LoCoMo** used 5,882 turns across ten conversations. Of 1,540 non-adversarial questions, four lacked evidence and five had unresolved turn IDs. The remaining 1,531 form the comparison set.

### Which builds and features were compared?

We reran [AgentMemory 6b6f8a00](https://github.com/rohitg00/agentmemory/commit/6b6f8a007f1cbc30c2b599c0214c3fe286fb2b01) and [0.9.36](https://github.com/rohitg00/agentmemory/releases/tag/v0.9.36) against the same inputs. For the other systems we used the original-order results from [12 December](../../website/public/comparison-runs.json). The benchmark checks the archive digest, scoring fingerprints and counts before displaying the rows together.

- Mem0 2.2.1 used local Qdrant and FastEmbed BM25 with inference disabled.
- Supermemory Local 0.0.9 used standalone chunk search with query rewriting and reranking disabled.
- LangGraph used InMemoryStore with BGE cosine retrieval.
- Hindsight API slim 1.3.2 used chunk retrieval with fact extraction and the cross-encoder disabled.
- SQLite FTS5 used Porter stemming and an OR query.

These samples informed development. The scores apply to these local configurations. They cannot establish a ranking for hosted products, other retrieval modes or generated answers. See [the earlier comparison](../../benchmark/COMPARISON.md) for other settings.

## Which other benchmarks have comparable tool scores?

The [eight-suite explorer](https://www.agent-memory.dev/benchmarks#suites) measures AgentMemory. LoCoMo is the one suite that also has a matched comparison above. HotpotQA is a separate dataset.

| Suite | What the current run can tell us |
| --- | --- |
| LoCoMo | The matched test compares local tools. The suite also compares AgentMemory retrieval methods on a different question set. |
| ATM-Bench, LongMemEval-S and DolphinBench | Retrieval quality within AgentMemory. The release check below also includes SQLite on LongMemEval-S. |
| PersonaMem | Answer accuracy with a local reader. |
| BEAM, MemoryAgentBench and EnterpriseRAG-Bench | Whether the pipelines process their inputs using simulated responses. These runs give no accuracy ranking. |

## How did retrieval change since 0.9.36?

This separate check asks whether all required **sources** appear among the top five. It uses whole sessions or articles. The HotpotQA article test uses rows 6,000 through 6,199. Its 188 hits happen to match the passage test above on different questions.

| Source retrieval | 0.9.36 | 0.9.37 candidate | SQLite FTS5 |
| --- | ---: | ---: | ---: |
| Coding Agent Life | 100.00% (15/15) | 100.00% (15/15) | 100.00% (15/15) |
| LoCoMo | 78.94% (1211/1534) | 80.77% (1239/1534) | 78.16% (1199/1534) |
| LoCoMo multi-hop | 31.32% (88/281) | 35.23% (99/281) | 32.74% (92/281) |
| HotpotQA · articles | 74.00% (148/200) | 94.00% (188/200) | 72.50% (145/200) |
| LongMemEval-S | 85.96% (404/470) | 87.02% (409/470) | 85.11% (400/470) |

LoCoMo multi-hop is a subset. Coding Agent Life is a small fixture with a three-way tie. The LongMemEval-S run scores the 470 answerable questions. [Earlier evaluation details](2026-10-28-retrieval-evaluation.md) describe a different build.

### What happens with 200 tokens?

We also compared the two AgentMemory builds using the same citation formatter. It charges for source IDs and offsets. The candidate covered **135/200** HotpotQA questions, up from **112/200**. This check isolates the retrieved inputs. The older release did not include the new formatter. At this budget we have no matched peer results. The [450-question reader study](2026-12-14-multi-hop-evidence.md) used a separate sample and protocol.

## Reproduce the comparison

Use a clean checkout of the [measured revision](https://github.com/rohitg00/agentmemory/tree/6b6f8a007f1cbc30c2b599c0214c3fe286fb2b01) with Git tags, Node.js 24 and a new output directory. Run from the repository root.

```bash
npm install --legacy-peer-deps --ignore-scripts --no-audit --no-fund
node --import tsx scripts/benchmark-ci.ts --full --out eval/reports/retrieval-0937
```

The first run downloads pinned datasets and the tokenizer. It needs no paid model API. Compare `summary.md` with the tables above. Inspect `passages.json` for question-level outcomes and `comparison-runs.json` for the frozen peer results. The command reruns both AgentMemory revisions and the source-level SQLite control. It reads the other comparison results from the archive.
