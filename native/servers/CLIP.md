# Verify CLIP image search on an NVIDIA GPU

The image encoder runs in a separate process and stays off by default.
Use a private directory on the GPU machine. The following example uses
Python 3.12, a CUDA 13 compatible driver, and the same CLIP ViT-B/32 weights
on Linux x64 and arm64. Run from the repository root.

## Prepare a local snapshot

If you already have a compatible safetensors snapshot, set
`AGENTMEMORY_CLIP_DIR` to its absolute path and skip the download and
conversion. Keep the model outside the checkout.

```sh
export AGENTMEMORY_CLIP_DIR="$HOME/.agentmemory/models/clip-vit-base-patch32"
export CUDA_VISIBLE_DEVICES=0
uv venv --python 3.12 "$HOME/.agentmemory/clip-venv"
export AGENTMEMORY_CUDA_PYTHON="$HOME/.agentmemory/clip-venv/bin/python"
uv pip install --python "$AGENTMEMORY_CUDA_PYTHON" --index https://download.pytorch.org/whl/cu130 'torch==2.12.1+cu130'
uv pip install --python "$AGENTMEMORY_CUDA_PYTHON" iii-sdk==0.25.1 Pillow==12.3.0 transformers==4.57.3 tokenizers==0.22.2
```

The pinned [OpenAI snapshot](https://huggingface.co/openai/clip-vit-base-patch32/tree/3d74acf9a28c67741b2f4f2ea7635f0aaf6f0268)
provides PyTorch weights. Check the digest before converting them once.
The runtime accepts only local safetensors.

```sh
(
  set -eu
  mkdir -p "$AGENTMEMORY_CLIP_DIR"
  cd "$AGENTMEMORY_CLIP_DIR"
  base=https://huggingface.co/openai/clip-vit-base-patch32/resolve/3d74acf9a28c67741b2f4f2ea7635f0aaf6f0268
  for file in config.json preprocessor_config.json merges.txt tokenizer.json tokenizer_config.json special_tokens_map.json vocab.json pytorch_model.bin; do
    curl -fsSL "$base/$file" -o "$file"
  done
  echo 'a63082132ba4f97a80bea76823f544493bffa8082296d62d71581a4feff1576f  pytorch_model.bin' | sha256sum -c -
  "$AGENTMEMORY_CUDA_PYTHON" - <<'PY'
import torch
from safetensors.torch import save_file

weights = torch.load("pytorch_model.bin", weights_only=True, map_location="cpu")
save_file({k: v.contiguous() for k, v in weights.items()}, "model.safetensors", metadata={"format": "pt"})
PY
)
```

## Run the GPU check

Build both [native servers](README.md#build-and-test) and keep the exported
engine path and binary paths from those instructions.

```sh
node native/servers/check-clip.mjs "$rust" "$blood"
```

This starts a private engine and a CUDA-only encoder. It registers two synthetic
PNG files, saves 512-dimensional embeddings and checks text, reference and
base64 queries. The second worker reads the same data after a restart. The
test repeats in reverse order and checks rejection of changed files, invalid
bytes and an unavailable encoder. It prints the GPU name and cosine scores.
These fixtures verify the data path. They do not measure general image retrieval
quality. CI uses a deterministic encoder and model-free Python checks.

## Use a running private server

Start the server with `AGENTMEMORY_IMAGE_EMBEDDINGS=true`. Run the encoder and
registration commands as the same user with the same home directory. Point
`AGENTMEMORY_III_URL` and `AGENTMEMORY_III_NAMESPACE` at the private engine.
Only join a trusted namespace. The encoder receives queries and image bytes.

```sh
"$AGENTMEMORY_CUDA_PYTHON" native/servers/embed_clip.py --require-cuda
```

Wait for `CLIP_READY`. In a second shell with the same environment, run
`"$AGENTMEMORY_CUDA_PYTHON" native/servers/embed_clip.py --register PATH`.
Send the returned path as `imageRef` to authenticated
`POST /agentmemory/vision-embed`. Query `POST /agentmemory/vision-search`
with exactly one of `queryText`, `queryImageRef` or `queryImageBase64`.
