# /// script
# requires-python = ">=3.12"
# dependencies = ["iii-sdk==0.25.1", "numpy==2.5.5", "onnxruntime==1.32.0", "tokenizers==0.22.2"]
# ///
"""Embed authorized workspace text with a local, pinned CPU model."""

import hashlib
import os
import signal
from pathlib import Path
from threading import Event

import numpy as np
import onnxruntime as ort
from iii import InitOptions, register_worker
from tokenizers import Tokenizer


def asset(name: str, expected: str) -> Path:
    path = Path(os.environ["AGENTMEMORY_EMBED_DIR"]) / name
    with path.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != expected:
            raise ValueError(f"Unexpected checksum for {name}")
    return path


def main() -> None:
    model = asset("model_optimized.onnx", "51f1bd0addd6e859e42c2c8021a5e5461385bb676a649f4b269aa445449f2431")
    vocab = asset("tokenizer.json", "d241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66")
    tokenizer = Tokenizer.from_file(str(vocab))
    tokenizer.enable_truncation(max_length=512)
    ort.disable_telemetry_events()
    options = ort.SessionOptions()
    options.intra_op_num_threads = 3
    options.inter_op_num_threads = 1
    session = ort.InferenceSession(str(model), sess_options=options, providers=["CPUExecutionProvider"])

    def embed(data: dict) -> dict:
        texts = data.get("texts") if isinstance(data, dict) else None
        if not isinstance(texts, list) or not 1 <= len(texts) <= 32 or not all(
            isinstance(text, str) and 0 < len(text) <= 4096 for text in texts
        ):
            raise ValueError("Expected 1 to 32 texts, each 1 to 4096 characters")
        vectors = []
        for text in texts:
            ids = np.array([tokenizer.encode(text).ids], dtype=np.int64)
            outputs = session.run(None, {
                "input_ids": ids,
                "attention_mask": np.ones_like(ids),
                "token_type_ids": np.zeros_like(ids),
            })
            vectors.append(outputs[0][0, 0, :].tolist())
        return {"model": "bge-small-en-v1.5-onnx-q-aa8f8b0-cls", "vectors": vectors}

    worker = register_worker(
        os.environ["AGENTMEMORY_III_URL"],
        InitOptions(
            worker_name="workspace-embeddings",
            namespace=os.environ["AGENTMEMORY_III_NAMESPACE"],
            enable_metrics_reporting=False,
        ),
    )
    done = Event()
    signal.signal(signal.SIGINT, lambda *_: done.set())
    signal.signal(signal.SIGTERM, lambda *_: done.set())
    try:
        worker.register_function("workspace::embed", embed)
        done.wait()
    finally:
        worker.shutdown()


if __name__ == "__main__":
    main()
