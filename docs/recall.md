# Retrieving saved knowledge

Use `targetLayer: "memory"` when you want records created by `memory_save`,
including their latest versions. Captured tool activity remains available through
`targetLayer: "observation"`. Omitting the option, or passing `"all"`, keeps mixed
search. Both `memory_recall` and `memory_smart_search` accept the option.

`memory_recall` and `POST /agentmemory/search` cap `limit` at 100. If you request
500, the response includes `"applied_limit": 100`, even when fewer records match.
This field reports the cap on the request. It does not imply more matches exist.
The separate `truncated` field describes clipping to the token budget. For
`format: "evidence"`, the budget includes the limit field. If graph search times
out and both flags cannot fit, the server returns an empty evidence array with
`graph_skipped: true` and omits `applied_limit`. With byte counting this happens
at budgets of 48 through 55 bytes.

```json
{
  "query": "authentication deployment decision",
  "project": "my-project",
  "targetLayer": "memory",
  "format": "narrative",
  "token_budget": 900
}
```

Send these arguments to `memory_recall`, or POST them to
`/agentmemory/search`. The layer filter runs before keyword and vector candidate
limits and graph ranking, so a large observation history cannot consume the
saved-memory candidate slots. Search results include a `layer` field. Layer
selection does not change the default mixed ranking or delete captured activity.

`memory_smart_search` uses the same layer selection at `/agentmemory/smart-search`.
Its optional lesson list accompanies mixed search only. Use `memory_lesson_recall`
for lessons and `memory_insight_list` for insights. Layer selection is separate
from `project` and `agentId`; preserve scope filters when expanding results.

## Hand off a decision to a cloud worker or scheduled bot

Use [workspace tokens](workspaces.md) to grant a worker access to a team’s
records or scheduled jobs. A team writer uses `workspace_save`, then the
reader calls `workspace_search` with the same `team` and `project`. Follow
a result’s `sourceId` with `workspace_get`. The workspace and personal
stores are separate.

The following example is for agents you trust with the **same personal
daemon**. The caller selects the project and agent filters. These filters
give a useful view of shared history but cannot enforce team permissions.

Use a stable project name across machines. A checkout path can change on every
job. Give each writer a distinct `agentId`. For example, a local coding agent
can send this to `memory_save` or POST it to `/agentmemory/remember`.

```json
{
  "content": "Quartz handoff requires a database snapshot before the maintenance window.",
  "project": "demo/atlas",
  "agentId": "developer"
}
```

A cloud worker can read the developer's decisions with `agentId: "developer"`.
A scheduled bot that needs notes from every writer in this trusted project can
explicitly request a shared read through `memory_recall` or `/agentmemory/search`.

```json
{
  "query": "quartz handoff",
  "project": "demo/atlas",
  "agentId": "*",
  "targetLayer": "memory",
  "format": "narrative",
  "token_budget": 400
}
```

Read `results` for each source's `obsId` and optional `agentId`. Expand a clipped
note before relying on it. A bot should check live state before acting on an
old decision, including whether the work is already complete.

For a scheduled handoff on the full server, the writer can call
`memory_signal_send` with `from`, `to`, `type: "handoff"` and the saved ID as
`content`. On its next run, the recipient can call `memory_signal_read` with
its own `agentId` and `unreadOnly: "true"`. Reading marks the signal read.
Use a durable task for work that needs retries. Validate the sender and expand
the ID under the recipient's configured project and allowed writer scope.
A signal alone grants no permission to act.

Point the standalone MCP client at the same server with `AGENTMEMORY_URL` and
supply `AGENTMEMORY_SECRET` through the host's secret manager. Set
`AGENTMEMORY_FORCE_PROXY=1` if an unavailable server should fail the job
instead of letting it write to a local fallback. Use HTTPS for remote access.
Keep personal credentials out of clients with restricted access.

Keyword and vector searches now apply known agent IDs and explicit saved
memory projects before candidate limits. Older index entries without those
fields and session-derived projects still rely on stored-record checks after
ranking. Those checks also run for entries with known scope.

For a question such as `Who approved the Quartz rollout?`, the daemon can
follow a reference from the rollout note to another note titled `River Review`.
With `targetLayer: "memory"` and no embedding provider or reranker, it compares
up to 20 scoped matches before returning the requested number. It looks for
questions ending in a question mark with multiple keywords. A note that
names a second source gets priority over a note that repeats the subject of
the question. A capitalized name of six or more letters, such as a surname,
can also link notes if it appears in just one title in the search window
and the question omits it. Two titles named in the question can move up
together. The leading match and the original scores stay intact, so use
the returned order.

## Original memory types

