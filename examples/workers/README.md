# Hand a decision from Python to Go to Rust

[**The AgentMemory 0.9.37 candidate ranked first in six local retrieval comparisons**](../../docs/benchmarks/2026-12-15-retrieval.md) on HotpotQA and LoCoMo against archived peer runs.

A Python agent records a decision before it stops. After AgentMemory restarts, a Go service can search for the decision and a Rust tool can read the next step. Within the project, only the memory ID needs to travel between the two readers.

Each example is a separate process that registers a function with the [iii engine](https://github.com/iii-hq/iii). The engine is written in Rust. It routes calls by namespace and function name, so each worker can use its own language and dependencies. The bundled TypeScript worker still runs on Node.js and owns the `mem::*` operations. All three examples use that worker's search index, persistence and deletion rules.

| Worker | Function | Input | Output |
| --- | --- | --- | --- |
| [Python](python/record.py) | `example::handoff::record` | `project`, single-line `decision`, `next` | The `id` saved by `mem::remember` |
| [Go](go/main.go) | `example::handoff::find` | `project`, `query` | Up to five matches with `obsId`, `title` and `score` from `mem::smart-search` |
| [Rust](rust/src/main.rs) | `example::handoff::read` | `project`, `id` from a match | The full decision and next step from `expandIds`, or `{"found":false}` |

## Run the end-to-end check

From a source checkout with npm dependencies installed, use macOS or Linux with `uv`, Go 1.24 or newer, and a current stable Rust toolchain with Cargo. Use the iii binary installed by AgentMemory in `~/.agentmemory/bin/iii`, or set `AGENTMEMORY_EVAL_III` to the absolute path of a matching binary. The [engine pin](../../src/version.ts) and all three SDK versions must match.

```sh
npm run build
npm run eval:workers
```

The [runner](../../eval/runner/workers.ts) builds the workers, creates a Python 3.12 environment and starts a disposable daemon with its own home, ports and data. The first run needs access to the package registries. No model key is required.

The check compares the Python write with authenticated REST, stops Python, restarts the daemon and starts the readers. It verifies the full multiline note, project and agent filters, and deletion by ID. It also runs the [standalone Python clients](../python/). These toolchains are optional for normal use and `npm test`.

## Use the workers individually

Use a trusted development daemon. These commands write a real note to that instance. The engine WebSocket allows direct function calls. Keep it private. The project and fixed `handoff-demo` agent ID filter results and do not authenticate the caller. For remote workers, team members or bots with different permissions, use [workspace credentials over HTTPS](../../docs/workspaces.md).

Start AgentMemory with `npm start` in a built checkout. In each additional terminal, set the engine address and namespace for the same instance. The defaults are shown here.

```sh
export AGENTMEMORY_III_URL=ws://127.0.0.1:49134
export AGENTMEMORY_III_NAMESPACE=agentmemory-3111
```

Run one command per worker from the repository root. Each stays connected until you press Ctrl+C. You can start each one only when you need its function.

```sh
uv run --python 3.12 examples/workers/python/record.py
(cd examples/workers/go && go run -mod=readonly .)
cargo run --manifest-path examples/workers/rust/Cargo.toml
```

In another terminal with the same exports, call the functions using the iii CLI. Replace `<obsId>` with the value from the matching Go result.

```sh
agentmemory_example_call() {
  "$HOME/.agentmemory/bin/iii" trigger --engine "$AGENTMEMORY_III_URL" \
    -n "$AGENTMEMORY_III_NAMESPACE" "example::handoff::$1" --json "$2"
}

agentmemory_example_call record '{"project":"atlas","decision":"Use Zephyr for durable order handoffs","next":"Test a cold restart"}'
agentmemory_example_call find '{"project":"atlas","query":"Zephyr"}'
agentmemory_example_call read '{"project":"atlas","id":"<obsId>"}'
```

## Add a worker in another language

Choose a compatible iii SDK, join the same namespace and register your own function name. For example, a release worker could expand selected IDs and turn the decisions into a deployment checklist. Keep the existing `mem::*` names for the bundled worker. Exchange JSON and IDs between workers and leave the state files to AgentMemory.

A client that only needs to save or recall can call the [HTTP API](../../README.md#api) from any language. Agents with tool support can use [MCP](../../README.md#mcp-server).
