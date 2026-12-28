# Call AgentMemory from Python

[**The AgentMemory 0.9.37 candidate ranked first in six local retrieval comparisons**](../../docs/benchmarks/2026-12-15-retrieval.md) on HotpotQA and LoCoMo against archived peer runs.

Use the Python iii SDK to call the running daemon's memory functions directly. If your process should also handle requests from other agents, see [registering Python, Go and Rust workers](../workers/).

## Run the examples

Start a local daemon with `npx -y @agentmemory/agentmemory@latest`. From a checkout of this repository in a separate terminal, install the matching Python SDK in a virtual environment and run the scripts.

```sh
python -m pip install iii-sdk==0.25.1
python examples/python/quickstart.py
python examples/python/observe_and_recall.py
```

- [quickstart.py](quickstart.py) saves a note and prints the score, memory ID and title of each match. AgentMemory derives the title from the content. To read a complete note, pass its `obsId` in `expandIds` to `mem::smart-search`.
- [observe_and_recall.py](observe_and_recall.py) records a prompt and two tool events. A second session requests context with a 2,000-token budget. The context builder excludes the calling session.

These examples write to project `demo` on the local instance. The default WebSocket URL is `ws://127.0.0.1:49134` and the namespace is `agentmemory-3111`. For another instance, set both `AGENTMEMORY_III_URL` and `AGENTMEMORY_III_NAMESPACE` before running the scripts.

## Functions used by trusted clients

| Function | Purpose | Payload |
| --- | --- | --- |
| `mem::remember` | Save a note | `content`, optional `project`, `agentId` and `concepts` |
| `mem::observe` | Record a session event | `hookType`, `sessionId`, `timestamp` and `data`. Include `project` and `cwd` to create a session on first observation. |
| `mem::context` | Render earlier session context | `sessionId`, `project`, optional `budget` |
| `mem::smart-search` | Find or expand notes | `query` or `expandIds`, optional `project`, `agentId` and `limit` for search |
| `mem::forget` | Delete a note by ID | `memoryId` |

Keep the engine socket private. Use the [REST API](../../README.md#api) for HTTP clients or the [workspace API](../../docs/workspaces.md) for callers with separate permissions.
