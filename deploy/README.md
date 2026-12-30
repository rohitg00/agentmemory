# Docker deployments

[**The AgentMemory 0.9.37 candidate ranked first in six local retrieval comparisons**](../docs/benchmarks/2026-12-15-retrieval.md) on HotpotQA and LoCoMo against archived peer runs.

agentmemory runs on iii 0.25.1 with the `state` 0.22.22 and `http` 0.22.8 registry workers. All image builds use one [`Dockerfile`](Dockerfile), with engine and registry worker pins declared once. Update those build arguments together when promoting a release. Workers are fetched from the iii registry at startup; the `worker-compose.yaml` uses the same Worker Compose format as the CLI.

The container runs `iii compose --up`: Compose owns the engine and supervises `state`, `http`, and the local `agentmemory` worker. There is no legacy embedded engine config, standalone stream, pubsub, or queue worker. The registry worker artifacts are pinned in the compose manifest. Engine and worker state, agentmemory state, generated secret, Compose cache, and logs live on the persistent `/data` volume. For Docker Compose, the volume key is `iii-data`, normally stored as `<compose-project>_iii-data`; set `AGENTMEMORY_DATA_DIR` to a host path to use a bind mount instead. The state worker continues to use `/data/state_store.db`, so the existing 0.22.1 file-based store is read in place without conversion or deletion.

## Ports

| Container port | Service | Use |
|---|---|---|
| `3111` | HTTP worker | REST API, Streamable HTTP MCP at `/agentmemory/mcp` and authenticated SSE at `/agentmemory/viewer/events` |
| `3113` | agentmemory viewer | Browser UI and its authenticated REST proxy |
| `49134` | iii engine | Internal worker WebSocket; never publish it |

There is no stream/WebSocket viewer port. REST CORS defaults to `http://localhost` and `http://127.0.0.1` on both the REST and viewer ports; set `REST_ALLOWED_ORIGINS` to a comma-separated list of exact origins when a trusted browser origin needs access. Keep the viewer behind TLS and set `VIEWER_ALLOWED_HOSTS` to the exact inbound `Host` values (with port where present) and `VIEWER_ALLOWED_ORIGINS` to its browser origins. It requires `AGENTMEMORY_SECRET` for API proxy calls; the viewer prompts for the bearer and keeps it for the browser tab, or on the device when **Remember on this device** is ticked. Inside a container the viewer has to listen on `0.0.0.0` to be reachable through a published port, so it asks for the secret even when the port is published only on `127.0.0.1`. On your own machine, enter the secret once with **Remember on this device** ticked; **forget saved secret** in the viewer footer removes it. The engine worker manager listens only on `127.0.0.1:49134` inside the container; do not expose the engine port.

`III_VERSION`, `STATE_VERSION`, and `HTTP_VERSION` are Docker build arguments; Compose passes their shell or `.env` values through to the shared Dockerfile. `AGENTMEMORY_VERSION` does not select a package version: the application code is built from the checked-out repository, so choose an agentmemory release by checking out its tag/commit and rebuilding. Platform deployments use the code revision selected for that service.

Local Compose binds REST and viewer to loopback. Example with test ports:

```bash
AGENTMEMORY_REST_PORT=3611 AGENTMEMORY_VIEWER_PORT=3613 docker compose up --build -d
```

Open `http://127.0.0.1:3613`, use the persisted secret in `docker compose exec agentmemory cat /data/secret`, and stop with `docker compose down`. `docker compose down -v` deletes the memories and secret. Set `AGENTMEMORY_SECRET` to provide an explicit REST bearer. To use Redis for state, set `AGENTMEMORY_STATE_BACKEND=redis` and `AGENTMEMORY_REDIS_URL=redis://...`; otherwise the persistent file-backed store is used.

## Prebuilt image

