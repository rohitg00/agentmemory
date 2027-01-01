# /// script
# requires-python = ">=3.12,<3.13"
# dependencies = ["iii-sdk==0.25.1", "torch==2.12.1+cu130", "transformers==4.57.3", "tokenizers==0.22.2"]
# [tool.uv.sources]
# torch = { index = "pytorch" }
# [[tool.uv.index]]
# name = "pytorch"
# url = "https://download.pytorch.org/whl/cu130"
# explicit = true
# ///
"""Trusted, opt-in CUDA text encoder for one private AgentMemory namespace."""

import argparse
import hashlib
import os
import signal
import sys
from pathlib import Path
from threading import Event, Lock

import torch
from iii import InitOptions, register_worker
from tokenizers import Tokenizer

MODEL = "all-MiniLM-L6-v2-cuda-v1"
ASSETS = {
    "config.json": "953f9c0d463486b10a6871cc2fd59f223b2c70184f49815e7efbcab5d8908b41",
    "model.safetensors": "53aa51172d142c89d9012cce15ae4d6cc0ca6895895114379cacb4fab128d9db",
    "tokenizer.json": "be50c3628f2bf5bb5e3a7f17b1f74611b2561a3a27eeab05e5aa30f411572037",
}


def encoder(directory: Path):
    if not torch.cuda.is_available():
        raise RuntimeError("CUDA unavailable. Check the driver and CUDA_VISIBLE_DEVICES.")
    for name, expected in ASSETS.items():
        with (directory / name).open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != expected:
                raise ValueError(f"Unexpected checksum for {name}")

    # PyTorch's default cache path requires a passwd entry even for eager inference.
    if "TORCHINDUCTOR_CACHE_DIR" not in os.environ and os.environ.get("HOME"):
        os.environ["TORCHINDUCTOR_CACHE_DIR"] = str(Path.home() / ".cache" / "agentmemory" / "torchinductor")
    os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")
    from transformers import BertModel

    torch.set_num_threads(1)
    tokenizer = Tokenizer.from_file(str(directory / "tokenizer.json"))
    tokenizer.enable_truncation(max_length=256)
    tokenizer.enable_padding()
    model = BertModel.from_pretrained(directory, local_files_only=True, use_safetensors=True).eval().to("cuda")
    lock = Lock()

    @torch.inference_mode()
    def embed(data: dict) -> dict:
        texts = data.get("texts") if isinstance(data, dict) else None
        if not isinstance(texts, list) or not 1 <= len(texts) <= 32 or not all(
            isinstance(text, str) and 0 < len(text) <= 4096 and text.strip() for text in texts
        ):
            raise ValueError("Expected 1 to 32 nonblank texts of at most 4096 characters each")
        # Limit activation memory even when several workers search at once.
        if not lock.acquire(timeout=1):
            raise RuntimeError("CUDA encoder busy")
        try:
            batch = tokenizer.encode_batch(texts, is_pretokenized=False)
            ids = torch.tensor([row.ids for row in batch], device="cuda")
            mask = torch.tensor([row.attention_mask for row in batch], device="cuda")
            states = model(input_ids=ids, attention_mask=mask).last_hidden_state
            pooled = (states * mask.unsqueeze(-1)).sum(dim=1) / mask.sum(dim=1, keepdim=True)
            vectors = torch.nn.functional.normalize(pooled, dim=1)
            if not vectors.is_cuda or not torch.isfinite(vectors).all():
                raise RuntimeError("Invalid CUDA output")
            return {"model": MODEL, "vectors": vectors.tolist()}
        finally:
            lock.release()

    return embed


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="Test GPU inference and print the Python path without joining iii")
    args = parser.parse_args()
    directory = Path(os.environ["AGENTMEMORY_EMBED_DIR"])
    if args.check:
        embed = encoder(directory)
        short = "A puppy is asleep on the sofa."
        batch = embed({"texts": [short, "dog sleeping atop couch", "The budget was approved."]})
        vectors = torch.tensor(batch["vectors"])
        single = torch.tensor(embed({"texts": [short]})["vectors"][0])
        torch.testing.assert_close(vectors[0], single, rtol=1e-4, atol=1e-5)
        torch.testing.assert_close(vectors.norm(dim=1), torch.ones(3))
        if vectors.shape != (3, 384) or vectors[0] @ vectors[1] <= vectors[0] @ vectors[2]:
            raise RuntimeError("CUDA embedding smoke test failed")
        print(torch.cuda.get_device_name(0), MODEL, "OK", file=sys.stderr)
        print(sys.executable)
        return

    url = os.environ["AGENTMEMORY_III_URL"]
    namespace = os.environ["AGENTMEMORY_III_NAMESPACE"]
    if not url.strip() or not namespace.strip():
        raise ValueError("Specify the trusted engine URL and private namespace")
    embed = encoder(directory)
    embed({"texts": ["warmup"]})
    worker = register_worker(url, InitOptions(
        worker_name="agentmemory-cuda", namespace=namespace, enable_metrics_reporting=False,
    ))
    done = Event()
    signal.signal(signal.SIGINT, lambda *_: done.set())
    signal.signal(signal.SIGTERM, lambda *_: done.set())
    try:
        worker.register_function("mem::embed::cuda", embed)
        print("CUDA_READY", torch.cuda.get_device_name(0), MODEL, flush=True)
        done.wait()
    finally:
        worker.shutdown()


if __name__ == "__main__":
    main()