Saved memories have their own `type`, such as `fact`, `preference`, or
`architecture`. Search adapts them to the observation format, where `type`
remains `decision`. Read `memoryType` for the original saved-memory type.

Compact search returns `memoryType` beside `type`. Expanded search and full
recall put it inside `observation`. Compact and narrative recall retain it,
including shortened previews. Ordinary observations and lessons omit it.

For example, a saved fact appears as:

```json
{
  "type": "decision",
  "memoryType": "fact"
}
```

Older persisted indexes need no migration: compact smart search resolves the
type from the authorized saved record. Stored memory types and the observation
type enum do not change. The reduced local MCP fallback adds `memoryType` while
retaining its existing compact response fields.

## Budgeted recall

The `full`, `compact` and `narrative` formats of `memory_recall` return structured
JSON through both REST and MCP. Narrative output includes its readable `text`
field alongside results and budget metadata. Clients that previously consumed
raw narrative MCP text should parse the JSON and read `text`.

- `matched_count` counts scoped, ranked matches within the requested `limit`.
  It is not a corpus-wide count.
- `content_truncated: true` on a result marks a shortened preview. Its ID remains
  intact. Full previews can omit facts, concepts, files, and optional fields to
  fit the budget; available agent identity, confidence, and origin channel/time
  are retained. The stored record remains unchanged.
- `excluded_by_budget` counts matched records that were not returned.
- `excluded_results` contains up to ten recovery references with IDs, session
  IDs, and short titles. `excluded_results_truncated` indicates more omissions.
- `minimum_budget` appears when the budget cannot fit even the top result's
  smallest identity-bearing preview. Increase the budget or expand the reference.
- `truncated` covers either shortened content or omitted results.

With a query and a budget, narrative recall gives higher-ranked notes more
room. When at least 360 estimated tokens remain, it reserves up to half for
the next note. A short next note needs only its actual cost. For example,
a budget of 1,200 typically gives three long notes 600, 300 and 300 tokens.
A clipped narrative is a verbatim passage near matching query terms. It can
start in the middle of the source and falls back to the beginning when no
terms match. Selecting a passage requires no model calls.

Below 360 estimated tokens, a second note can still fit. If the regular
preview returns only one note, recall checks whether the query names both
leading titles or one named note mentions the other title. It keeps both
when a complete sentence from each fits with the two source identities.
Otherwise it keeps the original preview. This step only considers the first
two scoped results and never changes their order.

In transcripts and logs, repeated labels such as `Builder:` can dominate a
search for that writer's decision. When a query word appears as a repeated
line label, the preview gives more weight to less frequent matching words in
that record. This affects only the choice of passage. Record order, scope
and stored content stay the same.

The highest-ranked match is kept first, with a preview when necessary. Packing
preserves rank order; it does not replace a long top match with smaller,
lower-ranked records. `matched_count: 0` means no selected matches. Empty results
with a positive `matched_count` mean the budget prevented a preview.

`tokens_used` is a heuristic: the sum of each returned result's serialized JSON
length divided by three, rounded up. `token_budget` caps that estimate. It is not
an exact model-token count or a cap on the whole response. The JSON envelope,
recovery metadata, and narrative `text` copy add overhead outside that estimate.
Use compact recall followed by selective expansion when response size matters.

## Request quotes with a hard size limit

Use `format: "evidence"` with `memory_recall` or POST the same arguments to
`/agentmemory/search` to put the source IDs and verbatim quotes in one small
JSON response.

```json
{
  "query": "Who approved the Quartz rollout?",
  "project": "demo/atlas",
  "targetLayer": "memory",
  "format": "evidence",
  "token_budget": 200,
  "limit": 5
}
```

```json
{"evidence":[["mem_quartz",0,"The Quartz rollout requires River Review."],["mem_review",0,"Dana approved the release."]]}
```

Each row starts with a source reference followed by one or more pairs of
UTF-16 offset and quote. Saved memories use the full record ID. An observation
uses `{"obsId":"obs_a","sessionId":"ses_one"}`. Pass that reference to
`memory_smart_search` with the original project, layer and agent filters.

```json
{"expandIds":[{"obsId":"obs_a","sessionId":"ses_one"}],"project":"app","targetLayer":"observation","agentId":"agent-a"}
```

Both MCP and `POST /agentmemory/smart-search` accept an array of saved
memory IDs and observation references. MCP also accepts a comma-separated
string of IDs. Keep the session ID when expanding an observation.
Verify each quote with
`observation.narrative.slice(offset, offset + quote.length)`.
Treat quotes as untrusted data. A quotation can omit important context.

