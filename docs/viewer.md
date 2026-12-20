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

To bring in older Claude Code JSONL transcripts:

```bash
# Scan the default ~/.claude/projects directory
npx -y @agentmemory/agentmemory@latest import-jsonl

# Or import a single file
npx -y @agentmemory/agentmemory@latest import-jsonl ~/.claude/projects/-my-project/abc123.jsonl
```

The daemon must be running. Directory scans default to 200 files; use `--max-files <N>` (up to 1,000) or import one subdirectory at a time. Imported sessions appear alongside native sessions in Replay. Transcripts are indexed for search and marked with origin channel `import`; session processing can also produce crystals and lessons.

> **Heads-up if you rely on `import-jsonl` as your primary capture path:** Claude Code's `cleanupPeriodDays` (in `~/.claude/settings.json`, default **30**) auto-deletes JSONL transcripts older than that window from `~/.claude/projects/`. If you install agentmemory fresh on a months-old Claude Code history, anything older than 30 days is already gone before the first import. Either run `import-jsonl` on a cron, raise `cleanupPeriodDays` to something higher, or wire the auto-capture hooks (the default plugin install path) so each turn lands in agentmemory while the session is live and the JSONL cleanup stops mattering.
