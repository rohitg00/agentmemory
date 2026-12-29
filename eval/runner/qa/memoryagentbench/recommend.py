"""Offline ReDial reader. Fit title and word associations from prior dialogues only."""

import json
import math
import re
import sys
from collections import Counter, defaultdict


def title_index(catalog):
    root = {}
    for title in sorted(set(catalog)):
        parts = re.findall(r"[^\W_]+", title.lower())
        if parts:
            branch = root
            for part in parts:
                branch = branch.setdefault(part, {})
            branch[""] = title
    return root


def mentions(words, index):
    # A release year distinguishes movie names such as It and Up from ordinary speech.
    i = 0
    while i < len(words):
        branch = index
        match = None
        for j in range(i, len(words) - 1):
            branch = branch.get(words[j])
            if not branch:
                break
            if "" in branch and re.fullmatch(r"(?:19|20)\d\d", words[j + 1]):
                match = j + 2, branch[""]
        if match:
            i, title = match
            yield title
        else:
            i += 1


def turns(text, index):
    parts = re.split(r"\b(User|System)\s*:", text)
    for role, line in zip(parts[1::2], parts[2::2]):
        if not line.strip():
            continue
        words = re.findall(r"[^\W_]+", line.lower())
        yield role, set(mentions(words, index)), {w for w in words if len(w) > 2 and not w.isdecimal()}


def scaled(scores):
    peak = max(scores.values(), default=1)
    return {title: score / peak for title, score in scores.items()}


def recommend(chunks, questions, catalog):
    index = title_index(catalog)
    history = re.split(r"Dialogue\s+\d+:\s*", " ".join(chunks))[1:]
    frequency, suggested, documents = Counter(), Counter(), Counter()
    pairs, context = defaultdict(Counter), defaultdict(Counter)
    for dialogue in history:
        titles, proposals, terms = set(), set(), set()
        for role, movies, words in turns(dialogue, index):
            titles.update(movies)
            terms.update(words)
            if role == "System":
                proposals.update(movies)
        frequency.update(titles)
        suggested.update(proposals)
        documents.update(terms)
        weight = 1 / math.sqrt(max(1, len(titles) - 1))
        for title in titles:
            for neighbor in titles - {title}:
                pairs[title][neighbor] += weight
        for word in terms:
            context[word].update(titles)
    if not frequency:
        raise ValueError("No dated titles in ReDial history")
    popular = sorted(frequency, key=lambda t: (-suggested[t], t))

    def predict(question):
        seen, terms = {}, {}
        dialogue = list(turns(question, index))
        for i, (_, movies, words) in enumerate(dialogue):
            age = len(dialogue) - i - 1
            seen.update(dict.fromkeys(movies, age))
            terms.update(dict.fromkeys(words, age))
        related, topical = Counter(), Counter()
        for title, age in sorted(seen.items()):
            weight = 1 / ((frequency[title] + 10) ** 0.6 * (1 + 0.75 * age))
            for movie, count in pairs.get(title, {}).items():
                if movie not in seen:
                    related[movie] += weight * count / (frequency[movie] + 10) ** 0.2
        for word, age in sorted(terms.items()):
            df = documents[word]
            if 1 < df < 0.2 * len(history):
                weight = math.log(len(history) / df) ** 2 / (df + 12) ** 0.8 / (1 + 0.35 * age)
                for movie, count in context[word].items():
                    if movie not in seen:
                        topical[movie] += weight * count
        associations = scaled(related)
        keywords = scaled({t: v / math.sqrt(frequency[t] + 10) for t, v in topical.items()})

        def priority(title):
            score = associations.get(title, 0) + 0.5 * keywords.get(title, 0)
            return -score, -suggested[title], title

        ranked = sorted(associations.keys() | keywords.keys(), key=priority)[:20]
        for movie in popular:
            if len(ranked) == 20:
                break
            if movie not in seen and movie not in ranked:
                ranked.append(movie)
        return "\n".join(f"{i}. {title}" for i, title in enumerate(ranked, 1))

    return [predict(question) for question in questions]


if __name__ == "__main__":
    json.dump(recommend(**json.load(sys.stdin)), sys.stdout)
