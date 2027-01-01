# Schedule background model calls

To run background model work between 01:00 and 07:00 Moscow time, add these lines to the server's [configuration file](configuration.md#config-file) and restart AgentMemory:

```env
AGENTMEMORY_MAINTENANCE_WINDOWS=01:00-07:00
AGENTMEMORY_MAINTENANCE_TIMEZONE=Europe/Moscow
```

Open **Health → Background maintenance** in the viewer. Outside the window, captured observations are still searchable. Their model work waits in the state store. The worker checks for eligible work on startup and at least every 15 seconds while idle.

The queue is off by default. Setting a window, a health URL or either token limit enables it. Set `AGENTMEMORY_MAINTENANCE_ENABLED=true` for the queue and usage reporting alone. `false` overrides all the controls and returns automatic operations to their usual timing. It does **not** turn off model use. No setting here selects an LLM or enables [automatic observation compression](reliability/compression-recovery.md).

The queue covers automatic compression, session summaries and their recovery, model-based graph and skill extraction, scheduled and session-end consolidation (including reflection), and automatic crystallization. It does not delay foreground reads, writes, embeddings, structural-only graph work or local graph provenance compaction. Direct user requests such as `agentmemory compression --retry`, **Run consolidation now** and manually requested summaries remain separate from this background budget.

If you disable an operation, such as setting `AGENTMEMORY_AUTO_COMPRESS=false`, its queued jobs show **Operation disabled**. They remain in the store. Re-enable the operation and restart to make them eligible again.

## Windows and provider availability

Use one or more comma-separated daily windows in 24-hour time. `22:00-02:00,05:00-06:00` spans midnight and adds a second hour before dawn. The start is inclusive and the end exclusive. Use an IANA time zone; the default is UTC. The local clock determines eligibility, including on daylight-saving transitions. Invalid settings pause queued work and show a configuration error in Health.

For an intermittent model server, use its **non-generating** readiness endpoint. This works with or without a schedule:

```env
AGENTMEMORY_MAINTENANCE_HEALTH_URL=http://localhost:8080/health
AGENTMEMORY_MAINTENANCE_RETRY_MS=30000
```

The worker sends a GET before an eligible batch, without credentials, a prompt or a request body. It accepts only 2xx, does not follow redirects and times out after three seconds. Use a trusted HTTP(S) URL without credentials, query parameters or fragments. Inside Docker, use an address reachable from the container. Without a URL, the worker checks the configured provider and its circuit breaker without making a separate network call.

An unavailable endpoint, a network outage or a transient rate limit leaves work pending. The retry delay doubles from the configured interval (1,000 to 3,600,000 ms; default 30,000) up to one hour. A new window does not bypass provider backoff. Correct persistent errors, such as an invalid key or a malformed model response, before retrying failed work.

## Daily and monthly tokens

```env
AGENTMEMORY_MAINTENANCE_DAILY_TOKENS=100000
AGENTMEMORY_MAINTENANCE_MONTHLY_TOKENS=2000000
```

Each setting is an optional positive integer. The first threshold reached stops new background model calls. Day and month reset at local midnight and on the first of the month, respectively. Work resumes when both limits allow it. The viewer shows the totals and how much was estimated. They apply to the whole daemon, across agents and projects.

These are **stop thresholds**, not a provider billing cap. A call already admitted can finish above the threshold, including provider-internal retries. Provider usage receipts count input and output tokens, including reported cache tokens. When a successful call returns no usage, AgentMemory estimates one token per three UTF-8 bytes of input and output. A failed request with no receipt has unknown cost. `TOKEN_BUDGET` controls injected context separately.

Allow enough time and tokens for a large session summary. It can require several calls to summarize chunks and merge them. If the window closes or the budget runs out partway through, the next attempt can repeat unfinished work.

## Inspect and retry

**Run now** requests one scheduled job outside its window. **Retry** requests one failed job. **Retry all failed** covers all pages, not just the visible page. These actions can spend model tokens. They bypass the schedule for the requested attempt, but still respect availability and token limits. The viewer shows errors, timestamps and retry counts without exposing prompts or provider response bodies.

The authenticated REST endpoints use the same controls:

- `GET /agentmemory/maintenance?offset=0` returns up to 25 jobs, failures first, plus schedule and usage. Use the returned `id` for a single job.
- `POST /agentmemory/maintenance` accepts JSON `{"action":"run","id":"<job id>"}`, `{"action":"retry","id":"<job id>"}` or `{"action":"retry_failed"}`. An accepted request returns HTTP 202 and a count. Already running or completed jobs are not requeued. A count of zero means nothing was eligible.

Pending and failed jobs, backoff and counters persist in the same iii state store as the memories. Jobs store identifiers rather than copies of observations. Old session runs and removed observations are skipped. The last 50 completed jobs are retained. Coordination assumes one AgentMemory worker per store. After an abrupt stop the worker retries interrupted work; it cannot recover an unreported provider charge or guarantee exactly-once billing across a crash.
