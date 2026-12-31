import base64
import json
import os
import unittest
from unittest.mock import patch
from pathlib import Path

import numpy as np

from classify import candidates, classify, lexical_rows, tokenize, validation_fold
from recommend import mentions, recommend, title_index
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

    def test_offices_share_a_jurisdiction_without_sharing_an_incumbent(self):
        graph = fact_graph([
            "0. The President of Lumen is Alma. 1. The Vice President of Lumen is Lila.",
            "2. The Prime Minister of Lumen is Paolo. 3. The Governor-General of Lumen is May.",
            "4. The Governor of Lumen is Kim. 5. The PRESIDENT of Lumen is Asha.",
            "6. Paolo is a citizen of Ibis. 7. The Chancellor of Ibis is Zed.",
            "8. The Comptroller of Ibis is Kate. 9. The Comptroller of Ibis is Ola.",
        ])
        for title, person in [
            ("President", "Asha"), ("Vice President", "Lila"), ("Prime Minister", "Paolo"),
            ("Governor", "Kim"), ("Governor-General", "May"),
        ]:
            with self.subTest(title=title):
                self.assertEqual(fact_answer(graph, f"Who is the {title} of Lumen?"), person)
        self.assertEqual(fact_answer(graph, "Who is the Comptroller of Ibis?"), "Ola")
        self.assertEqual(fact_answer(graph, "Who is the chancellor of the country of citizenship of the prime minister of Lumen?"), "Zed")
        self.assertEqual(fact_answer(graph, "Who is the mayor of Lumen?"), "Unknown")
        self.assertEqual(fact_answer(graph, "Who is the vice president of Ibis?"), "Unknown")

    def test_fact_filter_preserves_patterns_and_case_folding(self):
        graph = fact_graph([
            "0. The author of Journeys is Lee. 1. Lee IS A CITIZEN OF Ghana.",
            "2. Lee worKed in the city of Accra. 3. Lee’s child is Mara.",
            "4. The original broadcaster of Journeys is Radio One.",
        ])
        self.assertEqual(graph["journeys"], {"author": "Lee", "broadcast": "Radio One"})
        self.assertEqual(graph["lee"], {"citizen": "Ghana", "work": "Accra", "child": "Mara"})

    def test_work_city_is_distinct_from_profession_and_employer(self):
        graph = fact_graph([
            "0. The author of Night Train is Mara. 1. Mara worked in the city of Accra.",
            "2. Mara works in the field of Medicine. 3. Mara is employed by Sunrise.",
            "4. Mara worked in the city of Nairobi. 5. Mara was born in the city of Dakar.",
            "6. The headquarters of Sunrise is located in the city of Paris.",
            "7. Sunrise was founded in the city of Madrid.",
            "8. Medicine was founded in the city of Oslo. 9. Mara died in the city of Geneva.",
        ])
        for question in [
            "In what city did the author of Night Train have a job?",
            "Which city did Mara have her occupation in?",
            "In which city was Mara employed?",
        ]:
            self.assertEqual(fact_answer(graph, question), "Nairobi")
        self.assertEqual(fact_answer(graph, "What is Mara's occupation?"), "Medicine")
        self.assertEqual(fact_answer(graph, "Who is Mara employed by?"), "Sunrise")
        self.assertEqual(fact_answer(graph, "Which city was Mara born in?"), "Dakar")
        self.assertEqual(fact_answer(graph, "Which city was Mara born in before she was employed?"), "Dakar")
        self.assertEqual(fact_answer(graph, "In which city did Mara die after leaving her job?"), "Geneva")
        self.assertEqual(fact_answer(graph, "In which city was Mara employed before her death?"), "Nairobi")
        self.assertEqual(fact_answer(graph, "In which city was Mara's occupation founded?"), "Oslo")
        self.assertEqual(fact_answer(graph, "In which city is Mara's place of employment?"), "Nairobi")
        self.assertEqual(fact_answer(graph, "In which city is the headquarters of Mara's place of employment?"), "Paris")
        self.assertEqual(fact_answer(graph, "What city was Mara's place of employment founded in?"), "Madrid")
        for question, city in [
            ("In which city was the company Mara worked for before retiring founded?", "Madrid"),
            ("In which city was the company Mara worked for after graduation headquartered?", "Paris"),
            ("In what city was Mara's place of employment before she retired founded?", "Madrid"),
            ("In what city did Mara work before her company moved headquarters?", "Nairobi"),
            ("In what city was Mara born before her company was founded?", "Dakar"),
            ("In what city was Mara's place of employment before her company moved headquarters?", "Nairobi"),
            ("In which city did Mara work for her company before her employer moved headquarters?", "Nairobi"),
            ("In which city was Mara employed before her company was founded?", "Nairobi"),
            ("In which city was the business where Mara was employed before retiring founded?", "Madrid"),
            ("In which city was the firm where Mara was employed after graduation headquartered?", "Paris"),
            ("Which city was the firm Mara worked for before its headquarters moved established in?", "Madrid"),
        ]:
            with self.subTest(question=question):
                self.assertEqual(fact_answer(graph, question), city)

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
        self.assertEqual(classify(dict(data, examples=data["examples"] * 5, labels=data["labels"] * 5)), [result])
        with self.assertRaises(ValueError):
            classify(dict(data, examples=[0, 0], labels=["5", "5"]))

    def test_calibrated_methods_replay_across_batch_boundaries(self):
        texts = ["first", "second", "third", "fourth"]
        vectors = np.array([[1, 0], [0, 1], [0, 0], [0, 0]], dtype=np.float32)
        original = vectors.copy()
        queries = np.arange(257) % 2
        args = (vectors, tokenize(texts), np.arange(4), np.array([0, 1, 2, 2]), queries)
        with np.errstate(invalid="raise", divide="raise"):
            methods = dict(candidates(*args))
            self.assertEqual({method for _, method, _ in methods}, {"cosine", "softmax", "softmax-ridge"})
            self.assertEqual(len(methods), 3)
            for key, predictions in methods.items():
                self.assertEqual(predictions.tolist(), queries.tolist())
                replay, = candidates(*args, selected=key)
                self.assertEqual(replay[0], key)
                np.testing.assert_array_equal(replay[1], predictions)
        np.testing.assert_array_equal(vectors, original)

    def test_query_terms_never_select_the_training_vocabulary(self):
        train = np.arange(8)
        texts = [f"music {i}" if i < 4 else f"travel {i}" for i in train]
        features = tokenize(texts + ["flight music", "unrelated"] + ["flight music"] * 300)
        vectors = np.arange(len(features) * 3, dtype=np.float32).reshape(-1, 3)
        base, _ = lexical_rows(vectors[:8], features[:8], train, np.array([2]))
        queries = np.array([8, 9, 2, *range(10, len(features)), 8])
        expanded, rows = lexical_rows(vectors, features, train, queries)
        np.testing.assert_array_equal(expanded, base)
        np.testing.assert_array_equal(rows[:, :3], vectors[queries])
        np.testing.assert_array_equal(rows[2], expanded[2])
        np.testing.assert_array_equal(rows[-1], rows[0])
        self.assertEqual(base.shape, (8, 7))
        self.assertAlmostEqual(np.linalg.norm(rows[0, 3:]), 0.42, places=5)
        self.assertFalse(rows[1, 3:].any())

    def test_lexical_rows_follow_training_order_even_without_a_vocabulary(self):
        features = tokenize(["rain", "wind", "snow", "hail"])
        vectors = np.arange(12, dtype=np.float32).reshape(4, 3)
        vectors.flags.writeable = False
        train = np.array([2, 0, 2])
        queries = np.array([3, 1, 1])
        x, z = lexical_rows(vectors, features, train, queries)
        np.testing.assert_array_equal(x, vectors[train])
        np.testing.assert_array_equal(z, vectors[queries])
        x[0, 0] = -1
        self.assertEqual(x[2, 0], 6)
        self.assertEqual(vectors[2, 0], 6)

    def test_lexical_candidates_distinguish_topics_with_identical_embeddings(self):
        texts = [f"music {i}" if i < 4 else f"travel {i}" for i in range(8)]
        features = tokenize(texts + ["travel tips", "music history"])
        vectors = np.zeros((10, 384), dtype=np.float32)
        labels = np.repeat([0, 1], 4)
        with np.errstate(invalid="raise", divide="raise", over="raise"):
            methods = candidates(vectors, features, np.arange(8), labels, np.array([8, 9]))
            for (lexical, method, _), predictions in methods:
                if lexical:
                    self.assertEqual(predictions.tolist(), [1, 0], method)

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

    def test_movie_mentions_require_dates_and_resolve_overlapping_titles(self):
        index = title_index(["It", "Like It", "Up", "The Year 2001", "The Year"])
        words = "like it 1990 it is up to you the year 2001 2012 it 2017".split()
        self.assertEqual(list(mentions(words, index)), ["Like It", "The Year 2001", "It"])

    def test_recommendations_prefer_follow_ups_and_exclude_seen_titles(self):
        history = [
            "Dialogue 1: User: Lake (1995) System: Zebra (2000)",
            "Dialogue 2: System: Apple (1998) User: Lake (1995)",
        ]
        catalog = ["Lake", "Zebra", "Apple", "Unseen"]
        question = "User: I like Lake (1995)"
        answers = recommend(history, [question, "User: Apple (1998)", "User: Unseen (2023)"], catalog)
        self.assertEqual(answers[0], "1. Zebra\n2. Apple")
        self.assertEqual(answers[0], recommend(history, [question], reversed(catalog))[0])
        self.assertNotIn("Apple", answers[1])
        self.assertEqual(answers[2], "1. Apple\n2. Zebra\n3. Lake")

    def test_recommendations_are_distinct_and_fill_from_history_only(self):
        catalog = [f"Movie {i}" for i in range(24)]
        history = [f"Dialogue {i}: System: {movie} (2001)" for i, movie in enumerate(catalog)]
        questions = ["User: Movie 1 (2001) Movie 1 (2001)", "User: Anything?"]
        first, second = recommend(history, questions, catalog)
        for text in [first, second]:
            picks = {line.split(". ", 1)[1] for line in text.splitlines()}
            self.assertEqual(len(picks), 20)
            self.assertLessEqual(picks, set(catalog))
        self.assertNotIn("Movie 1", [line.split(". ", 1)[1] for line in first.splitlines()])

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
