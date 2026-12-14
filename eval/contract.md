# Local Add and Search evaluation

Run a clean build and verify the adapter.

```sh
npm run build
node --import tsx eval/runner/contract-check.ts
```

For a longer run, set `AGENTMEMORY_EVAL_KEY` to a separate high-entropy random value of at least 32 characters. Use this same key in the client. Start the service with `node --import tsx eval/runner/contract-serve.ts`. Add `--direct` to disable neighboring and second-source expansion for a controlled comparison.

The command prints its loopback base URL. It attaches an extra worker to a disposable engine and sends the inputs through the built workspace endpoint. It ignores your personal daemon. Use a separate fresh run for every configuration. Interrupting the command stops the worker and removes the sandbox. The service makes no calls to a hosted reader and submits no results.

Send JSON. Use `Authorization: Bearer` with your evaluation key. The adapter also accepts the Token scheme or a single `X-Api-Key` header. The public health response on this loopback server contains no store information.

| Method | Path relative to the printed URL | Body |
| --- | --- | --- |
| GET | `/health` | No input |
| POST | `/add` | `request_id`, `user_id`, `session_id`, `messages` |
| POST | `/search` | `user_id`, `query`, integer `top_k` between 1 and 100, optional `options` |

Each message has a string `role`, nonempty `content` and an optional Unix millisecond `timestamp`. Use at most 512 messages per batch and keep each workspace request below 1 MiB. Supply a stable request ID for each batch. The adapter preserves the exact user boundary, including case and surrounding spaces. Session IDs group evidence. The server stores digests of the three identifiers. A successful Add responds with HTTP 200, `success: true` and all three original identifiers after the workspace write completes. A repeated request under the same user reuses that batch. Changed payloads return 409.

Search returns a `data` array of ranked passages with stable IDs, content, score and a date only when supplied. Options are ignored. Missing evidence yields an empty list. The test exercises a managed restart and immediate reads. The engine's normal file snapshot interval still applies to abrupt power loss.

For a paired study, freeze the workload before querying. Keep answer keys and annotations out of both requests. Record the input hash, response order, latency, errors and size for each call. Compare all systems at the same context limit, and report task success separately from finding source text. A local run does not generate an official score.
