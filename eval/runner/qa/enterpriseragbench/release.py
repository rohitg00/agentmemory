import hashlib
import shutil
import subprocess
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

REV = "d36685e273713975ee20299bbf1ab64165575b3c"
ONYX = "https://raw.githubusercontent.com/onyx-dot-app/EnterpriseRAG-Bench/" + REV
ARCHIVE = "https://codeload.github.com/onyx-dot-app/EnterpriseRAG-Bench/tar.gz/" + REV
ARCHIVE_SHA = "bf7dc587f7ab239fddadc5a1a03f90b7a1c777a4e531f03104f40ddff5685bb2"
QUESTIONS_SHA = "f9524b9157cd43aae36b99333a124738804306ea6d07f332d49faa6d3d147905"
SCORER_SHA = "a0dffce9c747a8c1ceba03c402e403654c438cb4b1164bfa67195a01e4ef4607"
PROMPTS_REV = "4a50aa35db0d92ef9aa4b09dafe3288a3da2f9c1"
PROMPTS_URL = ("https://raw.githubusercontent.com/hydra-db/enterpriserag-bench-hydradb/"
               + PROMPTS_REV + "/src/erb_hydradb/prompts.py")
PROMPTS_SHA = "c651523bf6de81f6e470fc1004f8e76d3918eec8cb45baa9fe71d97cb07fc1dd"
SCORER = "src/scripts/answer_evaluation/metrics_based_eval.py"
SCORER_FILES = sorted([
    "src/__init__.py", "src/paths.py", SCORER,
    *(f"src/llm/{name}.py" for name in "__init__ auto_conversation factory interface openai_llm tracing".split()),
    *(f"src/prompts/{name}.py" for name in
      "__init__ answer_evaluation answer_generation json_recovery question_fact_extraction".split()),
    "src/schemas/__init__.py", "src/schemas/field_labels.py",
    *(f"src/tools/{name}.py" for name in "__init__ exceptions interface runner".split()),
    *(f"src/utils/{name}.py" for name in """
      __init__ agents_md cli dataset_id dates directory_tree document_content document_index
      document_processing eval_utils field_labeling field_ordering file_io file_selection
      generation_cache json_extraction json_recovery path_resolver questions validation
      """.split()),
])


def digest(path):
    sha = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(2**20), b""):
            sha.update(chunk)
    return sha.hexdigest()


def curl(url, target):
    target.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(["curl", "-fsSL", "--retry", "2", "--connect-timeout", "30",
                    "--max-time", "1200", "-o", str(target), url], check=True)


def pinned_file(path, url, sha):
    if not path.exists():
        with tempfile.TemporaryDirectory(dir=path.parent) as tmp:
            staged = Path(tmp) / path.name
            curl(url, staged)
            if digest(staged) != sha:
                raise ValueError(f"SHA-256 mismatch downloading {path.name}")
            staged.replace(path)
    elif digest(path) != sha:
        raise ValueError(f"SHA-256 mismatch: {path}; remove it to redownload")
    return path


def verify_scorer(directory):
    sha = hashlib.sha256()
    for name in SCORER_FILES:
        sha.update(name.encode() + b"\0" + bytes.fromhex(digest(directory / name)))
    if sha.hexdigest() != SCORER_SHA:
        raise ValueError(f"Pinned scorer tree SHA-256 mismatch: {directory}")


def scorer_tree(cache):
    directory = cache / ("scorer-" + REV)
    if not directory.exists():
        with tempfile.TemporaryDirectory(dir=cache) as tmp:
            staged = Path(tmp) / "scorer"
            with ThreadPoolExecutor(max_workers=8) as pool:
                list(pool.map(lambda name: curl(f"{ONYX}/{name}", staged / name), SCORER_FILES))
            verify_scorer(staged)
            shutil.move(staged, directory)
    verify_scorer(directory)
    return directory
