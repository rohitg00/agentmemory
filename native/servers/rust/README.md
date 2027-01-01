# Experimental Rust memory worker

Run a single worker in a dedicated iii 0.25.1 namespace with the state and
HTTP workers running. Keep the engine private and bind HTTP to loopback.
Use a fresh state directory. Some registered function names overlap with
the bundled server. Do not attach both to the same namespace.

From this directory, set `III_ENGINE_URL` to the engine WebSocket URL,
`III_NAMESPACE` to the shared worker namespace and `AGENTMEMORY_SECRET` to
a strong secret supplied through the environment. Then run

```sh
cargo test --locked
cargo run --locked --release
```

All paths use the `/agentmemory` prefix. Only `GET /livez` is public.
Send a bearer token on the other requests.

- `GET /health` and `GET /status` report worker availability and memory counts.
- `POST /remember` takes content and optional project, agentId, type, concepts,
  files, sourceObservationIds and ttlDays.
- `POST /search` and `POST /smart-search` search memory text by keyword. Smart
  search can also expand a list of memory IDs. Project and agent filters
  apply before the limit. Equal scores use ascending IDs. Use sessionId or
  targetLayer to narrow observation results. Compact `/search` accepts a
  positive integer `token_budget`. It estimates tokens from each result's
  JSON, clips the first title if possible and reports excluded matches.
  The worker rejects budgets for other formats. Smart search expands up
  to 20 matches from the first 100 IDs in request order.
- `GET /memories` accepts project, agentId, type, q, offset and limit.
  `GET /memories/:id` reads one visible record.
- `POST /forget` deletes by memoryId. `GET /audit` lists recorded operations.
- `POST /session/start` requires sessionId, project and cwd. Reopening an
  existing ID keeps the same owner and commit links. `POST /session/end`
  ends the session immediately. `GET /sessions` supports filtering and cursors.
- `POST /session/commit` links a SHA to an existing session. Read links with
  `GET /session/by-commit?sha=...` and `GET /commits`.
- `POST /observe` accepts post_tool_use and post_tool_failure events from
  active sessions. Include sessionId, project, cwd, an RFC 3339 timestamp
  and data.tool_name. Only the tool name and optional data.tool_input.file_path
  are retained from the payload. Reuse eventId to deduplicate a retry.
- `GET /observations?sessionId=...` lists captured observations.
  `GET /observations/locate?ids=...` maps observation IDs to sessions.
  `POST /timeline` accepts a timestamp or keyword anchor. `POST /patterns`
  scans recent sessions for repeated files and errors.
- `POST /lessons` creates or strengthens a project lesson. Resending the
  same source IDs is idempotent. The worker retains up to 50 source IDs.
  `GET /lessons` lists active lessons. Use `POST /lessons/search` for
  ranked recall and `POST /lessons/get` to read one by lessonId and project.
  `POST /lessons/strengthen` reinforces that lesson. `POST /lessons/delete`
  soft-deletes it. Automatic decay and replacements are unsupported.
- `GET /profile?project=...` summarizes a project. `POST /file-context`
  accepts file paths and can exclude the current session.
- `POST /mcp` supports JSON-RPC tools, prompts and resources. See
  `GET /mcp/tools`, `GET /mcp/resources` and `GET /mcp/prompts` for the
  supported subset. Use `POST /mcp/call`, `POST /mcp/resources/read` or
  `POST /mcp/prompts/get` for the corresponding plain JSON requests.

The worker rebuilds its keyword and session indexes at startup from the
`mem:native:` state scopes. Expired memories are hidden from recall and
remain in storage. Project and agent filters are shared-mode selectors.
Anyone with the bearer secret can access all projects. Isolated mode,
scope headers and unsupported filter options are rejected.

See the [native server guide](../README.md) for optional GPU embeddings,
graph queries, actions, signals, diagnostics and the cross-language checks.

Session startup returns empty context. Use the bundled server for summaries,
automatic prompt capture, delayed finalization, review mode, graph maintenance,
workspaces, full MCP transport and the administrative CLI.
