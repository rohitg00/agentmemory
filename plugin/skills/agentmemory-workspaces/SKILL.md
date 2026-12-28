---
name: agentmemory-workspaces
description: Guides private and team memory, evidence checks and job handoffs across local agents, cloud workers and scheduled bots. Use when a client offers workspace tools, an agent needs its own token, a team shares decisions or a worker needs to claim and resume a job.
user-invocable: false
---

## Quick start

For a team member asking which billing decision applies to a release, search the
authorized project on the workspace connection.

```text
workspace_search {"project":"release","team":"atlas","query":"billing decision","groupBy":"session","limit":3}
```

To read the surrounding text, replace the example ID and offsets below with
`sourceId`, `message` and `start` from one result.

```text
workspace_get {"project":"release","team":"atlas","id":"SOURCE_ID","window":{"message":1,"start":0,"before":2,"after":2}}
```

## Why

The token identifies the caller. The exact project and optional team select the
records. Omitting `team` selects that caller's private workspace. Personal
`memory_save` records and the legacy team feed are separate stores.

## Workflow

1. **Connect.** Use the administrator-provisioned workspace bearer token with
   Streamable HTTP at `/agentmemory/workspace/mcp`. For the standalone stdio
   process, set `AGENTMEMORY_URL` to the server origin and supply
   `AGENTMEMORY_WORKSPACE_TOKEN` through the host's secret store. Use HTTPS
   outside loopback. Keep personal credentials out of this connection.
2. **Check the scope.** Carry the same `project` and `team` through every call.
   An advertised tool can still require a grant. A 403 means access was denied.
   Stop and report the missing permission. Never switch scope to bypass it.
3. **Verify the evidence.** Read the original messages before citing a summary
   or a related passage. Follow `supersededBy` for a newer decision. Search with
   `session` for more detail. Use `exclude` with passage IDs to avoid repeats.
   Lexical ranking works without a model. Hybrid requires an embedding worker.
4. **Record an authorized decision.** Reuse the same `eventId` and payload for
   retries by the same principal in the same scope. Without an `eventId`,
   retrying creates a new record even after deletion. Use a fresh ID for a
   new decision.

   ```text
   workspace_save {"project":"release","team":"atlas","eventId":"billing-37","session":"review","messages":[{"role":"user","content":"Keep monthly billing for the pilot."}]}
   ```

5. **Correct or forget.** To replace a decision, include `supersedes` with the
   earlier batch ID on a new save. Shared corrections need write and forget
   grants. Old versions remain retrievable by ID. For an explicitly approved
   deletion use `workspace_forget` with the exact batch ID. Forgetting a
   replacement does not restore the previous version or remove backups.

### Scheduled handoff

For different principals, use the same `team` and `project` on every call.
The coordinator needs the team's `schedule` grant and the worker needs `run`.
For a private job, omit `team` and use the same principal and project throughout.

1. An authorized coordinator uses `workspace_schedule` with a stable `eventId`,
   an instruction in `content`, absolute Unix millisecond `runAt` and `expiresAt`,
   and optional named `requirements`. An external scheduler runs the worker.
2. Call `workspace_claim` from the worker. A null `job` means stop. Keep its
   `receipt` private. Check the job ID against downstream records before replaying
   any effect. A lease can expire and work can be redelivered.
3. Call `workspace_check` with `id` and `receipt` before acting. Verify current
   instructions, revision and permissions. Renew before `leaseUntil` if needed.
   Stop on a lost lease. After steering, recheck the revision and rerun checks.
4. Send `workspace_checkpoint` with the current revision and step, observed
   `progress`, `next` and `checks` containing name, passed and evidence. Keep
   secrets, transcripts and private reasoning out. Use the returned step in
   `workspace_ack` only after all required checks pass for this revision.

## Anti-patterns

WRONG: Pass the daemon secret to a cloud agent after a workspace call fails.

RIGHT: Verify the intended principal's grant. Keep the private and team
connections separate from the administrator's tools.

## Checklist

- The scope and source batch match the requested decision.
- A changed event has its own ID. Retries preserve the original ID.
- The worker checked its lease and verified effects before acknowledging.

## See also

Use `agentmemory-mcp-tools` for personal tools and `agentmemory-rest-api` for
HTTP. For direct HTTP, POST to `/agentmemory/workspace` with `op` set to the
operation without the `workspace_` prefix. Omit `op` from MCP arguments.

## Reference

[Tool parameters](REFERENCE.md) and [connection recovery](TROUBLESHOOTING.md).
