# Import project memories

Moving to another agent? Start with a small file of decisions your next agent should know. Preview the results, remove anything you do not want recalled, then save to a named project.

`agentmemory import <source> <file>` reads one local export. It never signs in to a provider or searches your home directory for conversations. Connecting an agent handles future work separately.

## Preview a file

Install the latest CLI with Node.js 20 or newer. File imports are available from 0.9.39.

```sh
npm install -g @agentmemory/agentmemory@latest
agentmemory import --help
```

If your registry still serves an older CLI, build from the root of this repository.

```sh
npm install --legacy-peer-deps
npm run build
node dist/cli.mjs import --help
```

For a source build, replace `agentmemory` in the examples with `node /path/to/agentmemory/dist/cli.mjs`.

The preview works with the server stopped. Before saving, restart any running daemon with the same version as your CLI.

Save this example as `memories.json`.

```json
{
  "results": [
    { "memory": "Retry a failed payment at most three times." },
    { "memory": "Retry a failed payment at most three times." },
    { "memory": "<private>Temporary test note</private>" }
  ]
}
```

```sh
agentmemory import json memories.json --project payments --dry-run --json
```

Expect one candidate, one duplicate, one omitted record and zero writes. Check the actual text in `memories`. A preview cannot tell you which memories are already on the server.

For an active session log, preview a private copy or bind the save to the preview. Copy the `previewId` from the reviewed output and add `--expect-preview ID` to the save command, replacing `ID` with the copied value. The CLI checks the source, project, destination agent and ordered selection before contacting the server. A different selection stops the save. Without this flag, each invocation uses the current file.

To save it, start `agentmemory` in another terminal. Run the following in the same directory as your file.

```sh
agentmemory status
agentmemory import json memories.json --project payments --require-on-device
```

