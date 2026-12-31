# Architecture and retrieval

[AgentMemory](../README.md) · [Documentation](https://www.agent-memory.dev/docs)

Several clients can share the same local server. The file store and keyword index work without a model provider.

AgentMemory runs its memory functions in a TypeScript worker on Node.js. [Python, Go and Rust workers](../examples/workers/) can save a decision with `mem::remember` and find it later with `mem::smart-search`.

<p align="center">
  <img src="../assets/diagrams/stack.svg" alt="agentmemory as layers: your agents, hooks, MCP and REST, the agentmemory server, four memory tiers, three recall streams, and the file state store on your machine." width="80%" />
</p>

## Data storage

Memories stay outside your repository by default:

| Platform | Data directory |
|---|---|
| macOS | `~/Library/Application Support/agentmemory` |
| Linux | `$XDG_DATA_HOME/agentmemory` or `~/.local/share/agentmemory` |
| Windows | `%APPDATA%\agentmemory` |

For instance 0, an existing `./data/state_store.db` is reused only while the platform directory holds no sessions or memories. Once it does, the platform directory is used and the CLI warns at startup. Choose another directory with `--data-dir <path>` or `AGENTMEMORY_DATA_DIR`. Keep the same directory when restarting or upgrading.

```bash
agentmemory --data-dir ~/.agentmemory-projects/main
agentmemory --instance 1
```

`--instance 1` uses an `instance-1` subdirectory, API port `3211` and viewer port `3213`. See [storage and backups](reliability/state-storage.md) for Redis and backend migration.

## Memory pipeline

Capture hooks write supported events. Agents can recall a passage within a [token budget](recall.md#budgeted-recall) and request the source when they need more context.

<p align="center">
  <img src="../assets/diagrams/pipeline.svg" alt="Memory pipeline: PostToolUse captures, filters, stores, compresses and indexes each tool call. Stop and SessionEnd write summaries. SessionStart builds a profile, runs hybrid search within a token budget and can inject context." width="100%" />
</p>

```text
PostToolUse hook fires
  -> Stable event ID and privacy filtering (strip secrets, API keys)
  -> Capture inbox in the state store; local spool when unavailable
  -> Build and store a searchable synthetic observation
  -> Index in BM25, plus vectors when an embedding provider is active
  -> Optional LLM compression of retained source
     (requires a provider + AGENTMEMORY_AUTO_COMPRESS=true; empty source is skipped)

Stop / SessionEnd hook fires
  -> Incremental summary when new observations are available
  -> Graph extraction unless AGENTMEMORY_GRAPH_AUTO_EXTRACT=false
  -> Slot reflection (if AGENTMEMORY_SLOTS=true and AGENTMEMORY_REFLECT=true)

SessionStart hook fires
  -> Load project profile (top concepts, files, patterns)
  -> Gather lessons, recent summaries or important observations, and pinned slots if enabled
  -> Token budget (default: 2000 tokens)
  -> Inject context when enabled by the integration
```

<a id="consolidation"></a>
## 4-Tier Memory Consolidation

Automatic consolidation follows the configured LLM provider by default. Set `CONSOLIDATION_ENABLED=false` to disable it, then restart. Check the viewer’s **Health** tab to see which stages have enough evidence to run. Keyless capture and explicit saves work independently.

| Tier | What | Analogy |
|------|------|---------|
| **Working** | Raw observations from tool use | Short-term memory |
| **Episodic** | Compressed session summaries | "What happened" |
| **Semantic** | Extracted facts and patterns | "What I know" |
| **Procedural** | Workflows and decision patterns | "How to do it" |

Memories decay over time (Ebbinghaus curve). Frequently accessed memories strengthen. Stale memories auto-evict. Auto-forget checks contradictions only between memories with the same agent scope, excluding pairs with different explicit projects; an unscoped project can still be compared with a scoped one.

## Knowledge graph

AgentMemory derives entities and relationships from observations using local rules. To add model-based extraction, choose an [LLM provider](configuration.md#llm-providers), set `GRAPH_EXTRACTION_ENABLED=true` and restart the daemon. The **Graph** tab lets you inspect an entity and follow its links back to source observations.

From 0.9.41, set `AGENTMEMORY_GRAPH_SCOPE=project` to keep each project's graph separate. You can [diagnose incomplete records](reliability/graph-index-migration.md#find-incomplete-records) with `agentmemory graph-index incomplete`.

Large file-backed stores can rewrite whole node and edge files after a small change. To defer these writes, set `AGENTMEMORY_GRAPH_AUTO_EXTRACT=false` and restart the daemon. Session summaries and observation capture continue. Existing graph data stays searchable, but new observations wait for a build. This setting also skips automatic model calls for graph extraction.

Run `POST /agentmemory/graph/build` during maintenance to process pending observations. Repeat successful calls while `truncated` is true. Pass back the returned `cursor` when present. If the first session used the entire budget, repeat the request without a cursor. Check `busySessions` and `failedBatches` before assuming the build caught up. Manual builds and `POST /agentmemory/graph/extract` can still rewrite large files. Remove the setting and restart to resume automatic extraction on subsequent session ends.

If an older graph is missing from search, check `agentmemory graph-index status`. Review the [migration guide](reliability/graph-index-migration.md) before starting a scan. See [graph search limits](graph-search.md) for partial results and freshness.

## What Gets Captured

The table below describes the Claude Code hook surface. Other integrations capture the events their host provides; see the individual setup guides. Automatic context injection through the shared hooks is opt-in with `AGENTMEMORY_INJECT_CONTEXT=true` in the host agent's environment.

| Hook | Captures |
|------|----------|
| `SessionStart` | Project path, session ID |
| `UserPromptSubmit` | User prompts (privacy-filtered) |
| `PreToolUse` | Requests context for supported file operations when injection is enabled |
| `PostToolUse` | Tool name, input, output |
| `PostToolUseFailure` | Error context |
| `PreCompact` | Requests context before compaction when injection is enabled |
| `SubagentStart` / `SubagentStop` | Subagent lifecycle |
| `Notification` | Permission prompts |
| `TaskCompleted` | Task ID, subject, description and team metadata |
| `Stop` | Assistant's final reply of each turn (privacy-filtered) |
| `SessionEnd` | Session complete marker |

## Key Capabilities

| Capability | Description |
|---|---|
| **Automatic capture** | Supported session and tool events recorded by native integrations |
| **Semantic search** | BM25 + vector + knowledge graph with RRF fusion |
| **Memory evolution** | Versioning, supersession, relationship graphs |
| **Recall hygiene** | Superseded memory versions leave the search indexes; the version chain in KV keeps full history |
| **Near-duplicate hints** | Saves report an advisory `similarTo` match when new content closely resembles an existing memory |
| **Per-agent scoping** | `agentId` threads through save and recall across REST, MCP, and the search index, in shared or isolated mode |
| **Write-time provenance** | Every observation and memory carries an immutable origin channel (user, agent, tool, import, or shared) stamped at capture, save, and import |
| **Auto-forgetting** | TTL expiry, contradiction detection, importance eviction |
| **Privacy first** | API keys, secrets, `<private>` tags stripped before storage |
| **Self-healing** | Circuit breaker, provider fallback chain, health monitoring |
| **Claude bridge** | Read MEMORY.md and export project memories without replacing existing files |
| **Knowledge graph** | Entity extraction + BFS traversal |
| **Team memory** | [Workspace token grants](workspaces.md) separate personal records from team records and scheduled jobs |
| **Citation provenance** | Trace any memory back to source observations |
| **Git snapshots** | Version, rollback, and diff memory state |

The Claude bridge is opt-in: set `CLAUDE_MEMORY_BRIDGE=true` and `CLAUDE_PROJECT_PATH` to your project directory, then restart agentmemory. `memory_claude_bridge_sync` exports only the latest memories scoped to that project, excluding unscoped memories. The read direction continues to read existing `MEMORY.md` content.

Export creates `MEMORY.md` only when it is absent. Existing files are preserved, including previous generated exports and edits made by you or Claude Code. Identical content returns `changed: false`; different content returns an error. To regenerate deliberately, move the existing file to a backup location (or remove it if no longer needed), then run the tool again. See the bridge settings in [`.env.example`](../.env.example).

## Search

Triple-stream retrieval combining three signals:

| Stream | What it does | When |
|---|---|---|
| **BM25** | Stemmed keyword matching with synonym expansion | Always on |
| **Vector** | Cosine similarity over dense embeddings | Embedding provider configured |
| **Graph** | Knowledge graph traversal via entity matching or expansion from vector hits | A usable graph index exists and graph weight is nonzero |

Fused with Reciprocal Rank Fusion (RRF, k=60). Ranking initially prefers up to 3 observations per session, then backfills from the remaining results; saved memories are exempt.

`mem::search` (behind `memory_recall`) and `smart-search` both use the hybrid ranker. Without embeddings they can still fuse BM25 with structural graph matches; when neither optional stream contributes, results come from BM25. Lesson recall runs on a dedicated in-memory BM25 index instead of scanning the whole corpus per query. Superseded memory versions are excluded from recall; the version chain keeps their history.

For [budgeted recall](recall.md#budgeted-recall), set `targetLayer` to `memory` for saved decisions or `observation` for captured activity. Request `format: "narrative"` with a `token_budget` to read matching passages. Check `content_truncated` and `excluded_by_budget` before drawing conclusions. [Expand the source](recall.md#recover-full-content) with the same project and agent filters.

Filtered `memory_recall` expands its ranked candidate window until it fills the requested result limit, exhausts the candidate source, or reaches 1,000 candidates. This bound limits work for queries with many unrelated matches. Results can contain fewer items when qualifying records rank below that budget.

The vector index checkpoints to buckets. A fresh index schedules its first checkpoint within five seconds of vector work; later checkpoints use `AGENTMEMORY_INDEX_SAVE_INTERVAL_MS` (10 minutes by default). Startup can replay persisted pending vector changes without calling the embedding provider. Checkpoints clear the log entries they cover; both checkpoints and pending entries are still subject to the state backend's persistence window. For older documents without vectors, `AGENTMEMORY_VECTOR_BACKFILL=all` opts into a bounded backfill at startup, capped by `AGENTMEMORY_VECTOR_BACKFILL_MAX` (500). Keep the opt-in set across restarts to process more documents. See [source and vector recovery](reliability/source-and-vector-recovery.md). `/agentmemory/status` and the viewer show the pending log size and the backfill state.

BM25 tokenizes Greek, Cyrillic, Hebrew, Arabic, and accented Latin out of the box. For Chinese / Japanese / Korean memories, install the optional segmenters (`npm install @node-rs/jieba tiny-segmenter`) to split CJK runs into word-level tokens; without them, agentmemory soft-falls to whole-run tokenization and prints a one-time hint on stderr.

## Embedding providers

Vector embeddings are disabled by default. To opt into free on-device semantic embeddings, add this to `~/.agentmemory/.env` and restart agentmemory:

```env
EMBEDDING_PROVIDER=local
```

The normal npm install includes the optional `@huggingface/transformers` runtime. The first embedding request downloads `Xenova/all-MiniLM-L6-v2`, so it needs network access and can take longer; subsequent inference runs on-device. Remote embedding providers run only when `EMBEDDING_PROVIDER` names one of them (`gemini`, `openai`, `voyage`, `cohere`, `openrouter`) and its key is set. A key on its own never turns on remote embeddings.

| Provider | Model | Cost | Notes |
|---|---|---|---|
| **Local (recommended opt-in)** | `all-MiniLM-L6-v2` | Free | On-device after the first model download |
| Gemini | `gemini-embedding-001` or `gemini-embedding-2` | Free tier | Defaults to 768 dimensions for 001 and 3072 for Embedding 2 |
| OpenAI | `text-embedding-3-small` | [Provider pricing](https://openai.com/api/pricing/) | Remote embeddings |
| Voyage AI | `voyage-code-3` | Paid | Optimized for code |
| Cohere | `embed-english-v3.0` | Free trial | General purpose |
| OpenRouter | `openai/text-embedding-3-small` | Varies | Override with `OPENROUTER_EMBEDDING_MODEL` |

With `EMBEDDING_PROVIDER=gemini` and `GEMINI_API_KEY` set, AgentMemory keeps using `gemini-embedding-001` by default. Set `GEMINI_EMBEDDING_MODEL=gemini-embedding-2` to switch models. Both accept `GEMINI_EMBEDDING_DIMENSIONS` from 128 to 3072. [Gemini embedding models](https://ai.google.dev/gemini-api/docs/embeddings) use different vector spaces. Re-embed all existing records when changing models, even if the width stays the same.
