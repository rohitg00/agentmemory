# Upgrading the AgentMemory runtime to iii 0.27

AgentMemory pins the engine, `iii-sdk` and `@iii-dev/helpers` to 0.27.1. Worker Compose starts the `state@0.23.5` and `http@0.23.7` registry workers, the releases built for the 0.26+ observer model. The engine, the SDK and both workers move together: a 0.27 engine drops trigger registrations from a 0.25 SDK, and the 0.23 workers need a 0.26 or later engine.

## Before upgrading

Stop the running instance with its currently installed CLI, then start the new one with the same flags:

```sh
agentmemory stop
npm install -g @agentmemory/agentmemory@latest
agentmemory
agentmemory status
```

Upgrading from a release older than iii 0.25 (AgentMemory before 0.9.31)? Read [Upgrading to iii 0.25](iii-0.25.md) first: it covers the move to Worker Compose, the retired `AGENTMEMORY_III_CONFIG` and custom workers.

Use the same `--instance`, `--port` and `--data-dir` flags you used before. The CLI installs the verified 0.27.1 engine under `~/.agentmemory/bin` on macOS, Linux and native Windows, and Worker Compose resolves the new registry workers on first start.

The data directory is not converted. `state_store.db` keeps the same on-disk format, and existing memories, sessions, observations, indexes and the REST secret load as they are. Docker deployments keep their `/data` volume; rebuild the image from `deploy/Dockerfile`, which carries the new pins.

## What changes

- iii 0.26 removed triggers. AgentMemory now binds each REST route as an observer of `http::on-request` and each viewer state reaction as an observer of `state::on-changed`. Routes, MCP tools, auth middleware, request and response formats, environment variables and KV scopes are unchanged.
- Observers have stable ids (`agentmemory:route:<METHOD>:<path>` and `agentmemory:state:<function>`), so a restarted worker takes its routes back at once instead of waiting for the engine's 30 s grace period.
- State observers capture only the change event (`capture: ["input"]`). They do not capture the caller or call metadata.
- The generated Worker Compose file sets `worker_name_conflict: wait` on the engine's worker manager. A replacement worker that starts while a previous connection with the same name is still open waits for that connection to close instead of being rejected.
- iii 0.27.1 closes a worker session that sends nothing for 60 s (`idle_timeout_ms`, default 60000). A worker whose event loop is blocked for longer than that is disconnected, its in-flight calls fail, and it reconnects.
- iii 0.27.1 redacts credentials inside URLs in recorded spans.
- `AGENTMEMORY_III_VERSION` still overrides the engine version, but this release ships checksums only for 0.27.1, so the CLI auto-installs no other version. An engine older than 0.26 cannot serve this release's observers.

## Retired engine console

The engine console is the separate ADE worker in iii 0.26 and later. `agentmemory console` prints the AgentMemory viewer URL and the [ADE guide](https://github.com/iii-hq/iii/blob/iii/v0.27.1/docs/using-iii/ade.mdx). ADE defaults to port 3113, so give it another port if you run it next to the AgentMemory viewer.

See the upstream guides [from 0.25.x](https://iii.dev/docs/upgrading/from-0-25-x) and [from 0.26.x](https://iii.dev/docs/upgrading/from-0-26-x) for custom deployments that run their own workers.
