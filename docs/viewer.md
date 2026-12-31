# Inspect and replay sessions

[AgentMemory](../README.md) · [Documentation](https://www.agent-memory.dev/docs)

Auto-starts on port `3113`. The viewer loads one snapshot when it connects (`GET /agentmemory/viewer/snapshot`) and then applies live events over SSE at `/agentmemory/viewer/events` on the REST worker: new memories, lessons, observations, audit entries, graph changes and health updates appear without polling or page reloads. The only other requests are the actions you click, "load more" pages and searches. When the stream drops, the viewer shows how old its numbers are, reconnects with backoff and resyncs from one snapshot.

- **12 tabs in four groups** with live counts, deep links (`#memories/<id>`, `#sessions/<id>?obs=<id>`, `#graph/<id>`, `#health/consolidation`), keyboard shortcuts and a mobile menu.
- **Memories:** server-side search, filters by project, agent and type, a detail panel with the version chain and a word diff, provenance links, copy buttons for the id, the MCP call and a curl command, edit (a new version), forget with confirmation, bulk forget and JSON export.
- **Sessions:** an inline observation timeline with readable tool input and output, filters and paging, and the memories and lessons each session produced.
- **Graph:** search, node detail with relations and sources, a legend that does not rely on colour alone, and zoom controls.
- **Health:** the live version of `GET /agentmemory/status`. Every problem comes with its fix, plus the state backend, index save state, graph provenance compaction progress and a consolidation explainer with the real thresholds.
- **Audit, Activity and Profile** show recorded operations, recent changes and project context. [Replay](#session-replay) follows an individual session.

## Memories

Use `memory_save` for a decision you want to find again. The available types are `pattern`, `preference`, `architecture`, `bug`, `workflow` and `fact`. To find only saved decisions, set `targetLayer: "memory"` on [recall](recall.md). Check the version history when a decision changes.

## Lessons

Save a correction with `memory_lesson_save`. Saving the same lesson text reinforces the existing record. `memory_lesson_recall` ranks matches by text relevance, confidence and recency. Scheduled decay lowers confidence over time and can retire unreinforced lessons. Set `LESSON_DECAY_ENABLED=false` to disable the sweep.

## Actions

Create a work item with `memory_action_create`. Dependencies can leave it `blocked` until its prerequisites are `done`. Use `memory_frontier` to find available work, then `memory_action_update` to mark it `active`, record a result when `done` or mark it `cancelled`. For scheduled work with token permissions, use [workspace jobs](workspaces.md#scheduled-work-and-handoff).

## Crystals

A crystal summarizes finished actions into a narrative, outcomes, affected files and lessons. Pass comma-separated `actionIds` to `memory_crystallize` with a [model provider](configuration.md#llm-providers) configured. All selected actions must be `done` or `cancelled`. Check the linked source actions before relying on a summary.

## Viewer access

Open `http://localhost:3113` in a browser on the same machine as the server.

The viewer server binds to `127.0.0.1` by default and attaches the server secret when it forwards requests to the REST API. On a non-loopback bind, the HTML shell remains public but every proxy request requires the bearer; the viewer prompts for it and keeps it for the browser tab, or in the browser's local storage when **Remember on this device** is ticked (**forget saved secret** in the viewer footer removes it, and a rejected secret is removed automatically). Configure explicit host/origin allowlists and TLS before exposing a viewer. The REST-served `/agentmemory/viewer` endpoint follows the normal bearer-token rules and redirects browsers without a token to the viewer port. CSP headers use a per-response script nonce and disable inline handler attributes (`script-src-attr 'none'`).

## Session Replay

Open **Replay** in the viewer and select a recorded session. The timeline shows the prompts, tool calls, results and responses retained by your integration. Press space to play or pause, use the arrows to step through events, or adjust playback speed from 0.5x to 4x.

To bring in older Claude Code transcripts, run `import-jsonl` against a running daemon. The CLI expands `~` and resolves relative paths on the machine where you run it. It sends the absolute path to the daemon on localhost. The daemon opens the file or scans the directory on its own filesystem. The CLI never uploads the transcript.

**Local daemon** — The file must be under a directory the daemon allows, even when the CLI and daemon share a filesystem. The default Claude Code projects directory is already allowed. For transcripts elsewhere, add their directory to `AGENTMEMORY_IMPORT_ROOT` on the daemon and restart it.

```bash
# Scan ~/.claude/projects, or $CLAUDE_CONFIG_DIR/projects when that variable is set
npx -y @agentmemory/agentmemory@latest import-jsonl

# Or import a single file
npx -y @agentmemory/agentmemory@latest import-jsonl ~/.claude/projects/-my-project/abc123.jsonl
```

Without an argument, the CLI uses `$CLAUDE_CONFIG_DIR/projects` if configured. Set the same absolute path in the environment that starts the daemon or in `~/.agentmemory/.env`. Otherwise the daemon selects its own Claude Code projects directory.

**Hosted or containerized daemon** — Copy the transcript to the server or mount its directory read-only in the container. For example, if the daemon sees the directory as `/srv/transcripts`, include that directory in the daemon's `AGENTMEMORY_IMPORT_ROOT`. Restart a standalone daemon to load the change.

For a single JSONL file, the daemon user (`node` in the supplied container) needs permission to traverse the parent directories and read the file. For a directory import, it also needs permission to list each directory it scans. A read-only mount preserves host file permissions.

With the supplied Docker Compose file, recreate the container after changing the mount or `AGENTMEMORY_IMPORT_ROOT`. A restart keeps the previous configuration.

1. Repeat any `-p` (project name), `-f` (Compose file) and `--env-file` options with the same values and in the same order for both `config` and `up`.
2. Keep the original host-side `AGENTMEMORY_DATA_DIR` if set, and supply the intended container path in `AGENTMEMORY_IMPORT_ROOT`. Repeat any one-command assignments for both commands, or save the values in the Compose environment file. Without them, Compose defaults to the `iii-data` volume and an empty import root.
3. Run `docker compose config` with those settings. Check that `/data` still uses the original bind mount or [existing volume](../deploy/README.md#migrating-from-the-legacy-cli-docker-mode) and that the service’s `AGENTMEMORY_IMPORT_ROOT` includes the read-only transcript mount before recreating the service.

For the default project and `docker-compose.yml` alone, run this command from the directory containing the file with the same environment you verified above.

```bash
docker compose up -d --force-recreate agentmemory
```

Once the daemon is ready, run the CLI where it can reach the daemon and resolve the same path. For a Linux container on Windows, run the command inside the container. A native Windows CLI resolves `/srv/transcripts` to a Windows drive path before sending it.

```bash
npx -y @agentmemory/agentmemory@latest import-jsonl /srv/transcripts/abc123.jsonl
```

Directory scans default to 200 files. Use `--max-files <N>` (up to 1,000) or import one subdirectory at a time. Imported sessions appear alongside native sessions in Replay. Transcripts are indexed for search and marked with origin channel `import`. Session processing can also produce crystals and lessons.

Claude Code can delete old transcripts after its `cleanupPeriodDays` window. Check the settings for the profile you use. AgentMemory can import only files that are still on disk. For ongoing capture, [enable the plugin](agent-setup.md#claude-code).
