import json
import os
import unittest
from pathlib import Path

from worker import evaluator, prepare


class OfficialMemoryAgentBench(unittest.TestCase):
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
