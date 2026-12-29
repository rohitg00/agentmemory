import base64
import json
import os
import unittest
from unittest.mock import patch
from pathlib import Path

import numpy as np

from classify import candidates, classify, validation_fold
from structured import events, fact_answer, fact_graph, statements
from worker import chunk_context, evaluator, prepare


class OfficialMemoryAgentBench(unittest.TestCase):
    def test_numbered_facts_update_one_relation_across_chunk_boundaries(self):
        chunks = [
            "0. The author of Night Train is Mara. 1. Mara is married to Leo. 2. Leo is a citizen of Chile.",
            "3. Mara is a citizen of Japan. 4. Leo is a citizen of", "Peru. 5. Leo is married to Mara.",
        ]
        graph = fact_graph(chunks)
        self.assertEqual(fact_answer(graph, 'What is the country of citizenship of the spouse of the author of "Night Train"?'), "Peru")
        self.assertEqual(fact_answer(graph, "Who is Mara's spouse?"), "Leo")
        self.assertEqual(fact_answer(graph, "Which country is Mara a citizen of?"), "Japan")
        self.assertEqual(fact_answer(graph, "Who is Dina's spouse?"), "Unknown")
        self.assertEqual(list(statements(["0. Book 4. Part Two. 1. Second fact."])), ["Book 4. Part Two", "Second fact"])
        with self.assertRaises(ValueError):
            fact_graph(["Unnumbered."])

    def test_event_choices_are_data_and_never_executed(self):
        prefix = "1. Mina boards a train.\nBelow is a list of possible subsequent events:\n"
        choices = "['She sat.', \"She didn't sit.\"] Your task is to choose one."
        self.assertEqual(events(prefix + choices), {
            "previous": ["Mina boards a train."], "choices": ["She sat.", "She didn't sit."],
        })
        for invalid in ("[]", "[1,2]", "['one']", "get_choices()"):
            with self.assertRaises(ValueError):
                events(prefix + invalid)

    def test_classification_selects_from_history_without_query_labels(self):
        texts = [f"request {i}" for i in range(70)]
        vectors = np.zeros((len(texts) + 2, 384), dtype=np.float32)
        for i, row in enumerate(vectors):
            row[i % 2] = 1
        repeated = next(i for i, text in enumerate(texts) if validation_fold(text))
        data = {
            "texts": [*texts, "new A", "new B"], "examples": [*range(70), repeated],
            "labels": [*["5", "92"] * 35, ("5", "92")[repeated % 2]], "queries": [71, 70],
            "vectors": base64.b64encode(vectors.tobytes()).decode(),
        }
        result, = classify(data)
        self.assertEqual(result["predictions"], ["92", "5"])
        self.assertEqual(result["validation"], sum(map(validation_fold, texts)))
        self.assertEqual(result["correct"], result["validation"])
        with self.assertRaises(ValueError):
            classify(dict(data, examples=[0, 0], labels=["5", "5"]))

    def test_calibrated_methods_replay_across_batch_boundaries(self):
        texts = ["first", "second", "third", "fourth"]
        vectors = np.array([[1, 0], [0, 1], [0, 0], [0, 0]], dtype=np.float32)
        original = vectors.copy()
        queries = np.arange(257) % 2
        args = (vectors, texts, np.arange(4), np.array([0, 1, 2, 2]), queries)
        with np.errstate(invalid="raise", divide="raise"):
            methods = dict(candidates(*args))
            self.assertEqual(len(methods), 6)
            for key, predictions in methods.items():
                self.assertEqual(predictions.tolist(), queries.tolist())
                replay, = candidates(*args, selected=key)
                self.assertEqual(replay[0], key)
                np.testing.assert_array_equal(replay[1], predictions)
        np.testing.assert_array_equal(vectors, original)

    def test_long_context_preserves_punkt_boundaries_and_restores_timeout(self):
        from nltk import redos

        default = redos.DEFAULT_TIMEOUT
        text = "A. B. Carter played a film. " * 22000
        with patch("worker.chunk_text_into_sentences", side_effect=lambda raw: (raw, redos.DEFAULT_TIMEOUT)):
            raw, budget = chunk_context(text)
            self.assertIs(raw, text)
            self.assertGreater(budget, default)
            self.assertLessEqual(budget, 60)
        self.assertEqual(redos.DEFAULT_TIMEOUT, default)
        with patch("worker.chunk_text_into_sentences", side_effect=ValueError):
            with self.assertRaises(ValueError):
                chunk_context(text)
        self.assertEqual(redos.DEFAULT_TIMEOUT, default)

    def test_strict_icl_and_answer_prefix(self):
        task = {"source": "icl_nlu_8296shot_balance", "answers": ["43"]}
        score = lambda text: evaluator({"action": "metrics", "task": task, "output": text})
        self.assertEqual(score("label: 43")["exact_match"], 0)
        self.assertEqual(score("Answer: 43")["exact_match"], 1)

    def test_aliases_token_f1_and_eventqa_all_elements_recall(self):
        task = {"source": "eventqa_full", "answers": ["the old ferry", "the red boat"]}
        result = evaluator({"action": "metrics", "task": task, "output": "Answer: the old ferry"})
        self.assertEqual(result["substring_exact_match"], 1)
        self.assertEqual(result["f1"], 1)
        self.assertEqual(result["rougeL_f1"], 1)
        self.assertEqual(result["eventqa_recall"], 0)
        result = evaluator({"action": "metrics", "task": task, "output": "the old ferry and the red boat"})
        self.assertEqual(result["eventqa_recall"], 1)

    def test_recsys_edit_distance_and_recall_cutoffs(self):
        task = {"source": "recsys_redial_full", "answers": ["2"]}
        result = evaluator({"action": "metrics", "task": task, "output": "1. Dragon Town\n2. A Quiet Fram"})
        self.assertEqual(result, {"recsys_recall@1": 0, "recsys_recall@5": 1, "recsys_recall@10": 1})

    def test_summary_judge_f1_uses_fluency_gate(self):
        task = {"keypoints": ["a", "b", "c", "d"]}
        replies = ['{"fluency":1}', '{"recall":2}', '{"precision":3,"sentence_count":4}']
        request = {"action": "summary-metrics", "task": task, "output": replies}
        result = evaluator(request)
        self.assertEqual(result["gpt-4-recall"], 0.5)
        self.assertEqual(result["gpt-4-precision"], 0.75)
        self.assertAlmostEqual(result["gpt-4-f1"], 0.6)
        replies[0] = '{"fluency":0}'
        self.assertEqual(evaluator(request)["gpt-4-f1"], 0)

    def test_fixture_question_shape_preserves_context_group_and_refs(self):
        path = Path(os.environ["MAB_MOVIES"]).with_name("fixture.json")
        rows = json.loads(path.read_text())["Conflict_Resolution"]
        result = list(prepare("Conflict_Resolution", rows, 0, 0, fixture=True))
        self.assertEqual(len(result), 1)
        self.assertEqual(len(result[0]["questions"]), 2)
        self.assertEqual(result[0]["questions"][1]["answers"], ["Turin"])


if __name__ == "__main__":
    unittest.main()
