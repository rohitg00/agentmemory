# GPU embeddings on Linux

The optional MiniLM encoder creates text embeddings for the Node worker. It runs as a separate Python process on the first visible NVIDIA
GPU. No Python process starts by default. This option needs Python 3.12,
uv, a CUDA 13 compatible driver and space for several GB of PyTorch
dependencies. Training and paid model APIs are unnecessary.

Download the three pinned [MiniLM files](https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2/tree/1110a243fdf4706b3f48f1d95db1a4f5529b4d41)
to a private directory. Run this from the checkout or the installed npm
package on the GPU host.

```sh
export AGENTMEMORY_EMBED_DIR="$HOME/.agentmemory/models/minilm-cuda-v1"
export CUDA_VISIBLE_DEVICES=0
mkdir -p "$AGENTMEMORY_EMBED_DIR"
base=https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2/resolve/1110a243fdf4706b3f48f1d95db1a4f5529b4d41
for file in config.json model.safetensors tokenizer.json; do
  curl -fsSL "$base/$file" -o "$AGENTMEMORY_EMBED_DIR/$file" || exit 1
done
encoder=examples/workers/python/embed_cuda.py
AGENTMEMORY_CUDA_PYTHON=$(uv run --python 3.12 "$encoder" --check)
export AGENTMEMORY_CUDA_PYTHON
```

The check verifies the SHA-256 digests, compares a padded batch to a
single input and tests a paraphrase. It prints the GPU and model on
stderr and the resolved Python executable on stdout. It fails if CUDA
is hidden or unavailable. The worker loads weights locally and returns
384 normalized coordinates per text. It accepts up to 32 texts per call
and uses the first 256 tokens of each text.

Start the server with `EMBEDDING_PROVIDER=cuda`. The Node CLI starts
its own engine. In the encoder shell, connect to that same private engine. These
values are for the Node CLI with the default REST port 3111. Substitute
the printed engine URL and namespace for nondefault instances.

```sh
export AGENTMEMORY_III_URL=ws://127.0.0.1:49134
export AGENTMEMORY_III_NAMESPACE=agentmemory-3111
"$AGENTMEMORY_CUDA_PYTHON" "$encoder"
```

Wait for `CUDA_READY` before writing data. Only join a trusted namespace.
The `mem::embed::cuda` function receives private queries and record text.
It does not start a public HTTP listener. Stop the encoder with Ctrl+C.
Use a fresh index when changing embedding models. Existing Node checkpoints
check dimensions and cannot distinguish unrelated models of the same width.

For Docker Compose and Coolify, expose the devices to the container first.
An unset `CUDA_VISIBLE_DEVICES` keeps the runtime default. An empty mask
hides every GPU. Set the mask separately in the encoder shell.

Without the encoder, Node can still serve keyword results. For a fresh index
with existing records, set `AGENTMEMORY_VECTOR_BACKFILL=all` before startup
to opt in to embedding them. Background backfill waits up to two minutes
between retries in total, plus request time, for the encoder to join.
Search and live writes skip those retries. Check `index.pendingVectorBackfill`
and `index.vectorBackfillState` at `/agentmemory/status`. Even an incremental backfill
can require full recovery after a pause. To resume, run `agentmemory stop`,
set `AGENTMEMORY_VECTOR_BACKFILL=all` in the daemon environment, start it
again and reconnect the encoder. Each full recovery start processes up to
`AGENTMEMORY_VECTOR_BACKFILL_MAX` missing records (default 500). Keep the
opt-in on each restart until recovery finishes.

## Optional GPU scoring

To score large candidate sets on the GPU, use a C compiler, matching Node
headers and the NVIDIA driver library `libcuda.so.1`. Set `NODE_INCLUDE_DIR`
to the directory containing `node_api.h` if needed. From the same package
directory you use to launch the daemon, run the following before startup.

```sh
npm run build:vector -- cuda
export AGENTMEMORY_VECTOR_BACKEND=cuda
```

For Docker Compose or Coolify, mount the matching Linux build directory
`native/vector/dist` read-only at `/opt/agentmemory/native/vector/dist`.
Expose the GPU to the AgentMemory service and set
`AGENTMEMORY_VECTOR_BACKEND=cuda` in its environment. The default image
omits the addon.

Restart that installation. Check `index.cudaScoredRows` on the authenticated
status endpoint before and after searching at least 1,024 eligible MiniLM
vectors. Small searches stay on the CPU. To compare backends from a source
checkout, follow `benchmark/native/README.md`.
