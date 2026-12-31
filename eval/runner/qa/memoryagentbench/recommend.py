"""Offline ReDial reader. Fit title and word associations from prior dialogues only."""

import json
import math
import re
import sys
from collections import Counter, defaultdict
from heapq import nsmallest
from itertools import combinations


def title_index(catalog):
    root = {}
    for title in sorted(set(catalog)):
        parts = re.findall(r"[^\W_]+", title.lower())
        if parts:
            branch = root
            for part in reversed(parts):
                branch = branch.setdefault(part, {})
            branch[""] = title
    return root


def mentions(words, index):
    # A date disambiguates names like It and Up. Keep the longest match at each start.
    matches = {}
    for i, word in enumerate(words):
        if len(word) != 4 or not word.startswith(("19", "20")) or not word.isdecimal():
            continue
        branch = index
        for j in range(i - 1, -1, -1):
            branch = branch.get(words[j])
            if not branch:
                break
            if "" in branch:
                matches[j] = i + 1, branch[""]
    end = 0
    for start in sorted(matches):
        if start >= end:
            end, title = matches[start]
            yield title


def turns(text, index):
    parts = re.split(r"\b(User|System)\s*:", text)
    for role, line in zip(parts[1::2], parts[2::2]):
        if not line.strip():
            continue
        words = re.findall(r"[^\W_]+", line.lower())
        movies = set(mentions(words, index)) if "19" in line or "20" in line else set()
        yield role, movies, {w for w in words if len(w) > 2 and not w.isdecimal()}


def scaled(scores):
    peak = max(scores.values(), default=1)
    return {title: score / peak for title, score in scores.items()}


def recommend(chunks, questions, catalog):
    index = title_index(catalog)
    history = re.split(r"Dialogue\s+\d+:\s*", " ".join(chunks))[1:]
    frequency, suggested, documents = Counter(), Counter(), Counter()
    pairs, context = defaultdict(dict), defaultdict(Counter)
    requests = []
    wanted, watched = set(), set()
    for question in questions:
        seen, terms = {}, {}
        for age, (_, movies, keys) in enumerate(reversed(list(turns(question, index)))):
            for movie in movies:
                seen.setdefault(movie, age)
            for term in keys:
                terms.setdefault(term, age)
        wanted.update(terms)
        watched.update(seen)
        requests.append((seen, terms))
    follows = defaultdict(Counter)
    # Document frequency only increases. Drop a word as soon as it cannot qualify.
    common = math.ceil(0.2 * len(history))
    for dialogue in history:
        proposals, terms = set(), set()
        first = {}
        for step, (role, movies, words) in enumerate(turns(dialogue, index)):
            for name in movies:
                first.setdefault(name, (step, role))
            terms.update(wanted.intersection(words))
            if role == "System":
                proposals.update(movies)
        titles = first.keys()
        for title in watched.intersection(titles):
            start = first[title][0]
            for name, (end, role) in first.items():
                if role == "System" and end >= start and name != title:
                    follows[title][name] += 1 / (0.5 + (end - start) * 0.27)
        frequency.update(titles)
        suggested.update(proposals)
        documents.update(terms)
        weight = 1 / math.sqrt(max(1, len(titles) - 1))
        for left, right in combinations(titles, 2):
            row = pairs[left]
            count = row.get(right, 0) + weight
            row[right] = pairs[right][left] = count
        for word in terms:
            if documents[word] < common:
                context[word].update(titles)
            elif documents[word] == common:
                context.pop(word, None)
    if not frequency:
        raise ValueError("No dated titles in ReDial history")
    popular = sorted(frequency, key=lambda t: (-suggested[t], t))

    order = {title: i for i, title in enumerate(popular)}
    popularity = {t: math.sqrt(v + 10) for t, v in frequency.items()}
    penalties = {t: (v + 10) ** 0.2 for t, v in frequency.items()}

    def predict(seen, terms):
        related, topical = defaultdict(float), defaultdict(float)
        seeds = sorted((title, age) for title, age in seen.items() if title in frequency)
        for title, age in seeds:
            weight = 1 / ((frequency[title] + 10) ** 0.6 * (1 + 0.75 * age))
            for movie, count in pairs[title].items():
                related[movie] += weight * count / penalties[movie]
        useful = []
        for word, age in sorted(terms.items()):
            df = documents[word]
            if 1 < df < common:
                weight = math.log(len(history) / df) ** 2 / (df + 12) ** 0.8 / (1 + 0.35 * age)
                useful.append((context[word], df, age))
                for movie, count in context[word].items():
                    topical[movie] += weight * count
        for title in seen:
            related.pop(title, None)
            topical.pop(title, None)
        associations = scaled(related)
        keywords = scaled({t: v / popularity[t] for t, v in topical.items()})
        for title, weight in keywords.items():
            associations[title] = associations.get(title, 0) + 0.5 * weight
        ranked = nsmallest(20, associations, key=lambda t: (-associations[t], order[t]))
        for movie in popular:
            if len(ranked) == 20:
                break
            if movie not in seen and movie not in ranked:
                ranked.append(movie)
        ranked[:10] = rerank(ranked[:10], seeds, useful, keywords)
        return "\n".join(f"{i}. {title}" for i, title in enumerate(ranked, 1))

    def rerank(pool, seeds, useful, keywords):
        # Compare short- and long-range title links only within the shortlist.
        features = {}
        for title in pool:
            freq = frequency[title]
            broad = recent = sequence = 0
            for seed, age in seeds:
                count = pairs[seed].get(title, 0)
                broad += count / (math.sqrt(frequency[seed] + 1) * (1 + 0.1 * age))
                recent += count * (0.3 + math.exp(-0.7 * age)) / frequency[seed] ** 0.3
                sequence += follows[seed][title] / ((frequency[seed] + 10) ** 0.6 * (1 + 0.75 * age))
            words = sum(
                math.log1p(row[title] * len(history) / ((df + 16) * (freq + 20))) ** 2 / (1 + 0.4 * age)
                for row, df, age in useful if title in row
            )
            neighbors = math.fsum(
                count * keywords[other] / math.sqrt((freq + 4) * (frequency[other] + 4))
                for other, count in pairs[title].items() if other in keywords
            )
            scale = penalties[title]
            features[title] = (
                broad / scale, recent / scale, sequence / scale, words, keywords.get(title, 0), neighbors,
            )

        weights = (1, 1, 1, 2, 0.5, 1)
        maxima = [max(column) or 1 for column in zip(*features.values())]

        def score(title):
            return sum(w * v / peak for w, v, peak in zip(weights, features[title], maxima))

        return sorted(pool, key=score, reverse=True)

    return [predict(*request) for request in requests]


if __name__ == "__main__":
    json.dump(recommend(**json.load(sys.stdin)), sys.stdout)
