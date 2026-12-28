import argparse
import collections
import contextlib
import hashlib
import json
import os
import shlex
import subprocess
import sys
import threading
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace

import release
import run

READER = "claude-opus-4-8"
SIZE = 25
SEED = "1912"
LABEL = "non-comparable sample (25/500 q, 1 document vote; official setting may use more; 978-doc index, not full corpus)"
# Nanodollars per token; no cache discounts in the reservation.
RATES = {"openai": (2500, 15000), "anthropic": (5000, 25000)}
READER_LIMIT = 3000
READER_VERSION = "2023-06-01"
JUDGE_LIMITS = {"citations": 750, "documents": 1700, "fact": 150, "correctness": 550}
OPENAI_CAP = 3_000_000_000
TOTAL_CAP = 15_000_000_000


def select(questions):
    groups = collections.defaultdict(list)
    for qid, question in questions.items():
        groups[question["question_type"]].append(qid)
    counts = {kind: SIZE * len(ids) // len(questions) for kind, ids in groups.items()}
    order = sorted(groups, key=lambda k: (-(SIZE * len(groups[k]) % len(questions)), k))
    for kind in order[:SIZE - sum(counts.values())]:
        counts[kind] += 1
    return sorted(
        qid for kind, ids in groups.items()
        for qid in sorted(ids, key=lambda q: hashlib.sha256(f"{SEED}:{q}".encode()).digest())[:counts[kind]]
    )


class Budget:
    def __init__(self, path, *, resume=False):
        self.path = path
        self.lock = threading.Lock()
        self.spent = collections.Counter()
        self.usage = collections.defaultdict(collections.Counter)
        self.failed = False
        if resume:
            ledger = json.loads(path.read_text())
            if ledger.get("stopped") or ledger.get("unsettled"):
                raise ValueError("Cannot resume a stopped or unsettled spend ledger")
            if ledger["usd"].keys() != ledger["tokens"].keys():
                raise ValueError("Inconsistent cumulative spend ledger")
            for provider, amount in ledger["usd"].items():
                usage = ledger["tokens"][provider]
                a, b = RATES[provider]
                cost = usage["input"] * a + usage["output"] * b
                if provider == "openai":
                    cost -= usage.get("cached", 0) * 2250
                if cost < 0 or Decimal(str(amount)) * 1_000_000_000 != cost:
                    raise ValueError("Inconsistent cumulative spend ledger")
                self.spent[provider] = cost
                self.usage[provider].update(usage)

    def cumulative_projection(self, projected):
        return self.spent + collections.Counter(projected)

    def checkpoint(self, unsettled=False):
        pending = self.path.with_suffix(".pending")
        run.write_json(pending, {
            "usd": {k: v / 1e9 for k, v in self.spent.items()},
            "tokens": self.usage, "stopped": self.failed, "unsettled": unsettled,
        })
        pending.replace(self.path)

    def charge(self, provider, projected_input, output_limit, request):
        input_rate, output_rate = RATES[provider]
        reserved = projected_input * input_rate + output_limit * output_rate
        with self.lock:
            unsettled = False
            try:
                if (self.failed or sum(self.spent.values()) + reserved > TOTAL_CAP
                        or (provider == "openai" and self.spent[provider] + reserved > OPENAI_CAP)):
                    raise RuntimeError("Sample budget stop; no further generation requests permitted")
                self.checkpoint(unsettled=True)
                unsettled = True
                result, usage = request()
                cost = usage["input"] * input_rate + usage["output"] * output_rate
                self.spent[provider] += cost - usage.get("cached", 0) * 2250 if provider == "openai" else cost
                self.usage[provider].update(usage)
                unsettled = False
                if cost > reserved:
                    self.failed = True
                    raise RuntimeError("Provider usage exceeded its reservation; stopping sample")
                return result
            except Exception:
                self.failed = True
                raise
            finally:
                self.checkpoint(unsettled=unsettled)


def reader_request(prompt):
    return dict(model=READER, messages=[dict(role="user", content=prompt)], max_tokens=READER_LIMIT)


def reader_identity(prompt):
    settings = reader_request("")
    settings["anthropic_version"] = READER_VERSION
    return dict(prompt_sha256=hashlib.sha256(prompt.encode()).hexdigest(), settings=settings)


class ReaderCheckpoint:
    def __init__(self, path, *, resume):
        self.path = path
        self.entries = {}
        if resume and path.exists():
            for line in path.read_text().splitlines():
                row = json.loads(line)
                if not {"prompt_sha256", "settings"} <= row.keys():
                    raise ValueError("Reader checkpoint has no recorded prompt hash or request settings; cannot safely resume")
                key = (row["question_id"], row["stage"])
                if key in self.entries or not isinstance(row["response"], str) or not row["response"].strip():
                    raise ValueError("Invalid reader checkpoint")
                self.entries[key] = row

    def find(self, qid, stage, prompt):
        row = self.entries.get((qid, stage))
        if row is not None:
            if any(row[k] != v for k, v in reader_identity(prompt).items()):
                raise ValueError(f"Reader checkpoint does not match current prompt/settings for {qid} {stage}")
            return row["response"]
        return None

    def save(self, qid, stage, prompt, response):
        row = dict(question_id=qid, stage=stage, response=response, **reader_identity(prompt))
        with self.path.open("a", encoding="utf-8") as checkpoint:
            checkpoint.write(json.dumps(row) + "\n")
        self.entries[qid, stage] = row


def one_vote(eval_utils, *, question, gold_doc_ids, candidate_doc_ids, document_path_map):
    votes, error = eval_utils.evaluate_documents(question, gold_doc_ids, candidate_doc_ids, document_path_map)
    if votes is None:
        raise RuntimeError(f"Single document vote failed: {error}")
    for docid in gold_doc_ids:
        if votes[docid]["classification"] == "valid":
            votes[docid]["classification"] = "required"
    unchanged = {d for d, v in votes.items() if v["classification"] == "required"} == set(gold_doc_ids)
    return votes, unchanged, None


def copy_sample_sources(retrieval, out, index, wanted):
    sources = retrieval / "generated_data/sources"
    if sources.resolve(strict=True) != sources:
        raise ValueError("Expected a local corpus sources directory, not a symlink")
    selected = {}
    for docid in sorted(wanted):
        rel = Path(index[docid])
        if (not run.ID.fullmatch(docid) or rel.is_absolute() or ".." in rel.parts
                or len(rel.parts) < 2 or rel.name != docid + ".json"):
            raise ValueError("Invalid corpus document path")
        source = (sources / rel).resolve(strict=True)
        if not source.is_relative_to(sources) or not source.is_file():
            raise ValueError("Corpus document path escapes sources directory or is not a file")
        raw = source.read_bytes()
        if json.loads(raw).get("dataset_doc_uuid") != docid:
            raise ValueError("Corpus document ID does not match the retrieval artifact")
        dest = out / "generated_data/sources" / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(raw)
        selected[docid] = str(rel)
    return selected


def judge_text(generate, kind=None):
    for _ in range(2):
        response = generate()
        if response.status != "completed":
            raise RuntimeError("Judge exhausted output reservation or returned incomplete output")
        refused = any(
            part.type == "refusal"
            for item in response.output if item.type == "message"
            for part in item.content
        )
        output = response.output_text.strip()
        if refused or not output:
            continue
        if kind == "correctness" and not run.has_correctness_verdict(output):
            continue
        if kind == "fact" and not run.has_yes_no_verdict(output.splitlines()[0].strip()):
            continue
        return response.output_text
    raise RuntimeError("Judge returned no usable output after retry")


def ensure_reader_only(out, budget):
    if budget.usage.get("openai") or any((out / name).exists() for name in ("results.json", "summary.json")):
        raise ValueError("Cannot resume a sample after paid judging has begun")


def execute(cache, retrieval, out, preflight, resume=False):
    import httpx
    import tiktoken
    from openai import OpenAI
    from unittest.mock import patch

    sys.path.insert(0, str(release.scorer_tree(cache)))
    from src.llm.openai_llm import OpenAILLM
    from src.scripts.answer_evaluation import metrics_based_eval as scorer
    from src.utils import eval_utils
    from src.utils.document_content import extract_document_content

    questions_path = release.pinned_file(cache / "questions.jsonl", release.ONYX + "/questions.jsonl", release.QUESTIONS_SHA)
    questions = scorer.load_questions(str(questions_path))
    ids = select(questions)
    rows = {q["question_id"]: q for q in map(json.loads, questions_path.read_text().splitlines())}
    ranked = json.loads((retrieval / "retrieval.json").read_text())
    index = json.loads((retrieval / "uuid-index.json").read_text())
    manifest = json.loads((retrieval / "manifest.json").read_text())
    if (manifest["dataset"]["sha256"] != release.ARCHIVE_SHA
            or manifest["dataset"]["questions_sha256"] != release.QUESTIONS_SHA
            or manifest["indexed_documents"] != 978
            or manifest["mode"] != "estimate" or len(ranked) != run.QUESTIONS):
        raise ValueError("Expected the pinned keyless estimate artifact")
    prompts_path = release.pinned_file(cache / "reader_prompts.py", release.PROMPTS_URL, release.PROMPTS_SHA)
    prompts = run.load_prompts(prompts_path)
    checkpoint = ReaderCheckpoint(out / "reader-checkpoint.ndjson", resume=resume)
    budget = Budget(out / "spend.json", resume=resume)
    if resume:
        ensure_reader_only(out, budget)
        original = json.loads((out / "manifest.json").read_text())
        if (original["dataset"]["sha256"] != release.ARCHIVE_SHA or original["question_ids"] != ids
                or original["retrieval"]["path"] != str(retrieval)):
            raise ValueError("Cannot resume with different dataset, questions, or retrieval")
    wanted = {d for qid in ids for d in [*ranked[qid], *questions[qid]["expected_doc_ids"]]}
    index = copy_sample_sources(retrieval, out, index, wanted)
    run.write_json(out / "uuid-index.json", index)
    questions_file = out / "questions.jsonl"
    run.write_rows(questions_file, [rows[qid] for qid in ids])
    run.write_json(out / "retrieval.json", {qid: ranked[qid] for qid in ids})
    provenance = dict(
        label=LABEL, command=shlex.join([sys.executable, *sys.argv]),
        commit=subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip(),
        dataset=manifest["dataset"] | {"revision": release.REV}, scorer=manifest["scorer"],
        seed=SEED, question_ids=ids, type_counts=dict(collections.Counter(questions[q]["question_type"] for q in ids)),
        reader=manifest["reader"] | {"model": READER}, judge=manifest["judge"] | {"document_votes": 1},
        retrieval=manifest | {"path": str(retrieval), "runner": json.loads((retrieval / "runner.json").read_text())},
        caps_usd=dict(openai=OPENAI_CAP / 1e9, total=TOTAL_CAP / 1e9),
    )
    if resume:
        provenance["original_run"] = original.get("original_run", original)
    if not (preflight and resume):
        run.write_json(out / "manifest.json", provenance)
    os.chdir(out)

    tokenizer = tiktoken.get_encoding("o200k_base")
    tokens = lambda text: len(tokenizer.encode_ordinary(text))
    mock = run.MockJudge(tokens)
    reader_inputs = collections.Counter()
    reused = set()
    reader_calls = 0

    def evaluate(complete, **scorer_options):
        answers = []
        for qid in ids:
            question = questions[qid]
            docs = {
                d: (index[d].split("/")[0], *extract_document_content(
                    json.loads((out / "generated_data/sources" / index[d]).read_text())))
                for d in ranked[qid]
            }
            answer = run.read_answer(
                prompts, question["question"], run.hydrate(ranked[qid], docs),
                lambda stage, prompt: complete(qid, stage, prompt),
            )
            answers.append(dict(question_id=qid, answer=answer, document_ids=ranked[qid][:run.SUBMIT_DEPTH]))
        return run.run_scorer(out, scorer, questions_file, answers, **scorer_options)

    def mock_complete(qid, stage, prompt):
        nonlocal reader_calls
        cached = checkpoint.find(qid, stage, prompt)
        if cached is not None:
            reused.add((qid, stage))
            return cached
        reader_calls += 1
        reader_inputs[stage] += tokens(prompt)
        return run.MOCK_CRITIQUE if stage == "critique" else questions[qid]["gold_answer"] or "Insufficient evidence."

    def consensus(**kwargs):
        return one_vote(eval_utils, **kwargs)

    evaluate(mock_complete, mock=mock, consensus=consensus)
    if reused != checkpoint.entries.keys():
        raise ValueError("Reader checkpoint contains stages outside the current sample")
    if mock.unknown:
        raise ValueError("Unrecognized prompt during preflight")
    projected = {}
    for provider, inputs, max_output in (
        ("openai", sum(mock.inputs.values()), sum(JUDGE_LIMITS[k] * n for k, n in mock.calls.items())),
        ("anthropic", sum(reader_inputs.values()), reader_calls * READER_LIMIT),
    ):
        a, b = RATES[provider]
        projected[provider] = inputs * a + max_output * b
    cumulative = budget.cumulative_projection(projected)
    run.write_json(out / "projection.json", dict(
        usd={k: v / 1e9 for k, v in projected.items()}, total_usd=sum(projected.values()) / 1e9,
        cumulative_usd={k: v / 1e9 for k, v in cumulative.items()},
        cumulative_total_usd=sum(cumulative.values()) / 1e9,
        reused_reader_calls=len(reused), remaining_reader_calls=reader_calls,
        reader_inputs=dict(reader_inputs), judge_inputs=dict(mock.inputs), judge_calls=dict(mock.calls),
        reader_max_output=READER_LIMIT, judge_max_output_by_operation=JUDGE_LIMITS,
    ))
    if preflight:
        return
    if cumulative["openai"] > OPENAI_CAP or sum(cumulative.values()) > TOTAL_CAP:
        raise RuntimeError("Keyless preflight exceeds approved sample caps; no calls made")

    openai = OpenAI(api_key=os.environ["OPENAI_API_KEY"], max_retries=0, base_url="https://api.openai.com/v1")
    with httpx.Client(base_url="https://api.anthropic.com", timeout=600, headers={
        "x-api-key": os.environ["ANTHROPIC_API_KEY"], "anthropic-version": READER_VERSION,
    }) as anthropic:
        def complete(qid, stage, prompt):
            cached = checkpoint.find(qid, stage, prompt)
            if cached is not None:
                return cached
            params = reader_request(prompt)
            count = anthropic.post("/v1/messages/count_tokens", json={
                k: v for k, v in params.items() if k != "max_tokens"
            }).raise_for_status().json()["input_tokens"]

            def request():
                response = anthropic.post("/v1/messages", json=params).raise_for_status().json()
                usage = response["usage"]
                return response, dict(input=usage["input_tokens"], output=usage["output_tokens"])

            response = budget.charge("anthropic", count + 32, READER_LIMIT, request)
            answer = "".join(block["text"] for block in response["content"] if block["type"] == "text")
            if response["stop_reason"] != "end_turn" or not answer.strip():
                raise RuntimeError("Sample reader did not return a complete answer")
            checkpoint.save(qid, stage, prompt, answer)
            return answer

        def create(**params):
            prompt = params["input"][0]["content"]
            kind = next((kind for prefix, kind in (
                ("Strip all citations", "citations"),
                ("You are a precise and detail-oriented document evaluation expert", "documents"),
                ("You are an answer validator", "fact"),
                ("You are a wholistic", "correctness"),
            ) if prompt.startswith(prefix)), None)
            output_limit = JUDGE_LIMITS.get(kind, 1700)
            count = openai.responses.input_tokens.count(
                model=run.MODEL, input=params["input"], reasoning={"effort": "medium"},
            ).input_tokens
            if count + 8 >= 272_000:
                raise RuntimeError("Judge input exceeds the standard pricing tier")

            def request():
                response = openai.responses.create(
                    model=run.MODEL, input=params["input"], reasoning={"effort": "medium"},
                    max_output_tokens=output_limit, store=False,
                )
                return response, dict(input=response.usage.input_tokens, output=response.usage.output_tokens,
                                      cached=response.usage.input_tokens_details.cached_tokens)

            output = judge_text(lambda: budget.charge("openai", count + 8, output_limit, request), kind)
            return contextlib.nullcontext(iter([
                SimpleNamespace(type="response.output_text.delta", delta=output),
                SimpleNamespace(type="response.completed"),
            ]))

        def judge(**kwargs):
            llm = OpenAILLM(api_key="unused", model=run.MODEL, tools=kwargs.get("tools"), quiet=True)
            llm.client = SimpleNamespace(responses=SimpleNamespace(create=create))
            return llm

        with patch.object(eval_utils, "_MAX_LLM_RETRIES", 1), patch.object(scorer, "_MAX_LLM_RETRIES", 1):
            result = evaluate(complete, judge=judge, consensus=consensus)
    if budget.failed:
        raise RuntimeError("Sample budget or transport stopped")
    run.write_json(out / "summary.json", dict(
        label=LABEL, aggregate=result["aggregate_stats"], by_type=result["question_type_stats"],
        spend=json.loads(budget.path.read_text()), provenance=provenance,
    ))


if __name__ == "__main__":
    import fcntl

    parser = argparse.ArgumentParser(description=LABEL)
    parser.add_argument("--cache", type=Path, required=True)
    parser.add_argument("--retrieval", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--resume", action="store_true")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--preflight", action="store_true")
    mode.add_argument("--allow-paid-sample", action="store_true")
    args = parser.parse_args()
    out = args.out.resolve()
    if not args.resume:
        out.mkdir()
    with (out / ".sample.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        execute(args.cache.resolve(), args.retrieval.resolve(), out, args.preflight, args.resume)
