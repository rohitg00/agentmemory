# Remember worked examples

## Save a scoped decision

A developer wants future agents to preserve the rollout order.

```text
memory_save {"project":"app","content":"Run the migration before deploying the app so older replicas can still serve requests.","type":"workflow","concepts":"staging-deploy,migration-ordering"}
```

A successful daemon response includes these fields.

```json
{
  "success": true,
  "memory": {
    "id": "mem_example",
    "project": "app",
    "type": "workflow",
    "concepts": ["staging-deploy", "migration-ordering"],
    "supersedes": []
  }
}
```

Confirm the ID and project. Use the original project when searching later.

## Save a file-specific finding

```text
memory_save {"project":"app","content":"Clients behind a shared proxy hit the same per-IP limit.","type":"bug","concepts":"rate-limiter,shared-ip","files":"middleware/limit.ts"}
```

Read the returned record before saying this replaced an existing bug report.
If a previous ID is listed only in `similarTo`, the earlier note still needs
review.

## A write was interrupted

If the bridge reports local fallback, tell the user which store confirmed
the write. Inspect the intended daemon for the decision before retrying. A
timeout can occur after a server write has already succeeded.
