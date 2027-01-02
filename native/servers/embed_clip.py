"""Optional private iii CLIP worker. Requires iii-sdk==0.25.1, Pillow 12,
torch and transformers==4.57.3. --register requires only iii-sdk and Pillow.
Use the native server's HOME, AGENTMEMORY_III_URL and AGENTMEMORY_III_NAMESPACE.
AGENTMEMORY_CLIP_DIR must be a local CLIP ViT-B/32 safetensors snapshot.
"""

import argparse
import base64
import hashlib
import io
import os
import signal
import stat
from contextlib import contextmanager
from pathlib import Path
from threading import Event, Lock
from uuid import uuid4

from iii import InitOptions, register_worker
from PIL import Image

MODEL = "clip-vit-base-patch32-v1"
EXTENSIONS = {"JPEG": "jpg", "PNG": "png", "WEBP": "webp", "GIF": "gif"}
MAX_BYTES = 8 * 1024 * 1024


def decode_image(data):
    with Image.open(io.BytesIO(data), formats=tuple(EXTENSIONS)) as image:
        if image.width * image.height > 16_000_000:
            raise ValueError("image exceeds pixel budget")
        return image.convert("RGB"), EXTENSIONS[image.format]


def read_file(fd):
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_BYTES:
            raise ValueError("expected a regular image up to 8 MiB")
        data = stream.read(MAX_BYTES + 1)
        if len(data) > MAX_BYTES:
            raise ValueError("image exceeds byte budget")
        return data


def image_id(data):
    return hashlib.sha256(base64.b64encode(data)).hexdigest()


@contextmanager
def image_directory(create=False):
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open(Path.home(), flags)
    try:
        for name in (".agentmemory", "images"):
            if create:
                try:
                    os.mkdir(name, mode=0o700, dir_fd=fd)
                except FileExistsError:
                    pass
            child = os.open(name, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        yield fd
    finally:
        os.close(fd)


def load_reference(path):
    target = Path(path)
    if target.parent != Path.home() / ".agentmemory" / "images" or target.suffix[1:] not in EXTENSIONS.values():
        raise ValueError("unmanaged image")
    with image_directory() as directory:
        data = read_file(os.open(target.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory))
    if target.stem != image_id(data):
        raise ValueError("stored image changed")
    return data


def register_image(worker, source):
    data = read_file(os.open(source, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK))
    image, ext = decode_image(data)
    image.close()
    name = f"{image_id(data)}.{ext}"
    path = str(Path.home() / ".agentmemory" / "images" / name)
    with image_directory(create=True) as directory:
        # Expose only complete images, including when two uploads race.
        temp = f".{uuid4().hex}"
        fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory)
        try:
            with os.fdopen(fd, "wb") as out:
                out.write(data)
            try:
                os.link(temp, name, src_dir_fd=directory, dst_dir_fd=directory, follow_symlinks=False)
            except FileExistsError:
                load_reference(path)
        finally:
            os.unlink(temp, dir_fd=directory)
    key = {"scope": "mem:image-refs", "key": path}
    count = worker.trigger({"function_id": "state::get", "payload": key, "timeout_ms": 4000})
    if not count:
        worker.trigger({"function_id": "state::set", "payload": {**key, "value": 1}, "timeout_ms": 4000})
    return path


def clip_input(data):
    # iii adds the caller identity alongside the payload, even for a single input.
    if not isinstance(data, dict):
        raise ValueError("expected one CLIP input")
    keys = data.keys() - {"_caller_worker_id"}
    if len(keys) != 1 or not keys <= {"text", "imageRef", "imageBase64"}:
        raise ValueError("expected one CLIP input")
    kind = keys.pop()
    value = data[kind]
    if not isinstance(value, str) or not value:
        raise ValueError("empty CLIP input")
    return kind, value


def encoder(directory, require_cuda=False):
    import torch
    # A container uid may not have an entry in /etc/passwd.
    os.environ.setdefault("TORCHINDUCTOR_CACHE_DIR", str(Path.home() / ".cache" / "agentmemory" / "torchinductor"))
    os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")
    torch.set_num_threads(1)
    if require_cuda and not torch.cuda.is_available():
        raise RuntimeError("CUDA unavailable. Check the driver and CUDA_VISIBLE_DEVICES.")
    from transformers import CLIPModel, CLIPProcessor

    if not directory.is_dir():
        raise ValueError("AGENTMEMORY_CLIP_DIR must be a local model directory")
    processor = CLIPProcessor.from_pretrained(directory, local_files_only=True, use_fast=False)
    model, loading = CLIPModel.from_pretrained(
        directory, local_files_only=True, use_safetensors=True, output_loading_info=True,
    )
    if loading["missing_keys"] or loading["mismatched_keys"]:
        raise ValueError("incomplete CLIP model")
    if model.config.projection_dim != 512 or model.config.vision_config.patch_size != 32:
        raise ValueError("expected CLIP ViT-B/32")
    device = "cuda" if torch.cuda.is_available() else "cpu"
    model.to(device).eval()
    lock = Lock()

    @torch.inference_mode()
    def infer(data):
        kind, value = clip_input(data)
        with lock:
            if kind == "text" and len(value) <= 4096:
                inputs = processor(text=[value], truncation=True, max_length=77, return_tensors="pt")
                features = model.get_text_features(**inputs.to(device))
            else:
                if kind == "imageRef":
                    raw = load_reference(value)
                elif kind == "imageBase64" and len(value) <= 1_048_576:
                    raw = base64.b64decode(value, validate=True)
                else:
                    raise ValueError("invalid CLIP input")
                image, _ = decode_image(raw)
                with image:
                    inputs = processor(images=image, return_tensors="pt")
                features = model.get_image_features(**inputs.to(device))
            if require_cuda and not features.is_cuda:
                raise RuntimeError("CLIP inference did not run on CUDA")
            vector = torch.nn.functional.normalize(features.float(), dim=-1)
            if tuple(vector.shape) != (1, 512) or not torch.isfinite(vector).all():
                raise ValueError("invalid CLIP output")
            return {"model": MODEL, "vector": vector[0].cpu().tolist()}

    infer({"text": "warmup"})

    def embed(data):
        try:
            return infer(data)
        except (OSError, ValueError, Image.DecompressionBombError):
            return {"error": "invalid image input"}

    return embed, torch.cuda.get_device_name() if device == "cuda" else "cpu"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--require-cuda", action="store_true", help="Fail if CLIP cannot run on the GPU")
    mode.add_argument("--register", type=Path, help="Copy one local image into the managed store and print its imageRef")
    args = parser.parse_args()
    url, namespace = os.environ["AGENTMEMORY_III_URL"], os.environ["AGENTMEMORY_III_NAMESPACE"]
    if not url.strip() or not namespace.strip():
        raise ValueError("expected a trusted iii engine and private namespace")
    done = Event()
    signal.signal(signal.SIGINT, lambda *_: done.set())
    signal.signal(signal.SIGTERM, lambda *_: done.set())
    if not args.register:
        callback, device = encoder(Path(os.environ["AGENTMEMORY_CLIP_DIR"]), args.require_cuda)
    worker = register_worker(url, InitOptions(
        worker_name=f"clip-import-{uuid4().hex}" if args.register else "agentmemory-clip",
        namespace=namespace, enable_metrics_reporting=False,
    ))
    try:
        if args.register:
            print(register_image(worker, args.register))
        else:
            worker.register_function("mem::embed::clip", callback)
            print("CLIP_READY", device, MODEL, flush=True)
            done.wait()
    finally:
        worker.shutdown()


if __name__ == "__main__":
    main()