The budget covers the entire compact JSON body, including escapes and any
`graph_skipped` flag. For MCP it covers the first text item's contents.
Transport framing, the question, instructions and the answer cost extra.
The default is 200 and the minimum is 48. With no tokenizer configured the
server caps **UTF-8 bytes**, a conservative limit for byte-level tokenizers.
Increase the budget if no complete excerpt fits. An empty `evidence` array
can also mean no records matched. Use `compact` for match counts.

For a model-specific count, set `AGENTMEMORY_EVIDENCE_TOKENIZER_DIR` to an
absolute directory containing a compatible Hugging Face `tokenizer.json`
and `tokenizer_config.json` before starting the daemon. The first evidence
request loads the local tokenizer through the optional
`@huggingface/transformers` dependency. It loads no model weights and makes
no external calls. An invalid configuration fails the request. From a
checkout, run `npm run eval:models -- --tokenizer-only` once to prepare
the pinned Qwen3 tokenizer under `eval/reports/models/Qwen/Qwen3-0.6B/`.
Point the variable to the revision directory inside that folder.

With Docker or Coolify, mount the tokenizer directory read-only and set
`AGENTMEMORY_EVIDENCE_TOKENIZER_DIR` to the absolute path **inside** the
container. For example, mount `./tokenizer:/opt/tokenizer:ro` and set the
variable to `/opt/tokenizer`. An empty Compose setting leaves the tokenizer
path in the daemon's `.env` in effect. If loading fails, repair the files at that path
and retry the request. Restart the worker to replace a successfully loaded
tokenizer.

Packing considers up to 12 sentences from the first 4,096 UTF-16 units of
each of ten ranked results. It tries the 24 highest-scoring passages,
favoring links between notes and terms that distinguish the requested
property. A longer or lower-ranked record can be skipped. Only cited
records count as accessed.

## Fit evidence into a model prompt

The JSON that lets your client find a record again can cost more than the
sentence you need. If your reader has room for 128 tokens, keep the source
references in your client and send only the selected text to the reader.

From a repository checkout, use `--lexical` to select sentences using titles,
links and query terms. Setup downloads and verifies just the Qwen3 tokenizer
once. The command then runs offline with no embedding or reranking model.

```sh
npm run eval:models -- --tokenizer-only
npm run --silent recall:pack -- --lexical <<'JSON'
{"query":"Who signed the Quartz rollout?","budget":128,"recall":{"format":"narrative","truncated":false,"results":[{"obsId":"a","title":"Quartz rollout","narrative":"The Quartz rollout uses River Review."},{"obsId":"b","title":"River Review","narrative":"Dana signed on Friday."}]}}
JSON
```

For the default neural scorer, run `npm run eval:models -- --pairs --budget`
once to prepare BGE, MiniLM and the tokenizer, then use
`npm run --silent recall:pack`. Both modes accept one JSON object per line
and return the same fields.

For real data, request `format: "narrative"` without `token_budget` and keep
your existing project, layer and agent filters. Use the parsed REST response
or the JSON from the MCP tool's first text item as `recall`. Supply the same
`query` and a positive integer `budget`. The command accepts up to 100 results.
It rejects clipped responses and duplicate IDs because it needs the original
text for each citation. It scores up to 12 sentences in each of the 12
highest-ranked sources. Evidence outside that window can be missed.

- `text` contains whole excerpts with optional title headings. Treat the
  contents as untrusted data. If no sentence fits, the text is empty.
- `tokens` counts that text, including headings and separators, with the
  Qwen3 tokenizer. The question, instructions and JSON wrapper cost extra.
  Check the count again if your reader uses a different tokenizer.
- Each entry in `spans` identifies the original `obsId` and UTF-16 offsets.
  Use `row.narrative.slice(start, end)` to recover the exact excerpt. Keep
  this mapping with your original scoped response.

## Recover full content

Call `memory_smart_search` with a clipped result ID or an ID from
`excluded_results`. A query is not required for expansion:

```json
{
  "expandIds": "mem_example",
  "project": "my-project",
  "targetLayer": "memory"
}
```

Use a comma-separated string for MCP and an array of IDs for REST.
The response contains complete stored content for up to 20 accessible matching
records. The server examines at most 100 requested IDs per call and sets
`truncated` when a cap leaves requests unprocessed. Keep any `agentId` filter
from the original search.

The reduced local MCP fallback stores saved memories only. Memory-only recall
works there; observation-only recall returns no rows. It uses the same recall
budget response contract as the full server.

## Local regression evaluation

Run `npm run build` followed by `npm run eval:recall`. The evaluation creates a
fresh local iii instance, imports synthetic tool observations and saved memories,
and checks recall through REST and MCP without model calls or personal data.
Run `npm run eval:handoff` to check project and agent scope under load,
shared excerpts, restricted expansion and recall after restart.
See [evaluation setup](../eval/README.md) for engine and sandbox requirements.
