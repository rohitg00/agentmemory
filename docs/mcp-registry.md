# Official MCP Registry submission

The [MCP Registry](https://modelcontextprotocol.io/registry/quickstart) entry
`io.github.rohitg00/agentmemory` installs `@agentmemory/mcp` over stdio. Start
[the persistent service](../README.md#mcp-server) first. The entry suggests
`AGENTMEMORY_FORCE_PROXY=true` so two clients can use the same daemon without
silently saving to separate stores. Use HTTPS for a remote daemon and supply
its secret through the client's credential store.

## Preview the listing

Run from the repository root with the official
[mcp-publisher CLI](https://modelcontextprotocol.io/registry/quickstart#step-3-install-mcp-publisher).
Preview generation works offline. Validation sends the public metadata to the
registry without signing in or publishing.

```sh
mkdir -p data-registry
node scripts/release/mcp-registry.mjs --preview > data-registry/preview.json &&
  mcp-publisher validate data-registry/preview.json
```

## Prepare the submission after the npm release

Use the release tag that published both packages. The generator checks the
exact runtime and shim versions on public npm, the shim's dependency pin and
its [ownership field](https://modelcontextprotocol.io/registry/package-types).
If an existing npm version lacks `mcpName`, wait for a new release containing
the field. A successful preview alone cannot establish ownership.

```sh
mkdir -p data-registry
node scripts/release/mcp-registry.mjs > data-registry/server.json &&
  mcp-publisher validate data-registry/server.json
```

## Publish an approved release

Inspect the generated file. Sign in as `rohitg00` and publish the validated
submission for this version only.

```sh
mcp-publisher login github &&
  mcp-publisher publish data-registry/server.json
```

Run `npm run release:status` to check the [public listing](https://registry.modelcontextprotocol.io/v0.1/servers/io.github.rohitg00%2Fagentmemory/versions/latest).
The active server and its npm package must match the release version.
The check also verifies the server name, package identifier and stdio transport.
