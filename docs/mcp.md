# MCP connections and skills

[AgentMemory](../README.md) · [Documentation](https://www.agent-memory.dev/docs)

**Using Rust or Blood?** Skip the npm daemon. Follow the [native MCP setup](native-servers.md#connect-your-agent) with the worker's HTTP port and credentials. For personal stdio, set `AGENTMEMORY_FORCE_PROXY=1` to prevent a separate fallback store.

Start the daemon with `npx -y @agentmemory/agentmemory@latest`. Choose [stdio](#standard-mcp-block) for a local client that starts a command or [Streamable HTTP](#mcp-over-streamable-http) for a client that takes a URL. Use [workspace credentials](#workspaces) for delegated access.

## Standard MCP block

For hosts with an `mcpServers` object, merge just the `agentmemory` entry. Preserve existing servers. For Codex, OpenCode and other hosts with a different schema, use the [client configuration guide](agent-setup.md#client-configuration-files).

```json
{
  "mcpServers": {
    "agentmemory": {
      "command": "npx",
      "args": ["-y", "@agentmemory/mcp"]
    }
  }
}
```

The shim defaults to `http://localhost:3111` and can use the generated local secret. For a remote personal server, pass `AGENTMEMORY_URL` and `AGENTMEMORY_SECRET` through the host's environment or credential store. Environment placeholder syntax varies by host. For delegated access, configure [workspace MCP](workspaces.md#connect-an-mcp-client) instead.

## Skills over MCP

Clients that support Skills over MCP can discover all 18 bundled skills over personal [stdio](#standard-mcp-block) or [Streamable HTTP](#mcp-over-streamable-http). Try [saving a decision in Claude Code and recalling it in OpenCode](../packages/mcp/README.md#skills-over-mcp) without installing skills separately.

`skills/list` lists workflows. [`tools/list`](#personal-mcp-server) shows which tools the connection offers. Loading a skill grants no additional permissions. Automatic capture still requires a native integration or hooks.

### Native skills via `npx skills add`

Skip this step if MCP or a plugin already supplies the skills, or you used the Hermes, OpenClaw, Pi or Oh My Pi connector. Otherwise, install the skills once per host. The first command lets you choose a host and skills interactively. The second targets one host directly.

```bash
npx skills add rohitg00/agentmemory
npx skills add rohitg00/agentmemory -y -a warp
```

Restart or reload the host and check its skill picker. Skills teach the agent when to use a tool. Connect [MCP](#personal-mcp-server) or a native provider separately. If you copy skills manually, include the supporting files in each [skill directory](../plugin/skills/).

| Task | Skills |
| --- | --- |
| Save and recover a decision | [remember](../plugin/skills/remember/SKILL.md), [recall](../plugin/skills/recall/SKILL.md), [forget](../plugin/skills/forget/SKILL.md) |
| Continue a session or record a correction | [session-history](../plugin/skills/session-history/SKILL.md), [recap](../plugin/skills/recap/SKILL.md), [handoff](../plugin/skills/handoff/SKILL.md), [lesson](../plugin/skills/lesson/SKILL.md) |
| Trace a change | [commit-context](../plugin/skills/commit-context/SKILL.md), [commit-history](../plugin/skills/commit-history/SKILL.md) |
| Decide what to keep or verify | [memory-discipline](../plugin/skills/memory-discipline/SKILL.md) |
| Extend the system | [Architecture](../plugin/skills/agentmemory-architecture/SKILL.md), [writing a skill](../plugin/skills/write-agentmemory-skill/SKILL.md) |
| Share a decision or resume a leased job | [agentmemory-workspaces](../plugin/skills/agentmemory-workspaces/SKILL.md) |
| Check setup or available tools | [Connectors](../plugin/skills/agentmemory-agents/REFERENCE.md), [hooks](../plugin/skills/agentmemory-hooks/REFERENCE.md), [config](../plugin/skills/agentmemory-config/REFERENCE.md), [MCP](../plugin/skills/agentmemory-mcp-tools/REFERENCE.md), [REST](../plugin/skills/agentmemory-rest-api/REFERENCE.md) |

<a id="workspaces"></a>
## Teams, cloud agents and scheduled bots

A developer can save a decision privately, share a separate copy with a team, and let a bot read that team’s decisions without handing it the daemon secret. [Provision a workspace token](workspaces.md#provision-a-client) for each client. If your server or shim lacks workspace support, [check the installed versions](getting-started.md#upgrade--maintenance).

| Client | Connection | First check |
| --- | --- | --- |
| Cloud agent with Streamable HTTP | `/agentmemory/workspace/mcp` and its own bearer token | List tools, then call `workspace_search` in an authorized project. |
| Local stdio agent | Set `AGENTMEMORY_URL` and `AGENTMEMORY_WORKSPACE_TOKEN` in its MCP process. | Check for `workspace_*` tools. This mode disables personal tools and local fallback. |
| Bot or service in any language | `POST /agentmemory/workspace` with its own bearer token | Use `op: "search"` or [claim a scheduled job](workspaces.md#scheduled-work-and-handoff). |

For example, a client with read access to team `atlas` can call `workspace_search` with the following arguments.

```json
{"team":"atlas","project":"release","query":"billing decision","limit":3}
```

Omit `team` to search the token owner’s private records. Keep `project` stable across machines. For remote clients use HTTPS and expose only the required workspace endpoints. Workspace records are separate from personal `memory_*` records. A scheduler runs the bot, which checks its lease before acting and records progress for the next worker. See the [workspace guide](workspaces.md) and [workspace skill](../plugin/skills/agentmemory-workspaces/SKILL.md).

## Programmatic access

| What you want to do | Where to start |
| --- | --- |
| Save and search from any language | [Authenticated REST with JSON](getting-started.md#validate-a-fresh-install-and-restart-persistence) |
| Give an agent memory tools | [MCP server](#personal-mcp-server) |
| Grant a cloud agent or scheduled bot private or team access | [Scoped workspace credentials](workspaces.md) |
| Call the local memory functions directly | [Python client examples](../examples/python/) |
| Register your own memory functions | [Python, Go and Rust workers](../examples/workers/) |

Keep the internal worker socket private. Project and agent filters narrow search results. Use workspace credentials to enforce access permissions.

## Personal MCP server

The personal daemon registry contains 54 tools, 6 resources, and 3 prompts. A separate [workspace connection](#workspaces) offers 14 workspace tools for token-scoped memory and jobs.

> **MCP shim vs full server:** the published `@agentmemory/mcp` package is a thin shim. In proxy mode it lists the tools enabled on the running daemon at `AGENTMEMORY_URL`. When the daemon is unreachable and proxy mode is not required, the shim offers a 7-tool local set (`memory_save`, `memory_recall`, `memory_smart_search`, `memory_sessions`, `memory_export`, `memory_audit`, `memory_governance_delete`). The `AGENTMEMORY_TOOLS=core|all` env var is a *server-side* flag; setting it in the shim's `env` block has no effect. If you see only the fallback tools, start the daemon or point `AGENTMEMORY_URL` to your running deployment.

### Personal tools

The daemon advertises 48 tools by default. To enable all 54 tools, including `memory_slot_*`, set `AGENTMEMORY_TOOLS=all` and `AGENTMEMORY_SLOTS=true` on the daemon. Select `AGENTMEMORY_TOOLS=core` for 9 essentials (`memory_save`, `memory_recall`, `memory_consolidate`, `memory_smart_search`, `memory_sessions`, `memory_diagnose`, `memory_lesson_save`, `memory_lesson_recall`, `memory_reflect`). Restart the daemon and reconnect the host after changes.

<details>
<summary>Base tools (14)</summary>

| Tool | Description |
|------|-------------|
| `memory_recall` | Search saved memories, captured observations or both |
| `memory_compress_file` | Compress markdown files while preserving structure |
| `memory_save` | Save an insight, decision, or pattern |
| `memory_file_history` | Past observations about specific files |
| `memory_patterns` | Detect recurring patterns or [review project lessons](#review-project-lessons) |
| `memory_sessions` | List recent sessions |
| `memory_smart_search` | Hybrid semantic + keyword search |
| `memory_vision_search` | Search image observations |
| `memory_timeline` | Chronological observations |
| `memory_profile` | Project profile (concepts, files, patterns) |
| `memory_export` | Export memory data, in pages or selected collections on a large store |
| `memory_relations` | Query relationship graph |
| `memory_commit_lookup` | Sessions behind a git commit |
| `memory_commits` | Commits recorded for a session |

</details>

`memory_save` accepts `concepts` and `files` as comma-separated strings or arrays of strings. Use `sourceObservationIds` (an array) to attach observation provenance and `ttlDays` (a positive number of days, including fractions) to set expiry. Invalid lists, non-positive TTLs and unrepresentable expiry dates are rejected. These fields also work through `POST /agentmemory/remember` and standalone MCP. In the standalone local fallback, expired memories are pruned during recall, smart search and export, with a deletion audit entry.

<details>
<summary>Selected extended tools</summary>

| Tool | Description |
|------|-------------|
| `memory_graph_query` | Knowledge graph traversal |
| `memory_consolidate` | Run 4-tier consolidation |
| `memory_claude_bridge_sync` | Read MEMORY.md or create a project export, preserving existing files |
| `memory_team_share` | Share with team members |
| `memory_team_feed` | Recent shared items |
| `memory_audit` | Audit trail of operations |
| `memory_governance_delete` | Delete selected saved memories with an audit trail |
| `memory_snapshot_create` | Git-versioned snapshot; state read failures return an error instead of saving an incomplete snapshot |
| `memory_action_create` | Create work items with dependencies |
| `memory_action_update` | Update action status |
| `memory_frontier` | Unblocked actions ranked by priority |
| `memory_next` | Single most important next action |
| `memory_lease` | Exclusive action leases (multi-agent) |
| `memory_routine_run` | Instantiate workflow routines |
| `memory_signal_send` | Inter-agent messaging |
| `memory_signal_read` | Read messages with receipts |
| `memory_checkpoint` | External condition gates |
| `memory_mesh_sync` | P2P sync between instances |
| `memory_sentinel_create` | Event-driven watchers |
| `memory_sentinel_trigger` | Fire sentinels externally |
| `memory_sketch_create` | Ephemeral action graphs |
| `memory_sketch_promote` | Promote to permanent |
| `memory_crystallize` | Compact action chains |
| `memory_diagnose` | Health checks |
| `memory_heal` | Auto-fix stuck state |
| `memory_facet_tag` | Dimension:value tags |
| `memory_facet_query` | Query by facet tags |
| `memory_verify` | Trace provenance |

</details>

See the [generated MCP tool reference](../plugin/skills/agentmemory-mcp-tools/REFERENCE.md) for the full registry and arguments.

### Review project lessons

Check that the personal daemon advertises the options below in `tools/list`. Older servers may ignore unfamiliar options and perform an unfiltered operation.

Start with a read-only preview. Replace `app` with the exact project you used at capture.

```text
memory_patterns {"project":"app","review":true,"limit":10}
```

The preview looks for the same correction or error in at least two indexed sessions. It checks up to 20 sessions and up to 50 observations per session. It uses one agent at a time. Supply `agentId` or use the configured identity. Without either, only unassigned sessions qualify. Missing indexes stop the scan.

For a weekly review, have your scheduler send the same JSON to authenticated `POST /agentmemory/generate-rules`. Check for `preview: true` and the expected scope. Compare each proposal's stable `id` and `sourceIds` with the last review. Treat `truncated: true` as partial coverage. The server runs no timer and calls no model for this preview.

Use the [lesson skill](../plugin/skills/lesson/SKILL.md) to turn a verified pattern into a test, lint rule, CI check or skill diff. For example, a ZIP listing test should accept both LF and CRLF and still reject a missing file. The preview never writes rules or runs checks.

For editable notes, approve a project-wide export first. Lessons are shared across agents in the project.

```text
memory_obsidian_export {"project":"app","principles":true}
```

Open `indexPath` on the daemon host. Record the check path, counterexample, date and outcome in the linked note. Exports preserve existing files and create a new index when the links change. Local edits stay in Markdown. Deleting a lesson in AgentMemory leaves previously exported copies on disk.

### Memory slots

Slots hold editable, size-limited notes such as tool guidelines or user preferences. Pinned notes can enter session context. Set `AGENTMEMORY_SLOTS=true` in the server's `~/.agentmemory/.env`, keep `AGENTMEMORY_TOOLS=all`, restart and reconnect. Use `memory_slot_list` to check labels and size limits before editing. Automatic slot reflection requires the separate `AGENTMEMORY_REFLECT=true` setting.

## Resources, prompts and skills

The daemon's Streamable HTTP transport and the bundled plugin bridge expose the resources and prompts below. The personal [stdio shim](#standalone-mcp) and HTTP endpoint serve the [full skill catalog](#skills-over-mcp). The table shows a few skill examples.

| Type | Name | Description |
|------|------|-------------|
| Resource | `agentmemory://status` | Health, session count, memory count |
| Resource | `agentmemory://project/{name}/profile` | Per-project intelligence |
| Resource | `agentmemory://project/{name}/recent` | Recent observations for a project |
| Resource | `agentmemory://memories/latest` | Latest 10 active memories |
| Resource | `agentmemory://graph/stats` | Knowledge graph statistics |
| Resource | `agentmemory://team/{id}/profile` | Shared team profile |
| Prompt | `recall_context` | Search + return context messages |
| Prompt | `session_handoff` | Handoff data between agents |
| Prompt | `detect_patterns` | Analyze recurring patterns |
| Skill | `/recall` | Search memory |
| Skill | `/remember` | Save to long-term memory |
| Skill | `/session-history` | Recent session summaries |
| Skill | `/forget` | Confirm and delete selected saved memories by ID |

See [native skills](#native-skills-via-npx-skills-add) for the full directory, including reference skills the agent can load on demand.

## Standalone MCP

Run a stdio shim for an MCP client. It forwards tools to a reachable daemon. The fallback has its own store (default: `~/.agentmemory/standalone.json`, override with `STANDALONE_PERSIST_PATH`); the daemon does not read it. Set `AGENTMEMORY_FORCE_PROXY=1` to require the daemon and disable local fallback. Either command launches the shim:

```bash
npx -y @agentmemory/agentmemory@latest mcp   # canonical (always available)
npx -y @agentmemory/mcp                # shim package alias
```

For most hosts, use the [standard MCP block](#standard-mcp-block). Set `AGENTMEMORY_FORCE_PROXY=1` in the shim environment to require a personal daemon. For [workspace mode](workspaces.md#connect-an-mcp-client), supply only the workspace token and server origin. This mode always requires a server.

The shim reports HTTP errors from the liveness probe and failed `memory_recall` or `memory_smart_search` calls. It checks the connection again on the next call. For HTTP 401 or 403, check the server URL and secret in the MCP client, then restart the client. For an interrupted search, wait for the worker to reconnect and try again. Use `/agentmemory/livez` for process liveness. A busy dependency can make `/agentmemory/health` return 503 while the process is still running.

For OpenCode, register the server with `opencode mcp add agentmemory -- npx -y @agentmemory/mcp`.

For automatic capture, [configure the OpenCode plugin](../plugin/opencode/README.md) and copy its files from the repository.
```bash
mkdir -p ~/.config/opencode/plugins ~/.config/opencode/commands
cp plugin/opencode/agentmemory-capture.ts ~/.config/opencode/plugins/
cp plugin/opencode/commands/*.md ~/.config/opencode/commands/
```

## MCP over Streamable HTTP

The running server also speaks MCP at `http://localhost:3111/agentmemory/mcp`. A client that supports the Streamable HTTP transport connects to that URL and does not need the `npx` shim process.

```bash
claude mcp add --transport http agentmemory http://localhost:3111/agentmemory/mcp \
  --header "Authorization: Bearer <secret>"
```

For a host that reads a config file, the shape depends on the host. Most take a URL and headers:

```json
{
  "mcpServers": {
    "agentmemory": {
      "type": "http",
      "url": "http://localhost:3111/agentmemory/mcp",
      "headers": { "Authorization": "Bearer <secret>" }
    }
  }
}
```

`<secret>` is the value of `AGENTMEMORY_SECRET`, or the generated secret in `~/.agentmemory/secret`.

- The path accepts `POST` and returns `405` for `GET` and `DELETE`. It serves the daemon's tools, resources, prompts and skills. Its tool list respects `AGENTMEMORY_TOOLS` and the same slot gating as the daemon-backed stdio shim.
- It accepts stateless requests from MCP revision `2026-07-28` (including `server/discover`) and the `initialize` handshake from revisions `2025-03-26` to `2025-11-25`. The server keeps no MCP session, issues no session id and opens no server-to-client stream, so any worker can answer any request.
- Only `2025-03-26` clients can send JSON-RPC batches. Send writes separately from `skills/list`, `skills/get`, `resources/list` and reads of `skill:` resources. The server rejects a mixed batch before any write runs so a large response cannot hide the write receipt.
- It uses the bearer secret and the `Origin` check of the REST API. A browser-based client needs its origin in `VIEWER_ALLOWED_ORIGINS`; `agentmemory start` also adds those origins to the HTTP worker's CORS allowlist. In the Docker image, put the origin in both `VIEWER_ALLOWED_ORIGINS` and `REST_ALLOWED_ORIGINS`.
- Keep the stdio shim for a host that supports only stdio, or that cannot send an `Authorization` header.
