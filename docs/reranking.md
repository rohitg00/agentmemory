# Optional local or external reranking

Set `RERANK_ENABLED=true` to rerank the first 20 hybrid-search candidates. Without `RERANK_BASE_URL`, agentmemory uses the local `Xenova/ms-marco-MiniLM-L-6-v2` cross-encoder. The optional `@huggingface/transformers` dependency and model weights are required. The first search can download the model; subsequent searches reuse the loaded model.

To use a Cohere-compatible external endpoint instead, set:

```dotenv
RERANK_ENABLED=true
RERANK_BASE_URL=http://localhost:4000
# Optional for authenticated endpoints; leave commented out to omit
# RERANK_API_KEY="your-reranker-key"
RERANK_MODEL=bge-reranker-v2-m3        # default model
RERANK_TIMEOUT_MS=30000                 # optional; default: 30 seconds, maximum: 170 seconds
```

The endpoint receives at most 20 authorized candidates’ titles and narratives in `POST <RERANK_BASE_URL>/rerank`, with `model`, `query`, `documents`, and `top_n`; it must return Cohere-style `results` entries with `index` and `relevance_score` (a `score` field is also accepted). Responses are capped at 256 KiB before JSON parsing. `RERANK_API_KEY` is sent as a bearer token over HTTPS and loopback HTTP. A non-loopback HTTP endpoint with a configured key is rejected before any request is sent; remove `RERANK_API_KEY` only when intentionally using an unauthenticated HTTP endpoint. HTTP and HTTPS endpoints are supported. HTTP sends queries and candidate text in plaintext, so use it only on a trusted network; use HTTPS over untrusted networks. Authenticated non-loopback endpoints require HTTPS. Configure a base URL without credentials, query or fragment; any API-version path prefix is preserved and `/rerank` is appended automatically. For security, `OPENAI_API_KEY` is reused only over HTTPS, and only when `RERANK_BASE_URL` matches `OPENAI_BASE_URL` (or the default OpenAI URL when that variable is unset).

The local cross-encoder uses the query and document as separate BERT segments. It limits each pair to 512 tokens using longest-first content truncation while preserving both segment separators. Long queries therefore retain document tokens. This is a token limit, not a character limit.

Result order reflects reranking within that candidate window. Candidates after the window keep their original order. The public search score remains the hybrid retrieval score; it is not a model probability. Internally, `rerankScore` records the cross-encoder's raw single logit or the external provider's relevance score, and `rerankPosition` records its position. Equal model scores retain their input order.

Expanded queries first merge their hybrid results, then rerank the merged window once against the original query. Model logits from different queries are not blended with hybrid retrieval scores.

If any candidate fails inference or returns an invalid score, the entire request keeps its original hybrid ordering and scores. External HTTP, timeout, network, malformed-response and invalid-index failures fall back to the local reranker; if the local model is unavailable, the original results are preserved. A failed local model load also preserves those results, and a later search may retry loading after a one-minute cooldown. Concurrent local searches share model loading. Reranking stays disabled unless explicitly enabled.
