# @agentmemory/fs-watcher

[**The AgentMemory 0.9.37 candidate ranked first in six local retrieval comparisons**](https://www.agent-memory.dev/benchmarks#retrieval) on HotpotQA and LoCoMo against archived peer runs.

Filesystem connector for agentmemory. Watches one or more directories and sends observations about detected changes to the running agentmemory server.

Part of the data-source-connectors effort tracked in issue #62.

## Install

```bash
npm install -g @agentmemory/fs-watcher
```

Or run without installing:

```bash
npx @agentmemory/fs-watcher ~/work/my-repo
```

## Usage

```bash
# CLI args win over env.
agentmemory-fs-watcher ~/work/my-repo ~/notes

# Or set env once in your shell.
export AGENTMEMORY_FS_WATCH_DIRS=~/work/my-repo,~/notes
export AGENTMEMORY_URL=http://localhost:3111
export AGENTMEMORY_SECRET=...   # only if the server requires auth
agentmemory-fs-watcher
```

The watcher sends a `post_tool_use` observation with `data.changeKind` set to `file_change` or `file_delete`. It reports a deletion when the path is missing (`ENOENT`) or a file has replaced a parent directory (`ENOTDIR`). If a permission or I/O error prevents checking the file, the watcher logs a warning and skips that event.

Text previews include up to 4 KB in `data.content`. Larger files set `data.truncated` to `true`. Set `AGENTMEMORY_FS_WATCH_ALLOW_BINARY=1` to preview other file types.

Session id and project are required by the observe endpoint — set them via env, or the watcher generates a per-process `fs-watcher-<ts>-<rand>` session id and uses the first root's directory name as the project.

Requires Node.js **>=20 LTS**. Recursive `fs.watch` needs Node 19.1.0+ on Linux; Node 20 is the minimum supported LTS line.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `AGENTMEMORY_FS_WATCH_DIRS` | — | Comma-separated list of directories to watch |
| `AGENTMEMORY_FS_WATCH_IGNORE` | — | Comma-separated regex patterns to ignore (applied to relative paths) |
| `AGENTMEMORY_FS_WATCH_ALLOW_BINARY` | `0` | `1` to include binary files in the preview read |
| `AGENTMEMORY_URL` | `http://localhost:3111` | Server URL. Use HTTPS for remote servers or HTTP on loopback. Redirects are refused. |
| `AGENTMEMORY_SECRET` | — | Bearer token, required if the server has `AGENTMEMORY_SECRET` set. |
| `AGENTMEMORY_PROJECT` | — | Optional project label attached to each observation |
| `AGENTMEMORY_SESSION_ID` | — | Optional session id to attribute observations to |

## Defaults

Ignored out of the box: `.git/`, `node_modules/`, `dist/`, `build/`, `.next/`, `.turbo/`, `coverage/`, `.DS_Store`, `*.log`, `*.lock`. Extend with `AGENTMEMORY_FS_WATCH_IGNORE`.

Text extensions read for preview: common source, config, and docs (`.ts/.js/.py/.go/.rs/.md/.yaml/...`). Unknown extensions are recorded as a path-only observation without content.

Writes are debounced 500 ms per path so a stream of saves from your editor becomes a single observation.

## Startup

The `watching` message means Node accepted the directory. The operating system can still miss changes during startup, especially on macOS. The first named event in each root triggers a single `receiving events for` message, even if the file is ignored. An idle directory can stay silent indefinitely.

For automated checks, write to a disposable `.lock` file you own in each test root until that root reports an event. Set a timeout, then make the change you want to observe. The watcher never creates probe files itself. Filesystem events are best effort and the watcher does not replay missed changes.

## Notes

- Uses Node's built-in `fs.watch` with `{ recursive: true }`. Works natively on macOS, Linux, and Windows 10+. No native deps.
- If `fs.watch` errors on a specific root (permission, platform quirk), the watcher logs and continues on the others.
- The process must keep running. Use a process manager (`launchd`, `systemd`, `pm2`) to supervise it.
- This connector is intentionally one-way: it writes observations and never reads the agentmemory store.
