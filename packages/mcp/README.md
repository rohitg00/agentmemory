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

## Skills over MCP

The personal server supplies `remember` and `recall` through the
[MCP Skills extension](https://modelcontextprotocol.io/extensions/skills/overview).
Clients can load the instructions, examples and troubleshooting notes from
the connection. The same skills are available over HTTP at `/agentmemory/mcp`.
The workspace endpoint keeps its separate tool set. Automatic session capture
still requires a native integration or hooks.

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

See the [registry submission guide](https://github.com/rohitg00/agentmemory/blob/main/docs/mcp-registry.md)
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
