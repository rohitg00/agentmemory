"""Fit a local text classifier from labeled examples in one supplied history."""

import base64
import hashlib
import json
import re
import sys
from collections import Counter

import numpy as np


def lexical_features(texts, train):
    def terms(text):
        words = re.findall(r"\w+|[!?$]", text.lower())
        prefixes = ("^" + " ".join(words[:n]) for n in range(1, min(4, len(words) + 1)))
        pairs = ("+" + a + " " + b for a, b in zip(words, words[1:]))
        return set(words).union(prefixes, pairs)

    features = [terms(text) for text in texts]
    # Derive vocabulary and frequency cutoffs exclusively from the training examples.
    counts = Counter(term for i in train for term in sorted(features[i]))
    vocab = {term: i for i, (term, n) in enumerate(counts.most_common(384)) if n >= 4}
    matrix = np.zeros((len(texts), len(vocab)))
    for row, tokens in zip(matrix, features):
        for term in tokens.intersection(vocab):
            row[vocab[term]] = 1.6 if term.startswith("^") else 1
    return normalize(matrix)


def normalize(matrix):
    return matrix / np.maximum(1e-8, np.linalg.norm(matrix, axis=1, keepdims=True))


def candidates(embeddings, texts, train, labels, queries, selected=None):
    targets = np.eye(labels.max() + 1)[labels]
    for lexical in (False, True):
        if selected and selected[0] != lexical:
            continue
        features = embeddings
        if lexical:
            features = np.hstack([features, 0.42 * lexical_features(texts, train)])
        center = features[train].mean(0)
        x, z = features[train] - center, features[queries] - center
        if not selected or selected[1] == "ridge":
            values, basis = np.linalg.eigh(x.T @ x)
            mean = targets.mean(0)
            left, right = z @ basis, basis.T @ (x.T @ (targets - mean))
            for penalty in (0.1, 1, 5):
                key = (lexical, "ridge", penalty)
                if not selected or key == selected:
                    scores = left @ (right / (np.maximum(0, values[:, None]) + penalty)) + mean
                    yield key, scores.argmax(1)
        if not selected or selected[1] == "cosine":
            # Bound the similarity matrix even when many queries share a single archive.
            for scale in (8, 16):
                key = (lexical, "cosine", scale)
                if selected and key != selected:
                    continue
                predictions = []
                docs = normalize(x).T
                for start in range(0, len(z), 128):
                    sim = normalize(z[start:start + 128]) @ docs
                    weights = np.exp(scale * (sim - sim.max(1, keepdims=True)))
                    predictions.extend((weights @ targets).argmax(1))
                yield key, np.asarray(predictions)


def validation_fold(text):
    # Copies of the same message must stay together, including across chunk boundaries.
    return int(hashlib.sha256(text.encode()).hexdigest()[:8], 16) % 7 == 0


def classify(data):
    texts = data["texts"]
    examples = np.asarray(data["examples"])
    queries = np.asarray(data["queries"])
    names, labels = np.unique(data["labels"], return_inverse=True)
    vectors = np.frombuffer(base64.b64decode(data["vectors"], validate=True), np.float32)
    vectors = vectors.reshape(len(texts), 384).astype(np.float64)
    validation = np.asarray([validation_fold(texts[i]) for i in examples])
    if not validation.any() or validation.all():
        raise ValueError("Not enough distinct examples for calibration")
    candidates_cv = candidates(vectors, texts, examples[~validation], labels[~validation], examples[validation])
    key, predictions = max(candidates_cv, key=lambda pair: (pair[1] == labels[validation]).sum())
    _, assignments = next(candidates(vectors, texts, examples, labels, queries, key))
    return [{"predictions": names[assignments].tolist(), "method": key,
             "validation": int(validation.sum()), "correct": int((predictions == labels[validation]).sum())}]


if __name__ == "__main__":
    print(json.dumps(classify(json.load(sys.stdin)), allow_nan=False))
