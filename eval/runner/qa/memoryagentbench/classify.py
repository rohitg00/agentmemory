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
    matrix = np.zeros((len(texts), len(vocab)), dtype=np.float32)
    for row, tokens in zip(matrix, features):
        for term in tokens.intersection(vocab):
            row[vocab[term]] = 1.6 if term.startswith("^") else 1
    return normalize(matrix)


def normalize(matrix):
    matrix /= np.maximum(1e-8, np.linalg.norm(matrix, axis=1, keepdims=True))
    return matrix


RIDGE_PENALTY = 0.1
COSINE_SCALE = 16


def ridge_scores(x, z, targets):
    mean = targets.mean(0)
    cov = x.T @ x
    cov.flat[::cov.shape[0] + 1] += RIDGE_PENALTY
    return z @ np.linalg.solve(cov, x.T @ (targets - mean)) + mean


def neighbor_scores(x, z, targets):
    # Normalize votes per query so they can be combined with the ridge estimates.
    # Only materialize 128 rows of the similarity matrix at once.
    votes = np.empty((len(z), targets.shape[1]), dtype=np.float32)
    for start in range(0, len(z), 128):
        sim = z[start:start + 128] @ x.T
        sim -= sim.max(1, keepdims=True)
        np.exp(COSINE_SCALE * sim, out=sim)
        votes[start:start + 128] = (sim @ targets) / sim.sum(1, keepdims=True)
    return votes


def candidates(embeddings, texts, train, labels, queries, selected=None):
    targets = np.eye(labels.max() + 1, dtype=np.float32)[labels]
    method = selected[1] if selected else None
    for lexical in (False, True):
        if selected and selected[0] != lexical:
            continue
        features = embeddings
        if lexical:
            features = np.hstack([features, 0.42 * lexical_features(texts, train)])
        center = features[train].mean(0)
        x, z = normalize(features[train] - center), normalize(features[queries] - center)
        if method != "cosine":
            ridge = ridge_scores(x, z, targets)
            if method != "hybrid":
                yield (lexical, "ridge", RIDGE_PENALTY), ridge.argmax(1)
        if method != "ridge":
            votes = neighbor_scores(x, z, targets)
            if method != "hybrid":
                yield (lexical, "cosine", COSINE_SCALE), votes.argmax(1)
        if method in (None, "hybrid"):
            yield (lexical, "hybrid", COSINE_SCALE), (votes + ridge).argmax(1)


def validation_fold(text):
    # Copies of the same message must stay together, including across chunk boundaries.
    return int(hashlib.sha256(text.encode()).hexdigest()[:8], 16) % 7 == 0


def classify(data):
    texts = data["texts"]
    examples = np.asarray(data["examples"])
    queries = np.asarray(data["queries"])
    names, labels = np.unique(data["labels"], return_inverse=True)
    vectors = np.frombuffer(base64.b64decode(data["vectors"], validate=True), np.float32)
    vectors = vectors.reshape(len(texts), 384)
    validation = np.asarray([validation_fold(texts[i]) for i in examples])
    if not validation.any() or validation.all():
        raise ValueError("Not enough distinct examples for calibration")
    # Repeated examples in the history should vote only once during calibration.
    held = np.unique(np.column_stack((examples[validation], labels[validation])), axis=0)
    candidates_cv = candidates(vectors, texts, examples[~validation], labels[~validation], held[:, 0])
    key, predictions = max(candidates_cv, key=lambda pair: ((pair[1] == held[:, 1]).sum(), pair[0][1] != "hybrid"))
    _, assignments = next(candidates(vectors, texts, examples, labels, queries, key))
    return [{"predictions": names[assignments].tolist(), "method": key,
             "validation": len(held), "correct": int((predictions == held[:, 1]).sum())}]


if __name__ == "__main__":
    print(json.dumps(classify(json.load(sys.stdin)), allow_nan=False))
