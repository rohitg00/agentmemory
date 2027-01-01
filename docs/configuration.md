# Configure AgentMemory

[AgentMemory](../README.md) · [Documentation](https://www.agent-memory.dev/docs)

The default setup saves memories and runs keyword search locally. Start with the [configuration file](#config-file) to change providers, storage and retention. See [embedding providers](architecture.md#embedding-providers) to enable semantic search separately.

## LLM Providers

agentmemory sends session content to an LLM only after you select a provider with `AGENTMEMORY_LLM_PROVIDER`, or turn on the Claude Agent SDK fallback with `AGENTMEMORY_ALLOW_AGENT_SDK=true`. A key that exists in your environment for another tool is never enough. A selected provider makes LLM-backed operations available (session summaries, consolidation, reflection), but it does not enable LLM-written observation compression on its own. That path also requires `AGENTMEMORY_AUTO_COMPRESS=true`.

| Provider | Config | Notes |
|----------|--------|-------|
| **No-op (default)** | No config needed | LLM-backed compress/summarize is disabled. Synthetic compression and BM25 recall still work. See `AGENTMEMORY_ALLOW_AGENT_SDK` below if you used to rely on the Claude-subscription fallback. |
| Anthropic API | `AGENTMEMORY_LLM_PROVIDER=anthropic` + `ANTHROPIC_API_KEY` | Per-token billing |
| MiniMax | `AGENTMEMORY_LLM_PROVIDER=minimax` + `MINIMAX_API_KEY` | Anthropic-compatible |
| Gemini | `AGENTMEMORY_LLM_PROVIDER=gemini` + `GEMINI_API_KEY` or `GOOGLE_API_KEY` | Gemini embeddings require `EMBEDDING_PROVIDER=gemini` and `GEMINI_API_KEY` |
| OpenRouter | `AGENTMEMORY_LLM_PROVIDER=openrouter` + `OPENROUTER_API_KEY` | Any model |
| OpenAI API | `AGENTMEMORY_LLM_PROVIDER=openai` + `OPENAI_API_KEY` | Default `gpt-5.6-luna`, override with `OPENAI_MODEL` |
| **Local (Ollama / LM Studio / vLLM / llama.cpp)** | `AGENTMEMORY_LLM_PROVIDER=openai` + `OPENAI_API_KEY=local` + `OPENAI_BASE_URL=http://localhost:11434/v1` (Ollama) or `http://localhost:1234/v1` (LM Studio) + `OPENAI_MODEL=<your model>` | Anything OpenAI-API-compatible. Zero cost, runs on your hardware. See [Local models](#local-models-ollama--lm-studio--vllm) below. |
| Claude subscription fallback | `AGENTMEMORY_ALLOW_AGENT_SDK=true` | Opt-in only. Spawns `@anthropic-ai/claude-agent-sdk` sessions; it used to cause unbounded Stop-hook recursion, so it is no longer the default. If an LLM provider key is also present and `AGENTMEMORY_LLM_PROVIDER` is unset, agentmemory does not pick either one and runs zero-LLM until you add `AGENTMEMORY_LLM_PROVIDER=<provider>` or `AGENTMEMORY_LLM_PROVIDER=agent-sdk`. A key claimed by `EMBEDDING_PROVIDER` does not count. |

OpenRouter reasoning models can spend the whole `MAX_TOKENS` budget thinking and return a blank or cut-off answer. When that happens on OpenRouter, agentmemory retries once with `max(4096, 2 × MAX_TOKENS)` tokens, capped at 16384. The retry has to finish inside the same `AGENTMEMORY_LLM_TIMEOUT_MS` budget and at least 2 s before the caller's own timeout (compression, summary, reflection or consolidation), and is skipped when less than 1 s of that is left. A blank answer is not retried when another provider from `FALLBACK_PROVIDERS` comes next; that provider gets the time instead. The retry answer is used when it finished normally, or was cut off but is at least as long as the first one. Otherwise (blank, shorter and cut off, stopped for another reason such as a content filter, failed or out of time) the first partial answer is used, as before. The retry is billed like any other completion. Set `OPENROUTER_RETRY_INCOMPLETE=false` to turn it off, and `OPENROUTER_REASONING_EFFORT=low` (or `none`, `minimal`, `medium`, `high`, `xhigh`, `max`) to send OpenRouter's `reasoning.effort` so less of the budget goes to reasoning. Gemini does not get either.

If your OpenRouter model returns the requested XML in `reasoning` or `reasoning_content` with blank `content`, set `OPENROUTER_INCLUDE_REASONING=true`. Regular answer text takes priority. AgentMemory checks standalone observations and session summaries after privacy filtering. Workflow summaries keep their own format and retry behavior. If the document fails validation, the next configured provider gets a chance. With no provider left, the normal correction step can retry without seeing the rejected draft.

Truncated replies, refusals and free-form reasoning are ineligible for recovery. Set the option to `false` to ask OpenRouter to exclude reasoning, or leave it unset for the provider default. Gemini ignores this setting.

## Local models (Ollama / LM Studio / vLLM)

agentmemory talks to any OpenAI-API-compatible server, so anything that exposes `/v1/chat/completions` works without code changes. No paid keys, no cloud, no rate limits; runs entirely on your hardware.

**Ollama** (default port `11434`):

```bash
ollama pull qwen3:8b   # or qwen3:4b, gpt-oss:20b, qwen3-coder:30b, etc.
ollama serve
```

```env
# ~/.agentmemory/.env
AGENTMEMORY_LLM_PROVIDER=openai
OPENAI_API_KEY=ollama                          # any non-empty string; Ollama ignores it
OPENAI_BASE_URL=http://localhost:11434/v1
OPENAI_MODEL=qwen3:8b
```

**LM Studio** (default port `1234`):

Open LM Studio → Local Server tab → Start Server. Pick any chat model from the picker (Qwen 3, gpt-oss, DeepSeek R1, etc.).

```env
# ~/.agentmemory/.env
AGENTMEMORY_LLM_PROVIDER=openai
OPENAI_API_KEY=lmstudio                        # any non-empty string; LM Studio ignores it
OPENAI_BASE_URL=http://localhost:1234/v1
OPENAI_MODEL=qwen3-8b                          # match the model name from LM Studio
```

**vLLM / llama.cpp / Text Generation Inference**: same shape. Point `OPENAI_BASE_URL` at whatever URL your server exposes and set `OPENAI_MODEL` to a name your server will accept.

**Model picks for memory work**: compression and summarization are short tasks (<2K tokens in, <500 tokens out) where a 7B instruct model is plenty. Recommendations:

| Model | Size | Why |
|-------|------|-----|
| `qwen3:8b` | ~5.2 GB | Balanced default on a 16 GB machine; strong at extraction and tool-shaped text |
| `qwen3:4b` | ~2.6 GB | Smallest sane option; fine for compression, weaker for graph extraction |
| `qwen3-coder:30b` | ~19 GB | Best local pick for code-shaped sessions (30B MoE, 3.3B active) on 24-32 GB hardware |
| `gpt-oss:20b` | ~14 GB | Strong general model that fits 16 GB RAM |
| `deepseek-r1:8b` | ~5.2 GB | Reasoning distill; slower but cleaner extractions |

Qwen 3 models think by default and can burn the whole token budget on reasoning before any output. Set `AGENTMEMORY_LLM_NOTHINK=1` to append `/no_think` to graph-extraction prompts, and raise `MAX_TOKENS` (16384 works) if extractions come back empty.

Reasoning-class models (`o1`-style with `<think>` blocks) can return empty `content` with a `reasoning` field your local server may not surface. If extractions come back blank, switch to a non-reasoning model first. The `OPENAI_REASONING_EFFORT=none` env can also disable thinking on Ollama Cloud thinking models that mirror the OpenAI reasoning schema.

Local embeddings ship as an optional dependency but are not enabled by default. Set `EMBEDDING_PROVIDER=local` to opt into `Xenova/all-MiniLM-L6-v2` (384-dim). The first embedding request downloads the model; inference is on-device afterward. Vectors stay disabled unless a local provider or a remote provider with its key is configured.

## Cost-aware model selection

Start keyless for capture and keyword recall. Enable `EMBEDDING_PROVIDER=local` for on-device semantic search after the initial model download. LLM-written compression requires a provider and `AGENTMEMORY_AUTO_COMPRESS=true`; it can make a request for each captured observation, so check your provider's current pricing before enabling it.

The viewer and `agentmemory status` show the active providers. Local OpenAI-compatible servers work with the same configuration shape as hosted providers.

To delay background model calls until off-peak hours, set `AGENTMEMORY_MAINTENANCE_WINDOWS=01:00-07:00` and `AGENTMEMORY_MAINTENANCE_TIMEZONE=Europe/Moscow` in the server environment and restart. Capture and search continue throughout the day. The [background maintenance guide](maintenance.md) covers daily and monthly token thresholds, local provider availability and retries in **Health → Background maintenance**.

## Multi-agent memory (`AGENT_ID` + `AGENTMEMORY_AGENT_SCOPE`)

In multi-agent setups where several roles share one agentmemory server (architect / developer / reviewer / researcher / support-agent), `AGENT_ID` tags every write with the role that made it. `AGENTMEMORY_AGENT_SCOPE` controls whether recall filters by that tag.

```env
TEAM_ID=company
USER_ID=engineering-team
AGENT_ID=architect
AGENTMEMORY_AGENT_SCOPE=isolated  # optional; default "shared"
```

Two modes:

| Mode | Tag writes | Filter recall | When to use |
|------|------------|---------------|-------------|
| `shared` (default) | yes | no | Cross-agent context with audit trail. Architect can see what developer noted, but every row records who said it. |
| `isolated` | yes | yes | Default to the configured agent’s records. Explicit request filters can override this default. |

What gets tagged when `AGENT_ID` is set: `Session.agentId`, `RawObservation.agentId`, `CompressedObservation.agentId`, `Memory.agentId`. The role flows from `api::session::start` → `mem::observe` → `mem::compress` → KV.

`GET /agentmemory/sessions` also filters by time with `startedAfter`, `startedBefore`, `endedAfter` and `endedBefore` (ISO 8601, for example `2026-10-09` or `2026-10-09T12:00:00Z`; a value without a zone is read as UTC, and a `+` in an offset must be URL-encoded as `%2B`; after is inclusive, before is exclusive). Sessions with no value for the filtered field are excluded, and an invalid timestamp returns 400.

Pass `agentId` in the JSON body for `/agentmemory/search` and `/agentmemory/smart-search`, or as a query parameter on the sessions, memories and observations lists. A caller can select another agent or use `*` to read across agents. On `/memories`, `includeOrphans=true` includes older untagged records. Use [workspace credentials](mcp.md#workspaces) when clients need different permissions.

Per-call override: `POST /agentmemory/session/start`, `POST /agentmemory/observe` and `POST /agentmemory/remember` accept an `agentId` in the request body that takes precedence over `AGENT_ID`. This is useful for runtimes routing many roles through one server process. Capture hooks send the `AGENT_ID` of the machine they run on, so agents that share a remote server keep their own identity. The MCP `memory_save` tool exposes the same `agentId` field, the standalone stdio server forwards both `agentId` and `project`, and saved memories carry `agentId` into the search index, so agent-scoped search covers memories as well as observations.

In shared mode, a call without an explicit agent or default `AGENT_ID` can use unscoped records. In isolated mode, search requires an explicit agent filter or a configured default.

## Ports

The API and viewer bind to loopback by default.

| Port | Purpose | Env override |
|---|---|---|
| `3111` | REST API, MCP HTTP and live viewer events | `III_REST_PORT` |
| `3113` | Viewer UI | `III_VIEWER_PORT` |

`--port <N>` sets the REST port and defaults the viewer to `N+2`. Use `--instance N` for a separate runtime. Internal runtime listeners must remain private; see the [deployment guide](../deploy/README.md) before exposing the service remotely.

## Storage backend: file (default) vs Redis

The default file store needs no separate database service. Redis is optional with `AGENTMEMORY_STATE_BACKEND=redis` and `AGENTMEMORY_REDIS_URL`. Changing backends does not copy existing memories. Follow the [storage and backup guide](reliability/state-storage.md) for persistence settings, Redis limitations and authenticated export/import.

## Config File

Put agentmemory runtime configuration in `~/.agentmemory/.env` instead of exporting variables in every shell. If the viewer shows a setup hint like `export ANTHROPIC_API_KEY=...`, copy it into this file as `ANTHROPIC_API_KEY=...` without the `export` prefix, add `AGENTMEMORY_LLM_PROVIDER=anthropic` to select it, then restart agentmemory. Set `AGENTMEMORY_ENV_FILE` to use another env-file path.

Process environment variables take precedence over values in the file. Restart the server after changing its configuration.

On Windows, the same file lives at `%USERPROFILE%\.agentmemory\.env`:

```powershell
New-Item -ItemType Directory -Force $HOME\.agentmemory
notepad $HOME\.agentmemory\.env
```

To test with a Claude Code Pro/Max subscription instead of an API key, opt in explicitly:

```env
AGENTMEMORY_ALLOW_AGENT_SDK=true
AGENTMEMORY_LLM_PROVIDER=agent-sdk
AGENTMEMORY_AUTO_COMPRESS=true
```

LLM-written observation compression requires an active LLM provider (including this explicit subscription fallback) and `AGENTMEMORY_AUTO_COMPRESS=true`. A provider by itself leaves the default synthetic compression path in place.

Consolidation defaults to on when an LLM provider or the Agent SDK fallback is active. Set `CONSOLIDATION_ENABLED=false` to disable consolidation; other LLM operations can still run while a provider is active. Graph extraction has a separate flag:

```env
GRAPH_EXTRACTION_ENABLED=true
# CONSOLIDATION_ENABLED=false   # opt out of auto-consolidation
```

## Environment Variables

Common options for `~/.agentmemory/.env`:

```env
# Semantic recall on your machine, after the first model download
EMBEDDING_PROVIDER=local

# Optional outside LLM for summaries and consolidation. A key alone does nothing;
# this line selects the provider whose key agentmemory may use.
# AGENTMEMORY_LLM_PROVIDER=anthropic

# Optional LLM-written compression; also requires an active LLM provider
# AGENTMEMORY_AUTO_COMPRESS=true

# Show only the essential MCP tools
# AGENTMEMORY_TOOLS=core

# Search tuning
# BM25_WEIGHT=0.4
# VECTOR_WEIGHT=0.6
# RERANK_ENABLED=false
# RERANK_BASE_URL=http://localhost:4000
# Optional rerank bearer credential. Leave commented out when unauthenticated.
# RERANK_API_KEY="your-reranker-key"  # sent only over HTTPS or loopback HTTP
# RERANK_MODEL=bge-reranker-v2-m3
# RERANK_TIMEOUT_MS=30000  # max 170000 ms; invalid or higher values use default

# Disable scheduled auto-forget and lesson/insight decay
# AUTO_FORGET_ENABLED=false
# AUTO_FORGET_INTERVAL_MS=3600000 (60000–2147483647 ms; invalid values use 3600000)
# LESSON_DECAY_ENABLED=false
# INSIGHT_DECAY_ENABLED=false
```

Set `AGENTMEMORY_INJECT_CONTEXT=true` in the host agent's environment to enable context injection through the shared hooks. Set `AGENTMEMORY_ENRICH_TIMEOUT_MS` there to override the PreToolUse timeout (default 2,000 ms). Setting these in the server's env file alone does not set them for hooks.

Enabling [external reranking](reranking.md) sends your query and up to 20 candidate texts to the configured endpoint. It is off by default.

The complete reference is [`.env.example`](../.env.example), including provider credentials, capture filters, retention, storage, team scope and optional features. `AGENTMEMORY_ENV_FILE` selects another file. Never commit a populated `.env` or bearer secret.
