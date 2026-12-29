import json
import sys
from collections import Counter

from upstream import (
    RAG_QUERY, chunk_text_into_sentences, fluency_prompt_book, get_anscheck_prompt, movie_names,
    normalize_dataset_name, parse_json, post_process, precision_prompt_book, recall_prompt_book,
)


MAX_TOKENS = {
    "ruler_qa": 50, "longmemeval": 50, "eventqa": 40, "in_context_learning": 20,
    "recsys_redial": 300, "infbench_sum": 1200, "detective_qa": 2000, "factconsolidation": 10,
}


def chunk_context(text):
    from nltk import redos

    # Punkt's lazy regex iterator is timed across the whole document, including
    # the time spent classifying sentences. The pinned ReDial corpus is 5.7M characters.
    default = redos.DEFAULT_TIMEOUT
    try:
        redos.DEFAULT_TIMEOUT = max(default, min(60.0, len(text) / 100_000))
        return chunk_text_into_sentences(text)
    finally:
        redos.DEFAULT_TIMEOUT = default


def prepare(split, rows, stratify, limit, fixture=False):
    counts = Counter()
    used = 0
    for index, row in enumerate(rows):
        metadata = row["metadata"]
        source = metadata["source"]
        task = normalize_dataset_name(source)
        questions, answers, ids = row["questions"], row["answers"], metadata["qa_pair_ids"]
        if not questions or not len(questions) == len(answers) == len(ids):
            raise ValueError(f"Misaligned QA fields: {split}/{source}/{index}")
        selected = []
        for i, (question, refs, upstream_id) in enumerate(zip(questions, answers, ids)):
            if (stratify and counts[source] >= stratify) or (limit and used >= limit):
                break
            if not question or not refs or not upstream_id:
                raise ValueError(f"Missing QA fields: {split}/{source}/{index}/{i}")
            data = {
                "question": question, "answers": refs, "upstreamId": upstream_id, "ordinal": i,
                "query": RAG_QUERY[task].format(question=question),
                "maxTokens": MAX_TOKENS[task],
            }
            if task == "longmemeval":
                data.update(questionId=metadata["question_ids"][i], questionType=metadata["question_types"][i])
            if task == "infbench_sum":
                data["keypoints"] = metadata["keypoints"]
            selected.append(data)
            counts[source] += 1
            used += 1
        if selected:
            chunks = [row["context"]] if fixture else chunk_context(row["context"])
            yield {"split": split, "source": source, "index": index,
                   "chunks": [chunk for chunk in chunks if chunk.strip()], "questions": selected}


def load(path, split, stratify, limit):
    if split == "fixture":
        with open(path, encoding="utf8") as data:
            rows = json.load(data)
        result = [group for key, value in rows.items() for group in prepare(key, value, 0, 0, fixture=True)]
    else:
        from pyarrow.parquet import ParquetFile

        parquet = ParquetFile(path)
        rows = (row for batch in parquet.iter_batches(batch_size=1) for row in batch.to_pylist())
        result = list(prepare(split, rows, stratify, limit))
    print(json.dumps(result, ensure_ascii=False))


def evaluator(request):
    action = request["action"]
    if action == "movie-catalog":
        return sorted(set(movie_names().values()))
    task, output = request["task"], request["output"]
    if action == "metrics":
        scores, _ = post_process({"output": output}, task["answers"], {"sub_dataset": task["source"]})
        return {metric: float(score) for metric, score in scores.items()}
    if action == "longmem":
        return get_anscheck_prompt(task["questionType"], request["question"], task["answers"],
                                   output, abstention="_abs" in task["questionId"])
    if action == "summary-prompts":
        keypoints = "\n".join(f"{i+1}. {kp}" for i, kp in enumerate(task["keypoints"]))
        return [
            fluency_prompt_book.format(text=output.strip()),
            recall_prompt_book.format(keypoints=keypoints, summary=output.strip()),
            precision_prompt_book.format(expert_summary=task["answers"][0], summary=output.strip()),
        ]
    if action == "summary-metrics":
        fluency, recall, precision = (parse_json(text) for text in output)
        f = fluency["fluency"]
        found, total = recall["recall"], len(task["keypoints"])
        supported, sentence_count = precision["precision"], precision["sentence_count"]
        if f not in (0, 1) or not 0 <= found <= total or not 0 <= supported <= sentence_count:
            raise ValueError("Invalid official summary judge counts")
        rec = found / total if total > 0 else 0
        prec = supported / sentence_count if sentence_count > 0 else 0
        f1 = f * 2 * rec * prec / (rec + prec) if rec + prec > 0 else 0
        return {"gpt-4-fluency": f, "gpt-4-recall": rec, "gpt-4-precision": prec, "gpt-4-f1": f1}
    raise ValueError(f"Unknown evaluator action: {action}")


if __name__ == "__main__":
    if sys.argv[1] == "load":
        load(sys.argv[2], sys.argv[3], int(sys.argv[4]), int(sys.argv[5]))
    else:
        for line in sys.stdin:
            try:
                result = {"value": evaluator(json.loads(line))}
            except Exception as error:
                result = {"error": str(error)}
            print(json.dumps(result, allow_nan=False), flush=True)
