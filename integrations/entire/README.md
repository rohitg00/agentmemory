# Import Entire checkpoints

Save the reasoning behind a change as a project memory. Each imported checkpoint becomes one `fact` in the project's **Memories** tab.

You need Git and the Entire CLI on your `PATH`. To try the importer before its npm release, run `npm install --legacy-peer-deps && npm run build` in this AgentMemory checkout. Use `node /path/to/agentmemory/dist/cli.mjs` in place of `agentmemory` in the examples below.

## Preview and import

Run this inside the repository where you use Entire. The preview works with AgentMemory stopped and writes no memories. Entire may fetch checkpoint data from its configured remote.

```bash
agentmemory import entire --dry-run --json
```

The preview covers the latest 10 checkpoints Entire lists for this repository. Review it before importing.

**Check where checkpoint text goes.** The CLI sends the import to a loopback AgentMemory server. If that server uses cloud embeddings, it can send filtered titles, concepts and content to the configured provider for indexing. Cloud embeddings are off by default.

Start `agentmemory` from the same build in a second terminal. Run `agentmemory status` against that instance to check its embedding mode. If the mode is unknown, check the server address and credentials before continuing.

For on-device indexing, add `--require-on-device` to each save. Use keyword search (leave `EMBEDDING_PROVIDER` unset) or start a fresh instance with `EMBEDDING_PROVIDER=local`. The CLI checks for server support and rejects cloud providers before sending text. The receiving worker checks the provider again before saving. Use the same build throughout the import. This option applies to indexing during import. It cannot restrict later indexing if you reconfigure the server.

Switching providers on an existing store can prevent startup if the old vectors have a different dimension. Back up the store first. Use keyword search to keep the existing vectors, or rebuild the index for the new provider and [verify vector recovery](../../docs/reliability/source-and-vector-recovery.md) before relying on semantic search.

Use a local server you trust. Before sending checkpoint text, the importer checks that the listener identifies itself as AgentMemory and that the local credential can read the embedding configuration. These checks catch a wrong port or a denied request. They cannot authenticate a malicious service pretending to be AgentMemory.

If you usually connect to a remote `AGENTMEMORY_URL`, select a local server explicitly with `--port 3111` or a numbered instance such as `--instance 1`. Use the same option for `status`. When switching from a remote profile, these commands use credentials paired with the selected local URL or fall back to the stored local secret. Both flags target `http://localhost:<port>`. A credential for `127.0.0.1` or `[::1]` stays with that address. To select a specific address, set `AGENTMEMORY_URL` and its matching `AGENTMEMORY_SECRET` together in your shell and omit both flags.

With Docker Compose, set `AGENTMEMORY_URL` to the published REST address (default `http://127.0.0.1:3111`) and use the matching `AGENTMEMORY_SECRET`. The viewer on port 3113 requires authentication before it will forward the initial liveness check, so imports through that port stop before sending credentials or checkpoint text.

Back in the repository, replace the example ID with a full checkpoint ID from the preview (12 hexadecimal characters or a 26-character ULID).

```bash
agentmemory import entire --checkpoint a1b2c3d4e5f6 --require-on-device
```

To import a batch, use `--limit` instead of `--checkpoint`. The limit can be 1 to 50. The importer uses the same project name as AgentMemory hooks. It respects `AGENTMEMORY_PROJECT_NAME` and groups Git worktrees under the main repository name. Use `--project` to override it.

```bash
agentmemory import entire --limit 5 --project payments --require-on-device
```

## Verify storage and search

The saved count (`imported` in JSON) confirms storage. Indexing can fail separately. Open [Memories](http://localhost:3113/#memories) on the default instance with the search box empty and filter by project to confirm the record exists. Then search for a distinctive phrase from its title or summary.

If the record is present but missing from search, check the server logs for `Import indexing failed`. Restart the same instance to rebuild its keyword index. Check **Health → Keyword rebuild** in the viewer and try the search again. Repeating the import skips saved checkpoint IDs and does not reindex them.

If a request times out, some records may already be saved. Check the project in **Memories** before retrying. Use `--checkpoint` with the same IDs from your preview, one at a time, and the same project. A new `--limit` run can select different checkpoints.

## Run through Entire

A global npm install of a build containing this integration puts `entire-agentmemory` on your `PATH`. Entire CLI v0.14.1 can run the same importer with the same options.

```bash
entire agentmemory --dry-run
```

For notes, provider exports or messages from a conversation, use the [file import guide](../../docs/import.md).

## What gets saved

AgentMemory uses the checkpoint summary's intent, outcome and notes about the repository, workflow and code when available. It includes repository-relative paths for touched files. A matching `Entire-Checkpoint` footer in the Git history reachable from `HEAD` adds the commit subject and SHA.

Without a summary, the importer uses the commit subject or file paths. It skips checkpoints with no useful metadata. AgentMemory applies its privacy filters and excludes raw transcripts, prompts and tool inputs and outputs.
