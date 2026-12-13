# Upgrading the AgentMemory runtime to iii 0.25

AgentMemory currently pins the engine, `iii-sdk` and `@iii-dev/helpers` to 0.25.1. Worker Compose starts the existing `state@0.22.22` and `http@0.22.8` registry workers with AgentMemory. Their versions are independent of the engine version.

## Before upgrading

Stop the running instance with its currently installed CLI before replacing the package:

```sh
agentmemory stop
npm install -g @agentmemory/agentmemory@latest
agentmemory
```

Leave the service running and open a second terminal. If you set `AGENTMEMORY_SECRET` only in the first terminal, export the same value in the second. Run `agentmemory status` with the same `--instance`, `--port` and `--data-dir` flags you used at startup. If you started the service with `III_REST_PORT=3211`, set it again in the second terminal or run `agentmemory status --port 3211`.

Preserve the data directory and `~/.agentmemory`, including its secret. The new CLI will not adopt a running engine with a different version or overwrite a user-managed global iii binary. It can install the verified engine under `~/.agentmemory/bin` on macOS, Linux and native Windows; see the [Windows setup](../../README.md#windows) if automatic installation fails.

Existing file state remains at `state_store.db`; this upgrade does not convert or delete it. Docker deployments keep their persistent `/data` volume and use the shared `deploy/Dockerfile`. `AGENTMEMORY_USE_DOCKER` is no longer a CLI startup mode. Stop a legacy Docker-managed runtime using the command printed by the CLI, then follow the [deployment guide](../../deploy/README.md). Keep `AGENTMEMORY_STATE_BACKEND=redis` and `AGENTMEMORY_REDIS_URL` together when using Redis.

## Capabilities and compatibility

- MCP tools, HTTP routes, capture, recall, search, export/import and the AgentMemory viewer keep their existing interfaces.
- The viewer remains on port 3113 by default. Live updates use authenticated SSE at `/agentmemory/viewer/events` on the REST port. Port 3112 is no longer used.
- `/agentmemory/status` reports the configured engine pin as `service.enginePinnedVersion`, replacing the old `engineVersion` field. This is the supported version, not a probe of an arbitrary remote engine.
- HTTP routes and state subscriptions are bound through `src/runtime/bindings.ts` (`getBindings(sdk).http/.state`). They are observers of `http::on-request` and `state::on-changed`. iii 0.26 removed triggers, so there is no `registerTrigger` fallback: `AGENTMEMORY_BINDINGS=trigger` is treated as `AGENTMEMORY_BINDINGS=inline`, which keeps routes and state subscriptions on observers and runs only the post-capture pipeline inline. See the [iii 0.26 upgrade guide](iii-0.26.md). `AGENTMEMORY_STATE_READY_TIMEOUT_MS` (1000-600000, default 60000) bounds the state-worker readiness probe before boot reads; late arrival is covered by event-driven re-arm. `AGENTMEMORY_ROUTE_MAX_IN_FLIGHT` (1-65536, default 1024) bounds concurrent deliveries per observer-bound route.

### Background work runs through observers

With `AGENTMEMORY_BINDINGS` unset or `auto` (and an SDK that supports `observe`), background work is dispatched by engine observers instead of inline fire-and-forget triggers: per-observation LLM compression follows `mem::observe` output (`agentmemory:pipeline:compress-on-capture`, bounded by `AGENTMEMORY_COMPRESS_MAX_CONCURRENT`, default 2), post-session graph extraction/reflection/consolidation follow `event::session::stopped`, and graph extraction on `mem::remember` is observe-only. `AGENTMEMORY_COMPRESSION_SWEEP_MS` (default 600000, 0 disables) runs a recovery sweep for observations still pending compression. `AGENTMEMORY_GRAPH_EXTRACT_COOLDOWN_MS` (default 0) rate-limits per-session delta extraction, `AGENTMEMORY_GRAPH_STRUCTURAL=false` disables the heuristic graph pass (LLM pass only), and per-session markers in `mem:graph:extract-marks` dedupe extraction to new observations only. Function failures feed `mem::record-failure` through error and soft-failure observers (`agentmemory:pipeline:failure:<fn>:*`) that write `*-failed` audit rows and move the status `failures` counters (#766). State observers cascade deletes (`agentmemory:cascade:deleted` → `mem::on-record-deleted` clears BM25/vector/facet entries and reconciles session counts, #1624) and react to `mem:relations` rows (`agentmemory:cascade:relation-reaction` → `event::graph::edge-reaction` applies supersedes/contradicts/extends effects, #768). With `AGENTMEMORY_BINDINGS=inline`, these pipeline steps run as direct calls instead of observers.
- iii 0.25 can dispatch calls to a worker's own functions locally. Engine-side spans differ for those calls; SDK tracing and state-worker persistence still apply.
- Local dispatch is on by default, so AgentMemory's internal calls to its own functions run in-process and produce only the SDK's execute span, not an engine call span. Set `AGENTMEMORY_LOCAL_DISPATCH=false` for full engine traces at the cost of a round trip per call.

## Retired engine console

iii 0.25 removes the bundled console. `agentmemory console` prints migration guidance and the selected viewer URL; it does not install or launch an engine console. `--console-port` and forwarded console flags no longer launch a service. The AgentMemory viewer and `agentmemory status` remain available. See the [upstream console guidance](https://github.com/iii-hq/iii/blob/iii/v0.25.0/docs/using-iii/console.mdx) for the separate ADE console. ADE also defaults to port 3113, so give it a different port if you add it to a custom deployment alongside the AgentMemory viewer.

Custom `iii-config.yaml` files and `AGENTMEMORY_III_CONFIG` are no longer used by the CLI. It generates an isolated Worker Compose project in the chosen data directory. The old `iii worker add` command is also gone. Declare extra workers under `containers` in a custom Compose manifest; changes to the CLI-generated manifest are overwritten on the next start. Keep custom deployments separate and consult the [iii 0.25 migration guide](https://github.com/iii-hq/iii/blob/iii/v0.25.0/docs/upgrading/from-0-24-x.mdx).
