import contextlib
import hashlib
import importlib.util
import json
import re
import statistics
import sys
import tarfile
import threading
from collections import Counter
from pathlib import Path

import release

MODEL = "gpt-5.4"
DOCS = 511_958
SOURCE_ROWS = 511_962
QUESTIONS = 500
SUBMIT_DEPTH = 10
CONTEXT_CHARS = 240_000
SAMPLE_MOD = 512
ID = re.compile(r"dsid_[a-f0-9]{20,32}\Z")
PREFIX = f"EnterpriseRAG-Bench-{release.REV}/generated_data/sources/"
FIXTURE = Path(__file__).with_name("smoke.json")
READER_PASSES = ("PASS1_PROMPT", "CRITIQUE_PROMPT", "PASS2_PROMPT")
MOCK_CRITIQUE = '{"missing":[],"wrong":[],"unsupported":[]}'
READER_OPTIONS = dict(model=MODEL, reasoning={"effort": "medium"}, max_output_tokens=4000, store=False)


def log(message):
    print(message, file=sys.stderr, flush=True)


def request(**message):
    print(json.dumps(message), flush=True)
    return json.loads(sys.stdin.readline())


def write_json(path, data):
    path.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def write_rows(path, rows):
    with path.open("w", encoding="utf-8") as stream:
        for row in rows:
            stream.write(json.dumps(row, ensure_ascii=False) + "\n")


def source_documents(archive, canonical):
    for member in archive:
        if not member.isfile() or not member.name.startswith(PREFIX) or not member.name.endswith(".json"):
            continue
        raw = archive.extractfile(member).read()
        row = json.loads(raw)
        try:
            title, content = canonical.extract_document_content(row)
        except canonical.DocumentFieldError:
            continue
        dsid = row.get("dataset_doc_uuid")
        if not isinstance(dsid, str) or not ID.fullmatch(dsid):
            raise ValueError("Invalid benchmark document ID")
        source = member.name[len(PREFIX):].split("/", 1)[0]
        yield dsid, source, title, content, raw


def sampled(dsid):
    return int.from_bytes(hashlib.sha256(dsid.encode()).digest()[:4], "big") % SAMPLE_MOD == 0


def index_documents(documents, encoding, title_chars, index_chars):
    count = imported = selected = 0
    seen = {}
    batch = {}
    token_batch = []

    def count_batch():
        texts = [text for _, text in token_batch]
        for (dsid, _), encoded in zip(token_batch, encoding.encode_ordinary_batch(texts, num_threads=4)):
            seen[dsid] = len(encoded)
        token_batch.clear()

    for dsid, _source, title, content, _raw in documents:
        count += 1
        use_doc = not encoding or sampled(dsid)
        if dsid not in seen:
            seen[dsid] = 0
            selected += use_doc
        if encoding:
            token_batch.append((dsid, title + "\n" + content))
            if len(token_batch) == 512:
                count_batch()
        if not use_doc:
            continue
        batch[dsid] = dict(id=dsid, title=title[:title_chars], content=content[:index_chars])
        if len(batch) == 128:
            imported += request(action="import", documents=list(batch.values()))
            batch.clear()
            if imported % 8192 == 0:
                log(f"Indexed {selected:,} distinct documents")
    if token_batch:
        count_batch()
    if batch:
        imported += request(action="import", documents=list(batch.values()))
    if not selected or imported < selected:
        raise ValueError(f"Unexpected import count: {imported:,} for {selected:,} distinct IDs")
    return count, len(seen), selected, sum(seen.values())


def hydrate(ids, documents):
    blocks = [
        f"[document {number} | source={documents[dsid][0]} | title={documents[dsid][1]} | id={dsid}]\n"
        + documents[dsid][2] for number, dsid in enumerate(ids, 1)
    ]
    while blocks and sum(map(len, blocks)) + 9 * (len(blocks) - 1) > CONTEXT_CHARS:
        blocks.pop()
    return "\n\n=====\n\n".join(blocks)


