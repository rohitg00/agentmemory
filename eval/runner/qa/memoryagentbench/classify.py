"""Fit a local text classifier from labeled examples in one supplied history."""

import base64
import hashlib
import json
import re
import sys
from collections import Counter
from itertools import chain

import numpy as np


def tokenize(texts):
    find = re.compile(r"\w+|[!?$]").findall

    def terms(text):
        words = find(text.lower())
        result = set(words)
        for n in range(1, min(4, len(words) + 1)):
            result.add("^" + " ".join(words[:n]))
        for a, b in zip(words, words[1:]):
            result.add("+" + a + " " + b)
        return result

    # Share repeated words and pairs only for the lifetime of this history.
    pool = {}
    return [[pool.setdefault(t, t) for t in sorted(terms(text))] for text in texts]


def lexical_rows(embeddings, features, train, queries):
    # Derive vocabulary and frequency cutoffs exclusively from the training examples.
    common = Counter(chain.from_iterable(features[i] for i in train)).most_common(256)
    vocab = {term: (i, 1.6 if term.startswith("^") else 1)
             for i, (term, n) in enumerate(common) if n >= 4}
    indices = np.concatenate((train, queries))
    width = embeddings.shape[1]
    matrix = np.zeros((len(indices), width + len(vocab)), dtype=np.float32)
    # Bound the temporary copy made by NumPy's integer indexing.
    for i in range(0, len(indices), 256):
        matrix[i:i + 256, :width] = embeddings[indices[i:i + 256]]
    terms = matrix[:, width:]
    for row, idx in zip(terms, indices):
        for token in features[idx]:
            entry = vocab.get(token)
            if entry is not None:
                row[entry[0]] = entry[1]
    normalize(terms)
    terms *= 0.42
    return matrix[:len(train)], matrix[len(train):]


def normalize(matrix):
    norm = np.sqrt(np.einsum("ij,ij->i", matrix, matrix))
    matrix /= np.maximum(1e-8, norm[:, None])
    return matrix


RIDGE_PENALTY = 0.1
COSINE_SCALE = 16
EPOCHS = 6


def ridge_scores(x, z, targets):
    mean = targets.mean(0)
    cov = x.T @ x
    cov.flat[::cov.shape[0] + 1] += RIDGE_PENALTY
    return z @ np.linalg.solve(cov, x.T @ (targets - mean)) + mean


def neighbor_labels(x, z, targets):
    # Only materialize 128 rows of the similarity matrix at once.
    labels = np.empty(len(z), dtype=np.intp)
    for start in range(0, len(z), 128):
        sim = z[start:start + 128] @ x.T
        sim -= sim.max(1, keepdims=True)
        sim *= COSINE_SCALE
        np.exp(sim, out=sim)
        labels[start:start + 128] = (sim @ targets).argmax(1)
    return labels


def softmax_scores(x, z, targets):
    # Scale class sums by the square root of their counts to limit the influence
    # of frequent labels. Reuse the probability buffer for residuals.
    weights = (x.T @ targets) * (3 / np.sqrt(np.maximum(1, targets.sum(0))))
    velocity = np.zeros_like(weights)
    p = np.empty_like(targets)
    for step in range(EPOCHS):
        np.matmul(x, weights, out=p)
        p -= p.max(1, keepdims=True)
        np.exp(p, out=p)
        p /= p.sum(1, keepdims=True)
        velocity *= 0.6
        np.subtract(targets, p, out=p)
        velocity += (x.T @ p - 0.1 * weights) * (0.2 / (1 + 0.1 * step))
        weights += velocity
    return z @ weights


def center_rows(x, z):
    center = x.mean(0)
    x -= center
    z -= center
    return normalize(x), normalize(z)


def candidates(embeddings, features, train, labels, queries, selected=None):
    targets = np.eye(labels.max() + 1, dtype=np.float32)[labels]
    method = selected[1] if selected else None
    if method in (None, "cosine"):
        x, z = center_rows(embeddings[train], embeddings[queries])
        yield (False, "cosine", COSINE_SCALE), neighbor_labels(x, z, targets)
        if method:
            return
        del x, z
    x, z = center_rows(*lexical_rows(embeddings, features, train, queries))
    scores = softmax_scores(x, z, targets)
    if method in (None, "softmax"):
        yield (True, "softmax", EPOCHS), scores.argmax(1)
    if method in (None, "softmax-ridge"):
        ridge = ridge_scores(x, z, targets)
        scores -= scores.mean(1, keepdims=True)
        yield (True, "softmax-ridge", EPOCHS), (normalize(scores) + ridge).argmax(1)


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
    # Repeated chunks must not give copies extra weight during training or validation.
    examples, labels = np.unique(np.column_stack((examples, labels)), axis=0).T
    validation = np.asarray([validation_fold(texts[i]) for i in examples])
    if not validation.any() or validation.all():
        raise ValueError("Not enough distinct examples for calibration")
    tokens = tokenize(texts)
    options = candidates(vectors, tokens, examples[~validation], labels[~validation], examples[validation])
    expected = labels[validation]
    key, predictions = max(options, key=lambda pair: (pair[1] == expected).sum())
    _, assignments = next(candidates(vectors, tokens, examples, labels, queries, key))
    return [{"predictions": names[assignments].tolist(), "method": key,
             "validation": len(expected), "correct": int((predictions == expected).sum())}]


if __name__ == "__main__":
    print(json.dumps(classify(json.load(sys.stdin)), allow_nan=False))
