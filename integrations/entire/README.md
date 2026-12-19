# Import Entire checkpoints

Save the reasoning behind a change so another agent can find it later. Each imported checkpoint becomes one searchable `fact` in the project's **Memories** tab.

You need Git and the Entire CLI on your `PATH`. To try the importer before its npm release, run `npm install --legacy-peer-deps && npm run build` in this AgentMemory checkout. Use `node /path/to/agentmemory/dist/cli.mjs` in place of `agentmemory` in the examples below.

## Preview and import

Run this inside the repository where you use Entire. The preview works with AgentMemory stopped and writes no memories. Entire may fetch checkpoint data from its configured remote.

```bash
agentmemory import entire --dry-run --json
```

By default, the importer checks the latest 10 checkpoints Entire lists for this repository. Review the preview, then start `agentmemory` in a second terminal. Back in the repository, replace the example ID with a full checkpoint ID from the preview (12 hexadecimal characters or a 26-character ULID).

```bash
agentmemory import entire --checkpoint a1b2c3d4e5f6
```

To import a batch, use `--limit` instead of `--checkpoint`. The limit can be 1 to 50. The importer uses the same project name as AgentMemory hooks. It respects `AGENTMEMORY_PROJECT_NAME` and groups Git worktrees under the main repository name. Use `--project` to override it.

```bash
agentmemory import entire --limit 5 --project payments
```

Open [Memories](http://localhost:3113/#memories) and filter by project to check the result. Repeating an import skips checkpoint IDs already saved in that project.

Imports only write to a loopback server. If you usually connect to a remote `AGENTMEMORY_URL`, select a local server explicitly with `--port 3111` or a numbered instance such as `--instance 1`. Instance numbers range from 0 to 50.

## Run through Entire

A global npm install of a build containing this integration puts `entire-agentmemory` on your `PATH`. Entire CLI v0.14.1 can run the same importer with the same options.

```bash
entire agentmemory --dry-run
```

## What gets saved

AgentMemory uses the checkpoint summary's intent, outcome and notes about the repository, workflow and code when available. It includes repository-relative paths for touched files. A matching `Entire-Checkpoint` footer in the Git history reachable from `HEAD` adds the commit subject and SHA.

Without a summary, the importer uses the commit subject or file paths. It skips checkpoints with no useful metadata. AgentMemory applies its privacy filters and excludes raw transcripts, prompts and tool inputs and outputs.
