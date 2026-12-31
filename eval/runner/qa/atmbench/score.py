"""Use only the upstream ATM scoring functions, without its API clients or credentials."""

import ast
from collections import Counter
import hashlib
import json
from pathlib import Path
import sys


def load_source(source):
    data = Path(source["path"]).read_bytes()
    if hashlib.sha256(data).hexdigest() != source["sha256"]:
        raise ValueError("ATM scorer changed after verification")
    return ast.parse(data)


def install_scorer(config, normalizer, evaluator):
    for node in load_source(config).body:
        if isinstance(node, ast.Assign) and node.targets[0].id in ("LLM_JUDGE_PROMPT", "ABSTENTION_PHRASES"):
            globals()[node.targets[0].id] = ast.literal_eval(node.value)

    # The evaluator also imports third-party SDKs and global provider settings.
    # Keep its pure matching functions and use the repository's model transport.
    module = load_source(normalizer)
    module.body = [n for n in module.body if not (isinstance(n, ast.ImportFrom) and n.module.startswith("memqa."))]
    for node in load_source(evaluator).body:
        if isinstance(node, ast.Assign) and node.targets[0].id in ("_RE_MEDIA_ID", "_RE_EMAIL_ID"):
            module.body.append(node)
        if isinstance(node, ast.FunctionDef) and node.name in {
            "_extract_list_ids_from_text", "date_component_match", "date_token_match",
            "dates_match", "tokens_match", "_deterministic_accuracy_core", "deterministic_accuracy",
            "_prediction_list_items", "_list_jaccard_core", "list_jaccard_score", "build_judge_prompt",
        }:
            module.body.append(node)
    exec(compile(module, "atmbench-scorer", "exec"), globals())


def evaluate(row):
    answer, prediction, question = row["answer"], row["prediction"], row["question"]
    if row["type"] == "number":
        return int(deterministic_accuracy(answer, prediction, question))
    if row["type"] == "list_recall":
        return list_jaccard_score(answer, prediction)
    if row["type"] == "open_end":
        return build_judge_prompt(question, answer, prediction)
    raise ValueError("Unknown ATM question type")


request = json.load(sys.stdin)
install_scorer(*request["files"])
json.dump([evaluate(row) for row in request["rows"]], sys.stdout, allow_nan=False)