For agentmemory inside Docker Sandboxes, use the [`sbx/agentmemory` kit](../README.md#docker-sandboxes) with `sbx run --kit`. The kit is separate from the standalone self-hosting image below.

Each published release is also available as a prebuilt image on Docker Hub, built from this Dockerfile at the release tag for `linux/amd64` and `linux/arm64`:

```bash
docker pull ghumarerohit/agentmemory:<version>
docker run -d --name agentmemory \
  -p 127.0.0.1:3111:3111 -p 127.0.0.1:3113:3113 \
  -v agentmemory-data:/data \
  ghumarerohit/agentmemory:<version>
```

Keep `/data` on a persistent volume: it holds the memories, the generated secret (`docker exec agentmemory cat /data/secret`) and the worker cache. The container fetches the pinned `state` and `http` registry workers on first start, so it needs network access then. Set `AGENTMEMORY_SECRET`, `EMBEDDING_PROVIDER` and the other variables from the sections above with `-e`. The `latest` tag points at the image for the highest stable release version (semver order, prereleases and drafts excluded), so an older, backported or prerelease build never replaces it. Pin a version tag for deployments.

## LLM and embedding providers

A provider key alone turns nothing on. To use LLM summaries, set `AGENTMEMORY_LLM_PROVIDER` (`anthropic`, `openai`, `gemini`, `openrouter`, `requesty` or `minimax`) and that provider's key. For LLM-written observation compression, also set `AGENTMEMORY_AUTO_COMPRESS=true`. To use cloud embeddings, set `EMBEDDING_PROVIDER` and its key. The Compose files forward both selectors to the worker.

## Local embeddings

Set `EMBEDDING_PROVIDER=local` to generate embeddings without an API key. The shared image includes `@huggingface/transformers` and its runtime dependencies; the image build checks that the package loads after pruning development dependencies. Only ONNX native binaries for the image's platform and architecture are retained; other runtime dependencies remain installed. Model weights are not bundled: the first embedding request downloads `Xenova/all-MiniLM-L6-v2` from Hugging Face and requires network access.

## Platform templates

- [Fly.io](fly/README.md) — separate HTTPS listeners for REST (`3111`) and the bearer-protected viewer (`8443` externally → `3113` internally); a 1 GB persistent volume.
- [Railway](railway/README.md) — REST is the default public HTTP service; keep the viewer private or use a TLS-terminating reverse proxy.
- [Render](render/README.md) — REST Web Service with a persistent disk; viewer is reachable only from an SSH tunnel unless you add a separately protected proxy.
- [Coolify](coolify/README.md) — both container ports are exposed only to the proxy network; use the Coolify domain with TLS and bearer authorization.

For any public viewer host, configure the allowed host/origin values to the actual domain. Do not publish a bearer-protected viewer over plain HTTP on an untrusted network. The viewer page itself is public; data/API proxy requests require the bearer.

## Updating and backing up

Change the pins in `deploy/Dockerfile`, rebuild and redeploy, and keep the platform's `/data` volume attached. Back up `/data` before upgrades and before any `down -v`, volume deletion, or secret rotation. The worker cache and engine configuration persist alongside state so restarts do not lose data.

### Migrating from the legacy CLI Docker mode

The current CLI does not start or manage Docker deployments. When a current CLI encounters a legacy Docker lifecycle record, it preserves that record and prints the exact `docker stop ...` command; execute the printed command to stop the old container, then leave the preserved metadata intact. Do not start the new container against the data volume while the old engine still has it mounted.

Keep the old deployment's persistent data volume (normally `iii-data`) or copy the old `/data` contents to a backed-up bind mount. The state worker reads the existing `/data/state_store.db` tree in place; no database export/import is needed. The previous runtime initialized the full volume as UID/GID `65532:65532`; this image performs a one-time recursive ownership migration to `node:node` (UID/GID 1000) and writes `/data/.ownership-migrated-node-v1`. Do not run the old image against the volume after that migration. Back up the whole volume before starting the new image.

The previous platform entrypoints persisted the generated bearer secret at `/data/.hmac`. If no explicit secret or current secret file exists, the entrypoint copies that legacy value to `/data/secret` with mode `0600`; the server then initializes the canonical client credential from it. An explicitly configured `AGENTMEMORY_SECRET` takes precedence and is not written to disk.

Reuse the old Compose project name with `docker compose -p <old-project> up --build -d`. If the old volume has a different name, first inspect it with `docker volume ls` and `docker volume inspect <existing-volume>`, then create `compose.existing-volume.yaml`:

```yaml
volumes:
  iii-data:
    external: true
    name: <existing-volume>
```

With `AGENTMEMORY_DATA_DIR` unset so the service uses the named volume, run `docker compose -f docker-compose.yml -f compose.existing-volume.yaml config` and confirm the resolved volume name before starting with the same `-f` arguments and `up --build -d`. The external declaration fails if that volume is missing rather than creating an empty replacement. Check `/agentmemory/livez`, confirm the old and new memories, and use the same project and file arguments with `down` to stop it. Avoid `down -v` unless deleting that data is intended.
