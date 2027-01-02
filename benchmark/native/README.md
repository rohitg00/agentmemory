# Optional CUDA, Rust and Blood vector scoring

AgentMemory uses Node by default. With an embedding provider enabled, you can
build a local scorer for vector search. The npm package includes source only.
Installation runs no compiler. Use a C compiler and matching Node headers
on macOS or Linux (arm64 or x64). Set `NODE_INCLUDE_DIR` if `node_api.h`
is outside Node's usual include directory.

From the package root, choose one backend and restart the worker with that
setting in its environment or AgentMemory profile.

```sh
# Requires rustc
npm run build:vector -- rust
export AGENTMEMORY_VECTOR_BACKEND=rust
```

```sh
# Requires Blood 0.0.23 on PATH, or BLOOD pointing to the compiler
npm run build:vector -- blood
export AGENTMEMORY_VECTOR_BACKEND=blood
```

Check the worker startup log for `Vector scoring backend`. The binary lives
under `native/vector/dist` in this package. Rebuild after replacing the
package. Unset the variable or select `node` and restart to switch back.

Rust and Blood read six Float32 rows at a time and accumulate in Float64.
Node keeps the index, filters, norms, tie order, top results and persistence.
It also handles widths below 768, incomplete batches and zero norms. If the
module cannot load, the worker warns and uses Node. If scoring fails, Node
recomputes that batch and handles subsequent requests for that index.

## NVIDIA GPUs on Linux

The bundled AgentMemory worker supports CUDA on Linux x64 and arm64. You
need a compatible NVIDIA GPU, a working driver with `libcuda.so.1`, a C
compiler and Node headers. The driver compiles the included PTX. You can
use a driver-only machine without installing the CUDA toolkit.

In the package directory on the GPU host, run the following commands.
Start the same installation you built. A separate `npx` download uses a
different package directory.

```sh
export CUDA_VISIBLE_DEVICES=0
npm run build:vector -- cuda
export AGENTMEMORY_VECTOR_BACKEND=cuda
# Keep your existing embedding provider or opt into the local model.
export EMBEDDING_PROVIDER=local
node dist/cli.mjs
```

The build runs a GPU calculation before installing the module. The worker
uses the first visible device. Set the mask before starting the daemon.
An empty mask or `-1` disables CUDA. If the plugin or GPU is unavailable,
the worker falls back to Node. A failed scan recomputes the same candidates
on the CPU. Unset the backend and restart to return to the default.

This setting only scores vectors. For [GPU embedding generation](../../native/vector/README.md#gpu-embeddings-on-linux),
use `EMBEDDING_PROVIDER=cuda` with the separate local encoder. Either
option works independently. Keyword matching, filtering and ranking stay
on the CPU.
A batch needs at least 256 eligible rows and 1.5 MiB of Float32 data, so a
384-dimensional index needs 1,024 matching rows. Supported widths range
from 128 to 32,768. The worker caches up to 8,192 rows or 32 MiB of vectors
on the GPU, whichever comes first, and scores the remainder on the CPU.
The driver also uses host and device memory. The first query and changes
to the candidate set can cost more than a repeated search.

On a server with authentication enabled, compare `index.cudaScoredRows`
in `GET /agentmemory/status` before and after a search. An increase proves
the GPU completed work. `index.vectorBackend` shows the loaded backend.
Both fields appear when CUDA was requested.

For Docker, expose a GPU to the container and mount the matching Linux
build directory `native/vector/dist` read-only at
`/opt/agentmemory/native/vector/dist`. Set the backend and embedding
provider on the AgentMemory service. The default image contains no GPU
binary and requests no devices.

## Verify in a source checkout

Install development dependencies and build both scorers first. Run these
commands from the repository root.

```sh
npm run build
AGENTMEMORY_TEST_NATIVE=1 npx vitest run test/vector-native.test.ts
node benchmark/native/run.mjs --smoke
node benchmark/native/run.mjs
```

The smoke test requires each backend to load. It exercises authenticated
REST, MCP over HTTP and the built stdio proxy on loopback with deterministic
embeddings and in-memory state. It checks project isolation, vector and
hybrid ordering, updates and removals. No provider account is needed.

For the GPU checks, build AgentMemory and the CUDA scorer, then run

```sh
AGENTMEMORY_TEST_CUDA=1 npx vitest run test/vector-cuda.test.ts
node benchmark/native/run.mjs --cuda --smoke
node benchmark/native/run.mjs --cuda
```

These checks require real CUDA execution. The GPU benchmark alternates Node
and CUDA in six pairs. The CPU benchmark rotates all six execution orders.
Each sample uses 2,048 eligible 3,072-dimensional vectors, 40 warmups and
200 REST queries alternating vector-only and hybrid hits. The JSON reports
all samples and medians. The command fails if a native median exceeds Node
by more than 5% for p50, p95 or CPU per query, or 0.75 MiB for heap plus
array buffers after GC. RSS includes the runtime and loaded libraries and
is reported separately. Run on an idle machine. These timings exclude
provider latency and persistent storage.