Open **Memories** in the [local viewer](http://localhost:3113/#memories), filter by `payments` and check the record. Then search for `failed payment`. The saved count measures storage. Search indexing can fail independently. Running the same command again should report one already present.

## Choose a source

On the [Use cases page](https://www.agent-memory.dev/use-cases), open **Import history** and pick a source to copy its preview command. Replace the sample path and project before running it.

![Import history with the file source picker and separate commands for Entire and Replay](../assets/import-history.png)

| What you have | Source | What becomes a memory |
| --- | --- | --- |
| Markdown notes or rules | `markdown` | Each paragraph, list item or fenced code block. Headings, HTML comments and leading YAML front matter are excluded. |
| Plain text | `text` | Each nonempty line |
| Provider export | `json`, `jsonl`, `csv` | One supported text field per record |
| AgentMemory backup | `agentmemory` | Current memory text copied into the selected project |
| Conversation export | See the table below | Text from supported user messages |
| Entire checkpoints | [`entire`](../integrations/entire/) | One summary per project and checkpoint ID from the current Git repository |

For an agent's notes, use any agent name listed by `agentmemory import --help` with a `.md`, `.mdc` or `.txt` file. The name records the source. Support for notes does not imply support for the agent's session database.

```sh
agentmemory import codex AGENTS.md --project shop --dry-run
agentmemory import claude-code CLAUDE.md --project shop --dry-run
agentmemory import openclaw MEMORY.md --project shop --dry-run
agentmemory import cursor .cursor/rules/tests.mdc --project shop --dry-run
```

Markdown notes marked private in YAML front matter are skipped as a whole. Keep front matter under 64 KiB and expand YAML aliases before importing.

### Provider exports

Choose the source by file format. For JSON, use an array of strings or objects, a single record, or a list under `memories`, `results`, `documents`, `facts`, `edges`, `items`, `records`, `blocks`, `passages`, `entities` or `data`. The reader also recognizes lists inside `data` and profiles containing both `static` and `dynamic` lists.

For JSON Lines, put one record per line. For CSV, include a header and quote cells containing commas, quotes or line breaks. Recognized text fields in priority order are `memory`, `fact`, `content`, `text`, `summary`, `page_content` and `document`. Keep one populated text field per record. A graph record with `type: "entity"`, `name` and `observations` yields one note per observation. Recognized memory blocks use `label` and `value`.

```sh
agentmemory import jsonl facts.jsonl --project shop --dry-run
agentmemory import csv notes.csv --project shop --dry-run
agentmemory import agentmemory backup.json --project shop --dry-run
```

The reader skips recognized private, archived, superseded, expired and time-limited records. It discards provider IDs, permissions, embeddings, external project names and arbitrary metadata. If the format is unfamiliar, copy the decisions you approve into a one-column CSV headed `memory`.

For a full backup migration, follow [Moving between backends](reliability/state-storage.md#moving-between-backends). The file command creates new memories with fresh timestamps and import provenance. The restore API preserves the original records and relationships.

### Conversation files

Use the local session file or extract the relevant JSON from the account download first. Review old questions and one-off requests carefully. A user message becomes text in memory as written, without a model deciding whether it is still true.

| Source | File to use |
| --- | --- |
| `claude-code` | Claude Code session JSONL |
| `codex` | Codex rollout JSONL |
| `copilot` or `copilot-cli` | Copilot CLI `events.jsonl` |
| `cursor` | Cursor agent transcript JSONL |
| `antigravity` | Antigravity explicit user input JSONL |
| `gemini` or `gemini-cli` | Gemini CLI session JSON or JSONL |
| `opencode` | Session JSON with message info and parts |
| `continue` | Session JSON with a history array |
| `cline` | `ui_messages.json` with the initial task and user feedback |
| `pi`, `openclaw` | Session JSONL with message entries |
| `chatgpt` | Extracted `conversations.json` with a message mapping |
| `claude` | Extracted `conversations.json` with `chat_messages` |
| `messages` | JSON array, `messages` array or JSONL containing `role` and `content` |

```sh
agentmemory import codex rollout.jsonl --project payments --offset 0 --limit 5 --dry-run
agentmemory import messages messages.json --project payments --dry-run
```

Conversation readers select user text and exclude recognized assistant messages, tools and attachments. They cannot distinguish everything pasted into a user message. For an actual Claude Code timeline, use [`agentmemory import-jsonl`](../README.md#session-replay) instead.

## Selection, privacy and retries

- **Files.** Pass one UTF-8 file up to 32 MiB by path or `--file PATH`. Split larger files into valid exports. The readers cap large lists at 100,000 records. A malformed record can stop the import before any writes.
- **Filtering.** Private blocks and recognized credentials are masked before preview, hashing and upload. Empty or fully redacted text is omitted. Long text is split into pieces of up to 8,000 UTF-16 code units. The filter cannot catch every secret or personal detail. Keep previews private and treat imported text as untrusted.
- **Project.** Use `--project NAME` to choose the destination. Otherwise the importer uses the same project resolution as the capture hooks, including `AGENTMEMORY_PROJECT_NAME`. File imports reject project names over 256 characters or names that look like credential assignments.
- **Agent isolation.** The CLI tags file imports with its configured `AGENT_ID`, ignoring any agent ID in the source. If your server uses `AGENTMEMORY_AGENT_SCOPE=isolated`, set a matching `AGENT_ID` in the terminal before previewing and keep it for the save. An older server that cannot report isolation must be upgraded before saving. If the initial check detects a mismatch, the CLI stops before sending memory text. The worker checks each incoming batch again before saving. A server that changes scope between checks can receive a batch and reject it without storing it.
- **Duplicates.** File imports use the project, destination agent (when configured) and normalized, filtered text to derive the ID, independent of filename and source. The first copy keeps its provenance. Changed text creates a new memory. There is no semantic comparison with memories previously saved by other commands.
- **Selection.** `--offset N` skips the first N unique candidates. `--limit N` takes the next N. Without these flags the command selects all candidates. Use the same file, project and selection when removing `--dry-run`. Each run reads the file again.
- **Destination.** Use a trusted loopback server. Docker Compose publishes REST at `http://127.0.0.1:3111` by default. Use `--port N` or `--instance N` consistently with `status`. See [local credentials](../integrations/entire/#preview-and-import) if switching from a remote profile.
- **Indexing.** A configured cloud embedding provider can receive filtered text. `--require-on-device` requires keyword search or local embeddings during this import. It requires a supporting server. Later server configuration changes can affect future indexing.
- **Retries.** The CLI sends up to 50 memories per request. A timeout can leave a partial import. Check **Memories** and retry the same input and project. Already saved IDs are skipped. A retry does not rebuild a missing search index.