def load_prompts(path):
    spec = importlib.util.spec_from_file_location("reader_prompts", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return [getattr(module, name) for name in READER_PASSES]


def read_answer(prompts, question, context, complete):
    data = dict(question=question, context=context)
    data["answer"] = complete("draft", prompts[0].format(**data))
    data["critique"] = complete("critique", prompts[1].format(**data))
    return complete("rewrite", prompts[2].format(**data))


class JudgeHealth:
    def __init__(self, factory):
        self._factory = factory
        self._failed = threading.Event()
        self._missing_verdict = threading.Event()
        self._attempt = threading.local()

    def operation(self, function, *, requires_verdict=False):
        def checked_operation(*args, **kwargs):
            self._attempt.failed = False
            self._attempt.requires_verdict = requires_verdict
            try:
                result = function(*args, **kwargs)
                if requires_verdict and not isinstance(result[0], bool):
                    self._missing_verdict.set()
                return result
            except Exception:
                if requires_verdict:
                    self._missing_verdict.set()
                raise
            finally:
                self._attempt.requires_verdict = False
                if self._attempt.failed:
                    self._failed.set()
        return checked_operation

    def factory(self, **kwargs):
        try:
            llm = self._factory(**kwargs)
        except Exception:
            self._attempt.failed = True
            raise
        create = llm.client.responses.create

        def checked_create(**request_args):
            requires_verdict = getattr(self._attempt, "requires_verdict", False)
            events = []
            try:
                with create(**request_args) as stream:
                    completed = False
                    for event in stream:
                        if event.type in {"error", "response.failed", "response.incomplete"}:
                            raise RuntimeError(f"OpenAI judge stream returned {event.type}")
                        completed |= event.type == "response.completed"
                        if requires_verdict:
                            events.append(event)
                        else:
                            yield event
                    if not completed:
                        raise RuntimeError("OpenAI judge stream ended without completion")
                    if requires_verdict:
                        output = "".join(event.delta for event in events if event.type == "response.output_text.delta")
                        if not has_correctness_verdict(output):
                            self._attempt.failed = False
                            return
                        yield from events
            except Exception:
                self._attempt.failed = True
                raise
            self._attempt.failed = False

        llm.client.responses.create = checked_create
        return llm

    def require_healthy(self):
        if self._failed.is_set():
            raise RuntimeError("OpenAI judge request failed; no benchmark score published")
        if self._missing_verdict.is_set():
            raise RuntimeError("OpenAI judge did not return a parsed correctness verdict; no benchmark score published")


def has_correctness_verdict(output):
    from src.utils.json_extraction import extract_json_from_response

    try:
        parsed = json.loads(extract_json_from_response(output.strip()))
    except ValueError:
        return False
    verdict = parsed.get("aligned") if isinstance(parsed, dict) else None
    return isinstance(verdict, str) and has_yes_no_verdict(verdict)


def has_yes_no_verdict(text):
    return re.search(r"\b(?:yes|no)\b", text, re.IGNORECASE) is not None


def run_scorer(out, scorer, questions_file, answers, mock=None, *, judge=None, consensus=None):
    from src.utils import eval_utils, questions as question_utils
    from unittest.mock import patch

    health = None if mock else JudgeHealth(judge or scorer.get_llm)
    judge_factory = mock.factory if mock else health.factory
    prefix = "mock-" if mock else ""
    answers_file = out / (prefix + "answers.jsonl")
    write_rows(answers_file, answers)
    results_file = out / (prefix + "results.json")
    pending_file = out / (".pending-" + results_file.name)
    sys.argv = [release.SCORER, "--questions-file", str(questions_file), "--answers-file", str(answers_file),
                "--results-file", str(pending_file), "--updated-questions-file", str(out / (prefix + "questions-updated.jsonl")),
                "--uuid-index-cache-file", str(out / "uuid-index.json")]
    with contextlib.ExitStack() as stack:
        if consensus:
            stack.enter_context(patch.object(scorer, "evaluate_documents_with_consensus", consensus))
        for module in (scorer, eval_utils, question_utils):
            stack.enter_context(patch.object(module, "get_llm", judge_factory))
        if health:
            for module, names in (
                (scorer, ("strip_answer_citations", "validate_single_fact",
                          "update_gold_answer", "extract_answer_facts", "extract_anti_hallucination_facts")),
                (eval_utils, ("evaluate_documents",)),
            ):
                for name in names:
                    stack.enter_context(patch.object(module, name, health.operation(getattr(module, name))))
            stack.enter_context(patch.object(scorer, "evaluate_answer_correctness", health.operation(
                scorer.evaluate_answer_correctness, requires_verdict=True)))
        trace = stack.enter_context((out / "scorer.log").open("w", encoding="utf-8"))
        stack.enter_context(contextlib.redirect_stdout(trace))
        scorer.main()
    if health:
        health.require_healthy()
    results = json.loads(pending_file.read_text(encoding="utf-8"))
    agg = results["aggregate_stats"]
    if agg["skipped_rows"] != 0 or agg["completed_questions"] != len(answers):
        raise ValueError("Official scorer did not complete every submitted question")
    pending_file.replace(results_file)
    return results


class MockJudge:
    def __init__(self, tokens):
        self.tokens = tokens
        self.inputs = Counter()
        self.calls = Counter()
        self.unknown = []
        self.lock = threading.Lock()

    def factory(self, **_kwargs):
        return self

    def generate(self, messages):
        prompt, = [m.content for m in messages]
        if prompt.startswith("Strip all citations"):
            kind = "citations"
            reply = prompt.split("String to strip:\n```\n", 1)[1].rsplit("\n```", 1)[0]
        elif prompt.startswith("You are a precise and detail-oriented document evaluation expert"):
            kind = "documents"
            gold, extra = prompt.split("## Gold Documents", 1)[1].split("## Candidate Documents", 1)
            ids = lambda text: re.findall(r"^Document ID: (dsid_[a-f0-9]{20,32})$", text, re.MULTILINE)
            reply = json.dumps({dsid: {"classification": classification, "reason": "mock"}
                                for text, classification in [(gold, "required"), (extra, "invalid")]
                                for dsid in ids(text)})
        elif prompt.startswith("You are a wholistic"):
            kind, reply = "correctness", '{"aligned":"yes","reason":"mock"}'
        elif prompt.startswith("You are an answer validator"):
            kind, reply = "fact", "yes"
        else:
            self.unknown.append(prompt[:100])
            raise ValueError("Unrecognized upstream judge prompt")
        size = self.tokens(prompt)
        with self.lock:
            self.inputs[kind] += size
            self.calls[kind] += 1
        yield reply


class ReaderCache:
    def __init__(self, out, previous=None):
        self.file = out / "reader-responses.ndjson"
        self.responses = {}
        if previous:
            with previous.open(encoding="utf-8") as stream:
                for line in stream:
                    row = json.loads(line)
                    if not isinstance(row["response"], str) or not row["response"].strip():
                        raise ValueError("Invalid cached reader response")
                    self.responses[row["request_sha256"]] = row["response"]

    def complete(self, qid, stage, prompt, create):
        request = dict(input=prompt, **READER_OPTIONS)
        fingerprint = hashlib.sha256(json.dumps(request, sort_keys=True).encode()).hexdigest()
        response = self.responses.get(fingerprint)
        if response is None:
            result = create(**request)
            if result.status != "completed" or not result.output_text.strip():
                raise ValueError(f"Reader {stage} did not complete for {qid}")
            response = result.output_text
        with self.file.open("a", encoding="utf-8") as stream:
            stream.write(json.dumps(dict(question_id=qid, stage=stage, request_sha256=fingerprint,
                                         response=response), ensure_ascii=False) + "\n")
        return response


def retrieval_summary(questions, ranked):
    if questions.keys() != ranked.keys():
        raise ValueError("Retrieval did not cover all questions")
    recalls = []
    for qid, record in questions.items():
        expected = set(record["expected_doc_ids"])
        if not expected:
            continue
        found = set(ranked[qid][:SUBMIT_DEPTH]) & expected
        recalls.append(len(found) / len(expected))
    if not recalls:
        raise ValueError("No expected documents to score")
    return dict(metric="mean document recall", depth=SUBMIT_DEPTH, questions=len(questions),
                scored=len(recalls), without_targets=len(questions) - len(recalls),
                complete=recalls.count(1), any_hit=len(recalls) - recalls.count(0),
                recall=statistics.mean(recalls))


def smoke_unit_tests(scorer):
    import unittest
    from types import SimpleNamespace
    from unittest.mock import Mock, patch

    needs_scorer = unittest.skipIf(scorer is None, "requires the pinned EnterpriseRAG scorer")

    @needs_scorer
    class OfficialScorerTest(unittest.TestCase):
        def test_aggregation_correctness_gates_completeness(self):
            def row(correct, complete, recall, extra):
                return dict(answer_correct=correct, completeness_pct=complete,
                            document_recall_pct=recall, invalid_extra_docs=extra)
            stats = scorer.compute_stats_for_group([row(True, 50, 100, 1), row(False, 100, None, None)])
            self.assertEqual(stats["combined_correctness_completeness_score"], 25.0)
            self.assertEqual(stats["average_recall_pct"], 100.0)
            self.assertEqual(stats["average_invalid_extra_docs"], 1.0)

        def test_recall_dedup_and_fact_fraction(self):
            gold = dict(question_type="basic", question="q", gold_answer="g",
                        expected_doc_ids=["a", "b"], answer_facts=["yes", "no"], valid_doc_ids=["c"])
            with patch.object(scorer, "validate_single_fact", side_effect=lambda _answer, fact: fact == "yes"), \
                 patch.object(scorer, "evaluate_answer_correctness", return_value=(False, "mock")):
                result = scorer.score_answer(dict(question_id="q", answer="a", document_ids=["a", "a", "c", "d"]), gold, gold)
            self.assertEqual((result["answer_correct"], result["completeness_pct"],
                              result["document_recall_pct"], result["invalid_extra_docs"]), (False, 50, 50, 1))

    class CorpusIndexTest(unittest.TestCase):
        def test_full_retrieval_is_macro_averaged_and_excludes_unlabeled_questions(self):
            questions = {"a": dict(expected_doc_ids=["x", "y", "y"]), "b": dict(expected_doc_ids=[]),
                         "c": dict(expected_doc_ids=["z"]), "d": dict(expected_doc_ids=["w"])}
            ranked = {"a": ["x", "x"], "b": ["other"], "c": ["z"], "d": ["other"] * 10 + ["w"]}
            result = retrieval_summary(questions, ranked)
            self.assertEqual(result, dict(metric="mean document recall", depth=10, questions=4,
                                          scored=3, without_targets=1, complete=1, any_hit=2, recall=0.5))
            with self.assertRaises(ValueError):
                retrieval_summary(questions, {"a": ["x"]})

        def test_repeated_canonical_id_uses_last_entry(self):
            docs = [("same-id", "source", "title", body, b"") for body in ["old", "new"]]
            with patch(__name__ + ".request", return_value=1) as api:
                self.assertEqual(index_documents(docs, None, 250, 2048), (2, 1, 1, 0))
            api.assert_called_once_with(action="import", documents=[dict(id="same-id", title="title", content="new")])

    class JudgeHealthTest(unittest.TestCase):
        def test_failed_request_cannot_be_scored_as_a_negative_answer(self):
            def unavailable():
                raise ConnectionError("unavailable")

            health = JudgeHealth(unavailable)
            with self.assertRaises(ConnectionError):
                health.operation(health.factory)()
            with self.assertRaisesRegex(RuntimeError, "judge request failed"):
                health.require_healthy()

        def test_correctness_requires_a_boolean_verdict(self):
            for answer in (True, False, None, "no", 0):
                with self.subTest(answer=answer):
                    health = JudgeHealth(None)
                    health.operation(lambda: (answer, "reason"), requires_verdict=True)()
                    if isinstance(answer, bool):
                        health.require_healthy()
                    else:
                        with self.assertRaisesRegex(RuntimeError, "parsed correctness verdict"):
                            health.require_healthy()

        @needs_scorer
        def test_exhausted_stream_failures_are_rejected_but_retries_can_succeed(self):
            failed = [SimpleNamespace(type="response.failed")]
            def completed(text):
                return [SimpleNamespace(type="response.output_text.delta", delta=text),
                        SimpleNamespace(type="response.completed")]

            success = completed('{"aligned":"yes"}')
            negative = completed('{"aligned":"no"}')
            malformed = completed("not a verdict")
            incomplete = [SimpleNamespace(type="response.incomplete")]
            cases = [([failed, success], True, None), ([negative], False, None),
                     ([completed("{}"), negative], False, None),
                     ([completed('{"aligned":"maybe"}')] * 10, None, "did not return a parsed correctness verdict"),
                     ([completed("{}")] * 10, None, "did not return a parsed correctness verdict"),
                     ([failed] * 10, None, "judge request failed"),
                     ([incomplete] * 10, None, "judge request failed"), ([[]] * 10, None, "judge request failed"),
                     ([failed] + [malformed] * 10, None, "did not return a parsed correctness verdict")]
            for attempts, verdict, error in cases:
                streams = iter(attempts)

                def factory(**_):
                    responses = SimpleNamespace(create=lambda **_: contextlib.nullcontext(iter(next(streams))))
                    def generate(_messages):
                        for event in responses.create():
                            if event.type == "response.output_text.delta":
                                yield event.delta
                    return SimpleNamespace(client=SimpleNamespace(responses=responses), generate=generate)

                health = JudgeHealth(factory)
                with patch.object(scorer, "get_llm", health.factory):
                    check = health.operation(scorer.evaluate_answer_correctness, requires_verdict=True)
                    score, _ = check("q", "gold", "candidate")
                self.assertIs(score, verdict)
                if error:
                    with self.assertRaisesRegex(RuntimeError, error):
                        health.require_healthy()
                else:
                    health.require_healthy()

    class ReaderCacheTest(unittest.TestCase):
        def test_reuses_identical_requests_but_not_changed_prompts(self):
            from tempfile import TemporaryDirectory

            with TemporaryDirectory() as first, TemporaryDirectory() as second:
                api = Mock(return_value=SimpleNamespace(status="completed", output_text="cached answer"))
                original = ReaderCache(Path(first))
                original.complete("q", "draft", "original prompt", api)
                replay = ReaderCache(Path(second), original.file)
                self.assertEqual(replay.complete("q", "draft", "original prompt", api), "cached answer")
                self.assertEqual(api.call_count, 1)
                replay.complete("q", "draft", "changed prompt", api)
                self.assertEqual(api.call_count, 2)

    class SampleBudgetTest(unittest.TestCase):
        def test_resume_allows_missing_reader_checkpoint_with_accounted_usage(self):
            from tempfile import TemporaryDirectory
            from sample import Budget, ReaderCheckpoint

            with TemporaryDirectory() as directory:
                out = Path(directory)
                budget = Budget(out / "spend.json")
                budget.charge("anthropic", 10, 20, lambda: (None, dict(input=10, output=20)))
                resumed = Budget(budget.path, resume=True)
                self.assertEqual(resumed.usage["anthropic"], dict(input=10, output=20))
                checkpoint = ReaderCheckpoint(out / "reader-checkpoint.ndjson", resume=True)
                self.assertFalse(checkpoint.entries)
                self.assertIsNone(checkpoint.find("q", "draft", "prompt"))

        def test_resume_allows_local_answers_before_first_judge_charge(self):
            from tempfile import TemporaryDirectory
            from sample import Budget, ensure_reader_only

            with TemporaryDirectory() as directory:
                out = Path(directory)
                budget = Budget(out / "spend.json")
                write_rows(out / "answers.jsonl", [{"answer": "reader answer"}])
                budget.charge("anthropic", 1, 1, lambda: (None, dict(input=1, output=1)))
                ensure_reader_only(out, Budget(budget.path, resume=True))
                budget.charge("openai", 1, 1, lambda: (None, dict(input=1, output=1)))
                with self.assertRaisesRegex(ValueError, "judging has begun"):
                    ensure_reader_only(out, Budget(budget.path, resume=True))

        def test_resume_preserves_spend_and_requires_exact_reader_identity(self):
            from tempfile import TemporaryDirectory
            from sample import Budget, OPENAI_CAP, ReaderCheckpoint

            with TemporaryDirectory() as directory:
                out = Path(directory)
                path = out / "reader-checkpoint.ndjson"
                ReaderCheckpoint(path, resume=False).save("q", "draft", "original", "cached")
                checkpoint = ReaderCheckpoint(path, resume=True)
                self.assertEqual(checkpoint.find("q", "draft", "original"), "cached")
                self.assertIsNone(checkpoint.find("q", "rewrite", "original"))
                with self.assertRaisesRegex(ValueError, "does not match"):
                    checkpoint.find("q", "draft", "changed")
                with patch("sample.READER_LIMIT", 1):
                    with self.assertRaisesRegex(ValueError, "does not match"):
                        checkpoint.find("q", "draft", "original")
                write_rows(path, [dict(question_id="q", stage="draft", response="legacy")])
                with self.assertRaisesRegex(ValueError, "no recorded prompt hash"):
                    ReaderCheckpoint(path, resume=True)

                ledger = out / "spend.json"
                budget = Budget(ledger)
                budget.charge("openai", 0, 200000, lambda: ("ok", dict(input=0, output=200000)))
                resumed = Budget(ledger, resume=True)
                self.assertEqual(resumed.spent["openai"], OPENAI_CAP)
                self.assertEqual(
                    resumed.cumulative_projection({"openai": 1, "anthropic": 2}),
                    {"openai": OPENAI_CAP + 1, "anthropic": 2},
                )
                with self.assertRaisesRegex(RuntimeError, "budget stop"):
                    resumed.charge("openai", 1, 1, lambda: self.fail("dispatched over cumulative cap"))
                budget.checkpoint(unsettled=True)
                with self.assertRaisesRegex(ValueError, "unsettled"):
                    Budget(ledger, resume=True)

        def test_sample_judge_retries_refusals_and_empty_responses(self):
            from sample import judge_text

            refusal = SimpleNamespace(type="message", content=[SimpleNamespace(type="refusal")])
            refused = SimpleNamespace(status="completed", output=[refusal], output_text="partial text")
            empty = SimpleNamespace(status="completed", output=[], output_text="  ")
            usable = SimpleNamespace(status="completed", output=[], output_text="valid text")
            for first in (refused, empty):
                generate = Mock(side_effect=[first, usable])
                self.assertEqual(judge_text(generate), "valid text")
                self.assertEqual(generate.call_count, 2)
            generate = Mock(side_effect=[refused, empty])
            with self.assertRaisesRegex(RuntimeError, "no usable output after retry"):
                judge_text(generate)
            self.assertEqual(generate.call_count, 2)

        def check_verdict_retry(self, kind, bad, valid):
            from sample import judge_text

            def response(output):
                return SimpleNamespace(status="completed", output=[], output_text=output)

            generate = Mock(side_effect=[response(bad), response(valid)])
            self.assertEqual(judge_text(generate, kind), valid)
            self.assertEqual(generate.call_count, 2)
            generate = Mock(return_value=response(bad))
            with self.assertRaisesRegex(RuntimeError, "no usable output after retry"):
                judge_text(generate, kind)
            self.assertEqual(generate.call_count, 2)

        def test_sample_judge_retries_unparseable_facts(self):
            self.check_verdict_retry("fact", "Cannot determine", "no")
            self.check_verdict_retry("fact", "Cannot determine", "**Yes**")

        @needs_scorer
        def test_sample_judge_retries_unparseable_verdicts(self):
            from sample import judge_text
            from src.utils import eval_utils

            self.check_verdict_retry("correctness", "{}", '{"aligned":"no"}')
            self.check_verdict_retry("correctness", '{"aligned":"maybe"}', '{"aligned":"**Yes**"}')

            generate = Mock(return_value=SimpleNamespace(status="completed", output=[], output_text="**Yes**"))
            llm = SimpleNamespace(generate=lambda _messages: iter([judge_text(generate, "fact")]))
            with patch.object(eval_utils, "get_llm", return_value=llm):
                self.assertTrue(eval_utils.validate_single_fact("answer", "fact"))
            generate.assert_called_once()

        def test_sample_documents_are_copied_only_from_corpus_sources(self):
            from tempfile import TemporaryDirectory
            from sample import copy_sample_sources

            with TemporaryDirectory() as directory:
                root = Path(directory).resolve()
                docid = "dsid_" + "a" * 32
                rel = Path("source") / (docid + ".json")
                retrieval = root / "retrieval"
                source = retrieval / "generated_data/sources" / rel
                source.parent.mkdir(parents=True)
                external = root / rel.name
                write_json(external, {"dataset_doc_uuid": docid})
                source.symlink_to(external)
                with self.assertRaisesRegex(ValueError, "escapes sources"):
                    copy_sample_sources(retrieval, root / "out", {docid: str(rel)}, {docid})
                with self.assertRaisesRegex(ValueError, "Invalid corpus document path"):
                    copy_sample_sources(retrieval, root / "out", {docid: str(external)}, {docid})
                source.unlink()
                source.write_bytes(external.read_bytes())
                self.assertEqual(copy_sample_sources(retrieval, root / "out", {docid: str(rel)}, {docid}),
                                 {docid: str(rel)})
                self.assertEqual((root / "out/generated_data/sources" / rel).read_bytes(), source.read_bytes())

        def test_reserves_output_before_dispatch_and_keeps_actual_usage(self):
            from tempfile import TemporaryDirectory
            from sample import Budget, OPENAI_CAP, RATES

            with TemporaryDirectory() as directory:
                budget = Budget(Path(directory) / "spend.json")
                rate_in, rate_out = RATES["openai"]
                budget.spent["openai"] = OPENAI_CAP - rate_in - 2 * rate_out
                self.assertEqual(budget.charge("openai", 1, 2, lambda: ("ok", dict(input=1, output=1))), "ok")
                with self.assertRaisesRegex(RuntimeError, "budget stop"):
                    budget.charge("openai", 1, 1, lambda: self.fail("dispatched over cap"))
                self.assertEqual(budget.spent["openai"], OPENAI_CAP - rate_out)
                self.assertEqual(budget.usage["openai"], dict(input=1, output=1))
                self.assertTrue(json.loads(budget.path.read_text())["stopped"])

        @needs_scorer
        def test_mock_scorer_does_not_create_paid_submission_or_corrections(self):
            from tempfile import TemporaryDirectory

            with TemporaryDirectory() as directory:
                out = Path(directory)
                def score():
                    self.assertEqual(Path(sys.argv[sys.argv.index("--updated-questions-file") + 1]).name,
                                     "mock-questions-updated.jsonl")
                    destination = Path(sys.argv[sys.argv.index("--results-file") + 1])
                    write_json(destination, dict(aggregate_stats=dict(skipped_rows=0, completed_questions=1)))

                with patch.object(scorer, "main", side_effect=score):
                    run_scorer(out, scorer, out / "questions.jsonl", [{"answer": "reference"}], MockJudge(len))
                self.assertTrue((out / "mock-answers.jsonl").exists())
                self.assertFalse((out / "answers.jsonl").exists())

    suite = unittest.TestSuite(map(unittest.defaultTestLoader.loadTestsFromTestCase,
                                   (OfficialScorerTest, CorpusIndexTest, JudgeHealthTest, ReaderCacheTest, SampleBudgetTest)))
    if not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful():
        raise ValueError("Benchmark unit tests failed")


def main(mode, cache, out, title_chars, index_chars, reader_cache_file=None):
    import tiktoken

    encoding = tiktoken.get_encoding("o200k_base") if mode == "estimate" else None
    tokens = (lambda text: len(encoding.encode_ordinary(text))) if encoding else (lambda _: 0)
    sys.path.insert(0, str(release.scorer_tree(cache)))
    from src.scripts.answer_evaluation import metrics_based_eval as scorer
    from src.utils import document_content as canonical

    if mode == "smoke":
        smoke_unit_tests(scorer)
        fixture = json.loads(FIXTURE.read_text(encoding="utf-8"))
        questions_file = out / "questions.jsonl"
        write_rows(questions_file, fixture["questions"])
        documents = {
            row["dataset_doc_uuid"]: ("fixture", *canonical.extract_document_content(row),
                                      json.dumps(row, ensure_ascii=False).encode())
            for row in fixture["documents"]
        }
        source_rows, count, indexed, corpus_tokens = index_documents(
            ((dsid, *doc) for dsid, doc in documents.items()), None, title_chars, index_chars)
    else:
        questions_file = release.pinned_file(cache / "questions.jsonl", release.ONYX + "/questions.jsonl", release.QUESTIONS_SHA)
        archive_path = release.pinned_file(cache / "onyx-corpus.tar.gz", release.ARCHIVE, release.ARCHIVE_SHA)
        log("Scanning pinned EnterpriseRAG-Bench corpus")
        with tarfile.open(archive_path, "r|gz") as archive:
            source_rows, count, indexed, corpus_tokens = index_documents(
                source_documents(archive, canonical), encoding, title_chars, index_chars)
        if count != DOCS or source_rows != SOURCE_ROWS:
            raise ValueError(f"Unexpected corpus size: {count:,} distinct IDs in {source_rows:,} document rows")
    questions = scorer.load_questions(str(questions_file))
    if len(questions) != (1 if mode == "smoke" else QUESTIONS):
        raise ValueError("Unexpected question count")
    request(action="verify-index", documents=indexed)
    ranked = {qid: request(action="search", question=q["question"]) for qid, q in questions.items()}
    write_json(out / "retrieval.json", ranked)
    if mode == "retrieval":
        summary = retrieval_summary(questions, ranked)
        write_json(out / "summary.json", dict(summary, corpus_documents=count, indexed_documents=indexed,
                                               corpus_sha256=release.ARCHIVE_SHA, questions_sha256=release.QUESTIONS_SHA,
                                               scorer_sha256=release.SCORER_SHA, retrieval_sha256=release.digest(out / "retrieval.json")))
        log(f"Recall@{SUBMIT_DEPTH}: {summary['recall']:.4f} over {summary['scored']} questions with targets. No model calls.")
        return

    prompts = load_prompts(release.pinned_file(cache / "reader_prompts.py", release.PROMPTS_URL, release.PROMPTS_SHA))
    wanted = {dsid for ids in ranked.values() for dsid in ids}
    wanted.update(dsid for q in questions.values() for dsid in q["expected_doc_ids"])
    if mode != "smoke":
        with tarfile.open(archive_path, "r|gz") as archive:
            documents = {dsid: (source, title, content, raw)
                         for dsid, source, title, content, raw in source_documents(archive, canonical) if dsid in wanted}
    if wanted - documents.keys():
        raise ValueError("Some expected or retrieved IDs could not be hydrated from the pinned corpus")
    uuid_index = {}
    for dsid in sorted(wanted):
        source, _, _, raw = documents[dsid]
        rel = Path(source) / (dsid + ".json")
        path = out / "generated_data/sources" / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(raw)
        uuid_index[dsid] = str(rel)
    write_json(out / "uuid-index.json", uuid_index)

    manifest = dict(mode=mode, corpus_documents=count, source_rows=source_rows,
                    indexed_documents=indexed, questions=len(questions),
                    scorer=dict(commit=release.REV, tree_sha256=release.SCORER_SHA, file=release.SCORER),
                    dataset=dict(archive=release.ARCHIVE, sha256=release.ARCHIVE_SHA, questions_sha256=release.QUESTIONS_SHA)
                    if mode != "smoke" else dict(fixture_sha256=release.digest(FIXTURE)),
                    reader=dict(model=MODEL, prompts_commit=release.PROMPTS_REV, prompts_sha256=release.PROMPTS_SHA,
                                cache_sha256=release.digest(reader_cache_file) if reader_cache_file else None),
                    judge=dict(model=MODEL, reasoning_effort="medium", citation_stripping=True, correction=True),
                    submitted_depth=SUBMIT_DEPTH, context_chars=CONTEXT_CHARS)
    write_json(out / "manifest.json", manifest)

    mock = MockJudge(tokens) if mode != "full" else None
    if not mock:
        from openai import OpenAI
        reader = OpenAI(base_url="https://api.openai.com/v1", timeout=180)
        reader_cache = ReaderCache(out, reader_cache_file)
    reader_inputs = Counter()
    context_sizes = []
    answers = []
    for qid, q in questions.items():
        context = hydrate(ranked[qid], documents)

        def complete(stage, prompt):
            if mock:
                reader_inputs[stage] += tokens(prompt)
                if stage == "critique":
                    return MOCK_CRITIQUE
                if mode == "smoke":
                    return documents[ranked[qid][0]][2]
                return q["gold_answer"] or "Insufficient evidence."
            return reader_cache.complete(qid, stage, prompt, reader.responses.create)

        if mock and mode == "smoke" and (not ranked[qid] or ranked[qid][0] != q["expected_doc_ids"][0]):
            raise ValueError("Smoke query did not retrieve its expected document first")
        context_sizes.append(tokens(context))
        answer = read_answer(prompts, q["question"], context, complete)
        answers.append(dict(question_id=qid, answer=answer, document_ids=ranked[qid][:SUBMIT_DEPTH]))
        with (out / "reader-checkpoint.ndjson").open("a", encoding="utf-8") as checkpoint:
            checkpoint.write(json.dumps(answers[-1], ensure_ascii=False) + "\n")

    results = run_scorer(out, scorer, questions_file, answers, mock)
    if mock and mock.unknown:
        raise ValueError("Encountered unexpected judge prompts: " + repr(mock.unknown[:2]))
    if mode == "smoke":
        row, = results["questions"]
        if (not row["answer_correct"] or row["document_recall_pct"] != 100
                or row["completeness_pct"] != 100 or mock.calls["documents"] != 1):
            raise ValueError("Smoke scorer did not exercise the expected result")
        log(f"Smoke passed: {indexed} documents, {len(answers)} question, 3 stub reader calls, "
            f"{sum(mock.calls.values())} stub judge calls; no paid calls.")
    elif mode == "estimate":
        write_json(out / "token-counts.json", dict(
            encoding=encoding.name, corpus_tokens=corpus_tokens, corpus_documents=count,
            source_rows=source_rows, indexed_documents=indexed,
            sample_modulus=SAMPLE_MOD, questions=len(questions), context_tokens=dict(
                total=sum(context_sizes), median=statistics.median(context_sizes), max=max(context_sizes)),
            reader_input_tokens=dict(reader_inputs), judge_input_tokens=dict(mock.inputs), judge_calls=dict(mock.calls)))
        log(f"Estimate measured {count:,} documents, {indexed:,} indexed, {len(questions)} questions; no paid calls.")
    else:
        log("Official scorer completed all questions.")


if __name__ == "__main__":
    mode, cache_dir, out_dir, title_chars, index_chars, *reader_cache = sys.argv[1:]
    main(mode, Path(cache_dir), Path(out_dir), int(title_chars), int(index_chars),
         Path(reader_cache[0]) if reader_cache else None)
