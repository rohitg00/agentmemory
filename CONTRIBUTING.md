# Contributing to agentmemory

Thanks for taking an interest. This file is the short path from "I have an idea" to "it's in main."

## Ground rules

- Apache-2.0 license applies to every contribution.
- Sign-off is required on every commit (see [DCO](#developer-certificate-of-origin) below).
- Be civil. [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md) applies.
- No attribution headers ("Generated with Claude Code", "Co-Authored-By: Claude", etc.) in commits or PR descriptions.

## Before you open an issue

Search existing issues first:

- [open issues](https://github.com/rohitg00/agentmemory/issues?q=is%3Aissue+is%3Aopen)
- [closed issues](https://github.com/rohitg00/agentmemory/issues?q=is%3Aissue+is%3Aclosed)

If it's a bug: provide the repro steps, your Node version, OS, installed agentmemory version (`agentmemory --version`), and what you expected vs. what you saw.

If it's a feature: describe the user problem before the implementation. "I couldn't X because Y" beats "please add X."

## Before you open a PR

1. Fork the repo and create a branch off `main`:
   - `feat/<short-name>` for features
   - `fix/<issue-number>-<short-name>` for bug fixes
   - `docs/<topic>`, `refactor/<topic>`, `chore/<topic>` for the rest
2. Use Node.js 20 or later and the same install flags as CI. `--legacy-peer-deps` works around npm 10 (bundled with Node 20 and 22), which crashes resolving vitest's peer dependencies with `Cannot read properties of null (reading 'edgesOut')`. npm 11 installs without it, so the flag can go once every Node version in the CI matrix ships npm 11 or later.
3. Build the checkout, run the checks below and commit with sign-off.

```bash
npm install --legacy-peer-deps --no-audit --no-fund
npm run build
npm run skills:check
npm run docs:check
npm run typecheck:hooks
npm test
```

`npm test` builds before running Vitest. For example, `npm test -- test/connect-dsh.test.ts` loads the generated `dist/integrations/dsh.mjs` bundle. The default suite excludes `test/integration.test.ts`. To exercise the live API, start a disposable daemon and run `npm run test:integration` in another terminal with `AGENTMEMORY_URL` and `AGENTMEMORY_SECRET` set for that daemon. The suite writes records.

For evaluation changes, run `npm run eval:check` and follow the [benchmark guide](docs/benchmarks/README.md) for the affected suites.

### Keep guides and skills in sync

CI and Release gate skip changes limited to Markdown, `website/` and other ignored paths. Check documentation locally even when those jobs don't run.

- Edit skill instructions in `plugin/skills/<name>/SKILL.md`. Follow the [skill authoring guide](plugin/skills/write-agentmemory-skill/SKILL.md) when adding one. Edit shared troubleshooting in `plugin/skills/_shared/TROUBLESHOOTING.md`.
- After changing tools, routes, configuration, CLI help, adapters, hook events or shared troubleshooting, run `npm run skills:gen`. Keep edits outside generated blocks in the reference files.
- Run `npm run docs:sync` after changing the catalog or counts. Review the generated diff and commit it with the source. Check both with `npm run skills:check` and `npm run docs:check`.
- For changes to the installed skills, follow the [native integration guide](docs/native-integration-tests.md) for the package, engine, installer and output paths required by `npm run test:skills:packaged`.

## Pull request flow

- Keep PRs small and focused. One logical change per PR.
- Write a clear description: what it does, why, and how to verify.
- Link the issue the PR resolves (`Fixes #NNN` / `Closes #NNN`).
- Expect CodeRabbit to review automatically. Address its comments before asking a human.
- Address review feedback in new commits (do not force-push to the same branch). Maintainers may squash on merge.
- A maintainer will merge when tests pass, CodeRabbit is green, and any review comments are addressed.

## Developer Certificate of Origin

Every commit must carry a `Signed-off-by` trailer stating you have the right to submit the contribution under Apache-2.0. The full text of the DCO is at <https://developercertificate.org>.

Add it automatically:

```bash
git commit -s -m "feat: your message"
```

PRs with commits lacking sign-off will not merge.

## Coding style

- TypeScript strict mode. No `any` unless justified in a comment.
- Prettier-compatible formatting (editor on save is fine; no repo-wide hook).
- No code comments that restate what the code does. Only write a comment when the *why* is non-obvious — a hidden constraint, an invariant, a workaround for a specific bug.
- No dead code, no commented-out imports.
- Tests live next to the feature in `test/<feature>.test.ts`. Name the test after the behavior, not the implementation.

## Subsystems at a glance

| Directory | What lives here |
|-|-|
| `src/triggers/` | REST endpoints, viewer events and background triggers. |
| `src/mcp/` | Personal and workspace tools, daemon dispatch, Streamable HTTP, plugin bridge and standalone shim. |
| `src/functions/` | Capture, consolidation, recall, graph, governance, workspace records and scheduled jobs. |
| `src/hooks/` | Agent event handlers and shared capture helpers. |
| `src/cli.ts` and `src/cli/` | Startup, diagnostics, [connection adapters](plugin/skills/agentmemory-agents/REFERENCE.md) and agent guidelines. |
| `src/health/` | Health monitoring and alert thresholds. |
| `src/state/` | KV storage, indexes, schema and locking. |
| `integrations/` | Native plugins and connectors, including Hermes, OpenClaw, Pi, Oh My Pi and the filesystem watcher. |
| `plugin/` | Host manifests, hook scripts and shared skills. |
| `eval/` | Benchmark adapters, runners and scoring. |
| `website/` | Marketing site (Next.js 16). |
| `test/` | Vitest test suite. |

## Adding an MCP tool

1. For a personal tool, implement the operation in `src/functions/` and wire new registrations into `src/index.ts`. Define its schema and annotations in `src/mcp/tools-registry.ts` and handle the call in `src/mcp/server.ts`.
2. Add the REST equivalent in `src/triggers/api.ts` when applicable. The stdio shim can proxy to the daemon. Add a local implementation in `src/mcp/standalone.ts` only if the operation should work in the separate fallback store.
3. For a [workspace operation](docs/workspaces.md), use `src/functions/workspace-schema.ts`, enforce grants in the workspace handler, and update `src/mcp/workspace-tools.ts`. The workspace REST and MCP routes share the operation schema.
4. Test discovery, calls, invalid inputs and denied access under `test/`. [Refresh the generated references](#keep-guides-and-skills-in-sync). Leave CHANGELOG changes for release PRs.

## Adding an auto-hook

1. For a new event type, extend `HookType` in `src/types.ts`.
2. Add the handler under `src/hooks/`, its build entry in `tsdown.config.ts` and the appropriate host manifest or connector wiring.
3. Test a representative host payload, then verify the built hook writes the expected observation. Regenerate the hook reference if the Claude Code manifest changed.

## Release process

Maintainers cut releases. To bump the version, change only `package.json`, then run `npm run docs:sync`. It carries the new version into `src/version.ts`, the `ExportData.version` union in `src/types.ts`, the `supportedVersions` set in `src/functions/export-import.ts`, every plugin and package manifest, the AGENTS.md stats heading, and CHANGELOG.md (the Unreleased section becomes the new version with today's date and its compare link). Commit everything it changes, and check with `npm run docs:check`.

The [Hermes provider](integrations/hermes/README.md) has its own release cycle. For a compatible server update, keep `integrations/hermes/plugin.yaml` and the reviewed Hermes catalog pin unchanged. When the Python provider or its installation contract changes, bump its manifest version, verify the packaged integration and submit the reviewed provider commit to the catalog.

No lockfiles are committed. `test/export-import.test.ts` asserts against the `VERSION` constant, so it needs no per-release edit. Run `npm run skills:gen` if the endpoint or env surface changed.

Before publishing, run the release gate on the release commit:

```bash
npm run release:gate
```

It builds, packs `@agentmemory/agentmemory` and `@agentmemory/mcp`, installs both tarballs into a fresh prefix with a clean `HOME`, starts the installed CLI on random free ports with a deterministic local embedding server (no API keys), and checks capture through the bundled hooks, offline capture and spool recovery, replay dedup after a force kill, dead letters across a restart, vector survival before the first checkpoint, `agentmemory stop` then start, export and import into a fresh home, the MCP entrypoints, and the viewer plus `/agentmemory/status`. It prints a pass or fail line per scenario and a JSON summary, writes logs and `summary.json` to the output directory it prints, and stops only the processes it started. To gate the exact file you will publish, pass it in: `npm pack` then `npm run release:gate -- --tarball agentmemory-agentmemory-<version>.tgz`, and publish that tarball. Do not publish when a scenario fails. The `Release gate` workflow runs this script on Ubuntu and macOS for eligible pull requests and pushes to main. Windows runs a separate packaged smoke test.

For startup changes, also run `npm run test:startup:packaged`. It installs the packed CLI in isolated homes and tests delayed and externally managed Worker Compose runtimes, `--no-engine` joining, worker and readiness failures, timeout cleanup, environment-file precedence, doctor, observability storage, and demo. It does not test adoption of an arbitrary already-running engine or Docker-specific CLI startup scenarios. The default slow-worker case waits 48 seconds before importing the installed worker. Pass `--tarball <file.tgz>` to test an existing artifact. Run the standard release gate first to cache the pinned engine, or set `AGENTMEMORY_GATE_ENGINE` to that engine binary.

For Hermes, OpenClaw or shared skill changes, follow [Native integration tests](docs/native-integration-tests.md). Those gates load plugins and skills from an installed tarball and inspect the native model requests and backend records. Source tests alone do not establish native lifecycle capture or skill discovery.

Then: CHANGELOG section, PR, merge, tag, GitHub release. Maintainers publish to npm by hand with two-factor authentication. Run `npm run release:status` until no row says `behind`. It lists npm, GitHub, Docker Hub, ClawHub, the website, the docs, Orca and the Docker kit in release order with the fix for each. Rows marked `older` are outside catalogs that pin an earlier commit. They keep working, so move them when the changed files matter. Rows marked `review` exist only in our open pull request. A version used on npm or ClawHub cannot be used again, so the publish commands start from the release tag, stop when the checkout has local changes, and publish the same file they tested. Run them in the order shown. The MCP package is tested with the main package that npm serves, so it goes second. If npm already has the version but `latest` points elsewhere, the row shows how to move the tag instead. After a rollback on purpose, leave that row `behind`. The `Release status` workflow runs the same check every Monday.

If the [Orca directory](https://orca.dev/plugins/rohitg00/agentmemory) drops a listing or holds an update, check [Orca's indexer status](https://github.com/stablyai/orca-community-plugins/blob/main/status.json), the `orca-plugin` topic and the latest tagged `orca-catalog.json`. From the tagged checkout, run `orca plugin validate integrations/orca` (`orca-ide plugin validate integrations/orca` on Linux). If validation passes and the listing is still missing, [report the broken listing](https://github.com/stablyai/orca-community-plugins/issues/new?template=report-plugin.yml) with the tag and error. An unchanged plugin keeps its version. [Direct installation](integrations/orca/README.md#install) works independently of the directory.

CI never publishes to npm after a tag or release. The `Publish to npm` workflow runs only when a maintainer starts it. With npm credentials it publishes `@agentmemory/agentmemory` and `@agentmemory/mcp` with provenance. It packs once, runs the release gate with both exact tarballs, checks their hashes again, and publishes those files with lifecycle scripts disabled. It retains the manifest, tarballs and gate logs as workflow artifacts. A failed gate prevents publication.

It accepts a comma-separated selection of `agentmemory`, `mcp`, and `fs-watcher`. The default is `agentmemory,mcp`. Select `@agentmemory/fs-watcher` explicitly. Its exact packed CLI must pass capture, credential, scope and shutdown checks. `@agentmemory/pi` is published by hand only. An MCP-only run also verifies that the registry's main package is the artifact used in its gate.

Before publishing any selected package, the workflow checks existing versions. An existing version is accepted only when its SHA512 matches the gated tarball and its cryptographically verified SLSA provenance identifies this repository, workflow, ref and source commit. Conflicting or unprovenanced versions fail the run and cannot be overwritten. That includes every version published by hand, so do not start the workflow for one. Only a registry version lookup returning HTTP 404 permits publication; authorization, network and other registry failures never count as absence. After publication, bounded retries allow registry metadata and provenance to propagate, then require the same verification. Reruns can skip only identical, verified artifacts from the same source identity.

These checks do not configure or prove npm publish authorization. Maintainers must separately ensure that each selected package permits this workflow to publish, using its configured trusted publisher or publish token. The workflow retains the existing credential configuration. A successful dry run does not establish that npm will accept a future publication or persist its provenance.

## Security issues

Do not open a public issue for a security report. See [SECURITY.md](./SECURITY.md).

## Questions

- Implementation questions: open a GitHub Discussion.
- Governance questions: open an issue labeled `governance`. See [GOVERNANCE.md](./GOVERNANCE.md).
