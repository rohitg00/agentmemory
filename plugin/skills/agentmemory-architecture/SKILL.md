---
name: agentmemory-architecture
description: How agentmemory is built, the iii engine primitives it runs on, its storage model, ports, and the viewer. Use when reasoning about how memory is stored or retrieved end to end, when extending the system, or when answering how agentmemory works under the hood.
user-invocable: false
---

## Quick start

When a saved decision is missing, identify the running instance with
`agentmemory status`. Check its address and tool inventory, then trace the
same project through the appropriate read.

```text
memory_smart_search {"project":"app","query":"billing interval","targetLayer":"memory"}
```

## Why

A local coding agent, a remote service and a scheduled bot can use different
stores on the same server. First identify the path that accepted the write.

## Workflow

1. **Locate the client.** A hook sends observations to the daemon. A personal
   client can save a durable memory explicitly. A workspace client writes
   message batches in its private or team scope. A standalone MCP process in
   fallback mode can write to a separate local store invisible to the daemon.
2. **Trace the request.** Worker Compose runs the pinned iii engine with the
   AgentMemory worker and the state and HTTP workers. HTTP triggers route to
   registered functions. The state worker uses file-backed KV by default.
   Configured installations can use Redis. Check the active data directory
   before diagnosing an empty store.
3. **Match the read.** Use `memory_smart_search` for compact hits and expansion,
   `memory_recall` for a fixed context budget, and `memory_lesson_recall` for a
   correction. Hooks and session summaries are independent of explicit writes.
   Use `workspace_search` and `workspace_get` with the original workspace scope
   for message batches. Team grants apply per operation.
4. **Inspect ranking.** Personal keyword retrieval works without an API key.
   Personal semantic recall needs an embedding provider. `EMBEDDING_PROVIDER=local`
   uses a one-time model download. Workspace hybrid ranking instead needs a
   trusted worker registered as `workspace::embed`. A worker can implement
   the contract in any language with a compatible iii SDK.
5. **Verify deployment.** Default REST, viewer and internal engine ports are
   `3111`, `3113` and `49134`. Check `--port` or `--instance` overrides. The
   viewer uses the REST service for authenticated updates. Keep the engine,
   viewer and administrator credentials private. Expose only required routes
   through HTTPS to remote clients.

## Data boundary

On a local installation, capture and keyword search require no hosted model.
Check the daemon address, enabled providers, Agent SDK fallback, storage
backend, sync peers and receiving host before describing where text travels.
External models can receive selected data. Workspace workers may read private
text, and a registered embedding worker must be trusted for the whole instance.

## Anti-patterns

WRONG: Enable a remote model because the viewer is missing a workspace message.

RIGHT: Read the batch with its workspace token, project, team and source ID.

## Checklist

- The write and read used the same store and authorized scope.
- The active runtime, model settings and data destinations are identified.

## See also

Use `agentmemory-config` for ports and features, `agentmemory-hooks` for
capture and `agentmemory-workspaces` for private and team workflows.

## Troubleshooting

[Connection and credential checks](TROUBLESHOOTING.md).
