# agentmemory — Agent Instructions

## Architecture

agentmemory is a persistent memory system for AI coding agents, built on iii-engine's three primitives (Worker/Function/Trigger). Everything goes through `registerFunction`/`registerTrigger`/`sdk.trigger()` — never bypass iii-engine with standalone SQLite or in-process alternatives.

- **Engine**: iii-sdk 0.25.1 with @iii-dev/helpers 0.25.1 (Worker Compose-managed iii-engine 0.25.1 on port 49134; the client type is `IIIClient`, HTTP requests are `HttpRequest` from `@iii-dev/helpers/http`)
- **State**: iii state worker with a file-backed KV store by default (`./data/state_store.db`); Docker pins `save_interval_ms` to 2000 ms
- **Build**: TypeScript → ESM via tsdown, output to `dist/`
- **Test**: vitest (`npm test` excludes integration tests)

The [Rust and Blood servers](docs/native-servers.md) run independently of the bundled worker. For API changes, check both implementations against the [native tests](native/servers/README.md#build-and-test). Compare actual responses with `reference.mjs` and document any remaining differences under [What works](native/servers/README.md#what-works).

## Consistency Rules

**Before every commit, run `npm run docs:sync` and commit what it changes.** It computes MCP tool counts (all, core, local fallback), REST endpoints, skills, hooks, tests, iii functions, source files, lines of code and KV scopes from the source, and rewrites them in README.md, the translated READMEs, AGENTS.md, INSTALL_FOR_AGENTS.md, plugin manifests, integration READMEs, the stat badges and the `src/index.ts` banner. The last synced values live in `scripts/docs-sync.state.json`; commit that file with the rest. `npm run docs:check` exits non-zero when anything is out of date. When the sync prints `check <fact> <old> left in <file>`, open that line: either fix it by hand or add its noun to the fact in `scripts/docs-sync.ts` so the next sync catches it. Never hand-edit these numbers or versions in the docs; change the source and sync. The same sync renders the README diagrams in `assets/diagrams/` from `scripts/readme-diagrams.ts`: their counts, ports, RRF k, token budget and per-session cap come from the source, and the check fails when a diagram names an environment variable that no longer exists in `src/`. Edit the generator, never the SVG files.

**When adding or removing MCP tools, update:**
1. For personal tools, update `src/mcp/tools-registry.ts` and its `getAllTools()` array. For workspace operations, update `src/functions/workspace-schema.ts` and `src/mcp/workspace-tools.ts`. Keep workspace credentials separate from the personal server secret.
2. `src/mcp/server.ts` — handler case in the `mcp::tools::call` switch
3. `src/triggers/api.ts` — REST endpoint registration
4. `src/index.ts` — function registration
5. Check the live inventory and arguments in both MCP transports. Run `npm run skills:gen` before `npm run docs:sync`. Keep the generated personal and workspace references separate.

**When adding REST endpoints, update:**
1. `src/triggers/api.ts` — endpoint registration
2. Run `npm run docs:sync` — it regenerates `website/public/openapi.json` from the route registrations (`scripts/openapi.ts`)

**When bumping version, change only `package.json`.** `npm run docs:sync` carries the new version into `src/version.ts` (including the export history shared by the type, importer and evaluation schema), every plugin and package manifest, the AGENTS.md stats heading, and CHANGELOG.md (the Unreleased section becomes the new version with today's date, plus its compare link). Only the manifests in `OWN_VERSION` (`scripts/release/surfaces.mjs`) keep their own version.

**Do not write a version that the next release makes wrong.** Install commands carry no version or `@latest`. To say when something arrived, name the release ("From 0.9.38"), never "on main" or "after 0.9.37". Benchmark results keep the version they measured.

**After publishing, run `npm run release:status`** and fix every `behind` row. It compares npm, GitHub, Docker Hub, ClawHub, the website and the docs with `package.json`. Orca is compared with `integrations/orca/orca-plugin.json` and the Docker kit with the pinned engine, so both can be `ok` at another version. It also shows which outside catalogs pin an older commit. When you publish somewhere new, add it to that list.

The Hermes provider has its own version in `integrations/hermes/plugin.yaml`. Bump it only for changes to the provider or its installation contract. A compatible daemon release needs no Hermes catalog update. Keep the catalog pinned to a reviewed provider commit.

**When adding new KV scopes:**
1. `src/state/schema.ts` — add to the KV object
2. `src/types.ts` — add the corresponding interface

**When adding new audit operations:**
1. `src/types.ts` — add to AuditEntry.operation union type

## Code Patterns

### Function Registration
```typescript
sdk.registerFunction(
  "mem::your-function",
  async (data: { ... }) => {
    // validate inputs
    // do work via kv.get/kv.set/kv.list
    // record audit via recordAudit()
    return { success: true, ... };
  },
);
```

### REST Endpoint Registration
```typescript
import type { HttpRequest } from "@iii-dev/helpers/http";

sdk.registerFunction("api::your-endpoint", async (req: HttpRequest) => {
  const denied = checkAuth(req, secret);
  if (denied) return denied;
  const body = req.body as Record<string, unknown>;
  // validate + whitelist fields (never pass raw body to sdk.trigger)
  const result = await sdk.trigger({
    function_id: "mem::your-function",
    payload: { ... },
  });
  return { status_code: 200, body: result };
});
sdk.registerTrigger({
  type: "http",
  function_id: "api::your-endpoint",
  config: { api_path: "/agentmemory/your-path", http_method: "POST" },
});
```

### MCP Tool Handler
```typescript
case "memory_your_tool": {
  // validate args with typeof checks
  // parse CSV args: args.field.split(",").map(t => t.trim()).filter(Boolean)
  const result = await sdk.trigger({
    function_id: "mem::your-function",
    payload: { ... },
  });
  return { status_code: 200, body: { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] } };
}
```

### Hook Scripts
Hook scripts in `src/hooks/` are standalone Node.js scripts (no iii-sdk import). They read JSON from stdin, make HTTP calls to the REST API, and exit. There are two patterns depending on whether Claude Code consumes the script's stdout:

- **Context-injecting hooks** (`pre-tool-use`, `pre-compact`, `session-start`) write recalled context to stdout for Claude Code to inject. These MUST use `try/catch` with `await fetch(..., { signal: AbortSignal.timeout(N) })` — the script has to wait for the response before exiting, and the timeout is the only bound on hang time.
- **Telemetry-only hooks** (`notification`, `post-tool-failure`, `post-tool-use`, `prompt-submit`, `stop`, `session-end`, `subagent-start`, `subagent-stop`, `task-completed`) write nothing to stdout. These MUST use fire-and-forget `fetch(..., { signal: AbortSignal.timeout(N) }).catch(() => {})` paired with `setTimeout(() => process.exit(0), 500).unref()`. The unawaited fetch dispatches the request; the unref'd `setTimeout` force-exits the process after the request has been flushed to the local daemon's socket buffer (~500ms is enough for single-request hooks; use 1500ms for multi-request hooks like `stop` and `session-end` so all fetches have time to start, especially when `AGENTMEMORY_URL` points to a remote daemon). Without the `setTimeout` Node keeps the event loop alive waiting for any in-flight fetch to settle, which means the hook still blocks Claude Code's next-prompt boundary for up to the AbortSignal duration — exactly the bug fire-and-forget is meant to fix.

## Coding Standards

- Use TypeScript and ESM (`"type": "module"`) for the bundled Node.js worker. The examples in `examples/workers/` use native iii SDKs. Keep them pinned to the engine version and outside the default npm build. Run `npm run eval:workers` to verify the cross-language handoff.
- No code comments explaining WHAT — use clear naming instead
- Use `fingerprintId()` for content-addressable dedup, `generateId()` for unique IDs
- Parallel operations where possible (`Promise.all` for independent kv writes/reads)
- Input validation at system boundaries (MCP handlers, REST endpoints)
- REST endpoints must whitelist fields — never pass raw request body to `sdk.trigger()`
- Use `recordAudit()` for state-changing operations
- Timestamps: capture once with `new Date().toISOString()` and reuse

## Testing

- Use `kv.iterate` for collections that can grow. Keep a concrete scope type through wrappers. The `SingleFrameScope` list in `src/state/schema.ts` is for collections that can fit in one engine response.
- Run `npm run typecheck`, `npm run typecheck:hooks`, and `npm run typecheck:contracts` for state, schema, or hook changes. Keep negative type tests in `test/types/`. Name runtime contract tests `*-contract.test.ts` or `*-contracts.test.ts` so both TypeScript and Vitest check them. Exercise runtime behavior through the published entry point.
- Before every commit run, in order: `npm run build`, `npm run skills:gen`, `npm run docs:sync`, `npm run skills:check`, `npm test` (10,900+ tests). Commit anything the generators changed. CI runs the same build, skills check, docs check and tests.
- Before any npm publish: `npm run release:gate` must pass. It installs the packed tarballs into a clean home and runs capture, recovery, restart, export/import, MCP and status checks against the installed CLI (see CONTRIBUTING.md, Release process)
- Mock pattern: `vi.mock("iii-sdk")` with mock `sdk.trigger`, `kv.get/set/list`
- Test files go in `test/` with `.test.ts` extension
- Follow existing patterns in `test/crystallize.test.ts` for function tests

## Current Stats (v0.9.41)

- The personal registry contains 54 MCP tools. The daemon advertises 48 tools by default. Set `AGENTMEMORY_SLOTS=true` to include slots. `AGENTMEMORY_TOOLS=core` selects 9 essentials.
- The separate workspace connection has 14 workspace tools for private and team records and scheduled jobs. See [workspaces](docs/workspaces.md).
- 152 REST endpoints
- 6 MCP resources, 3 MCP prompts
- 12 hooks, 18 skills
- 332 iii functions
- 10,900+ tests
