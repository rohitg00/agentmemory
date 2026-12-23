# @agentmemory/mcp

[**The AgentMemory 0.9.37 candidate ranked first in six local retrieval comparisons**](https://www.agent-memory.dev/benchmarks#retrieval) on HotpotQA and LoCoMo against archived peer runs. At 400 tokens, it covered 175 of 200 HotpotQA questions and 978 of 1,531 LoCoMo questions.

Standalone MCP server for [agentmemory](https://github.com/rohitg00/agentmemory).

This is a thin shim package that re-exposes the standalone MCP entrypoint from
[`@agentmemory/agentmemory`](https://www.npmjs.com/package/@agentmemory/agentmemory),
so MCP client configs that say `npx @agentmemory/mcp` work out of the box
without installing the full package first.

## Usage

```bash
npx -y @agentmemory/mcp
```

Or wire it into your MCP client (Claude Desktop, OpenClaw, Cursor, Codex, etc.):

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

This package depends on `@agentmemory/agentmemory` and forwards to its
`dist/standalone.mjs` entrypoint. If you already have `@agentmemory/agentmemory`
installed, you can call the same entrypoint directly:

```bash
npx -y @agentmemory/agentmemory@latest mcp
```

Both commands do the same thing.

## Explore results in the conversation

AgentMemory works with [60+ agents and clients](https://www.agent-memory.dev/agents).
When your client and connection support [MCP Apps](https://apps.extensions.modelcontextprotocol.io/api/),
you can explore the views below directly in your conversation. Otherwise,
your client shows the results as text. Available views depend on the enabled tools.

| Try asking | In the result |
| --- | --- |
| Compare the pagination options we discussed. | Pick two sources, swap sides or filter by a file. |
| What changed in the last few sessions? | Browse the timeline, commits and file history. |
| What depends on the order service? | Follow incoming and outgoing edges on the graph page. Related memories show distance and confidence separately. |
| What patterns and lessons keep coming up? | Filter project frequencies, insights, lessons and facets by category. |
| What work is blocked? | Inspect ranked actions, priorities, dependencies, signals and checkpoints. |
| Check the health of my memory store. | Filter diagnostics by status, inspect audit history or check slot capacity. |
| Which checks are left on the workspace job? | Inspect the current revision, lease deadline and checkpoint progress. |

- Switch between the original order, a timeline and a two-source comparison.
  Filtering works on the returned page. Clients advertising the UI extension
  can also pass `view: "list"`, `"timeline"` or `"compare"` on recall and
  smart search without changing retrieval.
- **Read full text** expands a compact result through `memory_smart_search`
  when the host can call tools and the search scope can be preserved.
- **Use next turn** sends selected personal source IDs to a host that supports structured
  model context. It does not send the note bodies, start a turn or write a memory.

Operations that change state show their reported outcome. A receipt never
repeats the operation. Exports show inventory counts, not a second copy of
the records. Workspace views use a separate resource namespace and have no
personal memory actions. They do not display lease receipts or job instructions.
These display rules do not change the underlying tool response.

The app is bundled locally with no external requests. Personal stdio clients
discover the views through tool metadata. Workspace stdio clients must opt in
to `io.modelcontextprotocol/ui`. Streamable HTTP clients must advertise the
same capability on each `2026-07-28` request. Older HTTP clients, the plugin
REST bridge and text-only clients keep their existing text results.

## Skills over MCP

Clients supporting the [MCP Skills extension](https://modelcontextprotocol.io/extensions/skills/overview)
can discover all 18 bundled skills with `skills/list` over personal stdio or
HTTP at `/agentmemory/mcp`. Loading instructions grants no additional permissions.
Automatic session capture still requires a native integration or hooks.

Check `tools/list` for available tools. The daemon advertises 48 tools by default.
Set `AGENTMEMORY_TOOLS=all` and `AGENTMEMORY_SLOTS=true` on the daemon for all
54 tools, or `AGENTMEMORY_TOOLS=core` for 9 essentials. Restart the daemon and
reconnect after changes. Workspace connections expose 14 workspace tools
separately and do not serve personal skills.

For a cross-agent check, start `npx -y @agentmemory/agentmemory@latest` in a
separate terminal. Connect both clients to that daemon and set
`AGENTMEMORY_FORCE_PROXY=1` in each MCP process to require a confirmed daemon
response. Use the same project name in both sessions.

1. In interactive Claude Code, run
   `/agentmemory:remember In project cedar, save that the retry window is 37 minutes because the queue expires at 40 minutes. Return the record ID.`
2. In a fresh OpenCode session, ask
   `Use agentmemory:recall to find the retry window in project cedar. Explain why and cite the record ID.`
3. Check that both IDs match. Repeat the search in an empty project and
   verify it gives no matches.

These names assume the server is called `agentmemory`. Allow the skill when
your client prompts you. Claude Code's print mode skips MCP skills. For
OpenCode, use a version with MCP skills enabled and add the server with
`opencode mcp add agentmemory -- npx -y @agentmemory/mcp`. Configure the
environment in the client before doing the cross-agent check.

See the [registry submission guide](../../docs/mcp-registry.md)
for generating and validating the official listing.

## Why does this package exist?

The original plan in [issue #120](https://github.com/rohitg00/agentmemory/issues/120)
was to publish `agentmemory-mcp` as an unscoped package, but npm's name-similarity
policy blocks that name because of an unrelated package called `agent-memory-mcp`.
Publishing under the `@agentmemory` scope sidesteps the conflict and keeps the
"dedicated standalone package" UX — `npx @agentmemory/mcp` is one character
longer than `npx agentmemory-mcp` and works on the live registry.

## License

Apache-2.0
