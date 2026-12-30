"""Offline readers for the numbered fact log and literal EventQA alternatives."""

import ast
import json
import re
import sys
import unicodedata
from collections import defaultdict


def events(question):
    prefix, marker, rest = question.partition("Below is a list of possible subsequent events:")
    previous = re.findall(r"(?m)^\d+\. (.+)$", prefix)
    items = rest.partition(" Your task")[0].strip()
    if not marker or not previous or len(items) > 65536:
        raise ValueError("Malformed event question")
    choices = ast.literal_eval(items)
    if not isinstance(choices, list) or not 2 <= len(choices) <= 32 or not all(
        isinstance(c, str) and c.strip() for c in choices
    ):
        raise ValueError("Invalid event alternatives")
    return {"previous": previous, "choices": choices}


OFFICES = {
    title.replace("-", " "): title
    for title in ("prime minister", "premier", "mayor", "governor-general", "governor",
                  "vice president", "president", "king", "monarch", "chancellor", "chief minister")
}

# Subject and object templates are part of the format of the synthetic facts.
# Store relations separately so updating a location doesn't overwrite a spouse.
RELATIONS = [
    ("chair", "The chairperson of (.+?) is (.+)",
     r"\b(?:chair(?:person|man|woman)?|president)\b"),
    ("child", "(.+?)(?:'|’)(?:s)? child is (.+)",
     r"\b(?:child(?:ren)?|daughter|son|offspring)\b"),
    ("direction", "The director of (.+?) is (.+)",
     r"\b(?:director|directed)\b"),
    ("original", "The original language of (.+?) is (.+)",
     r"\b(?:original|language|spoken)\b"),
    # Offices in the same jurisdiction can have different incumbents.
    *((role, f"The {title} of (.+?) is (.+)", rf"\b{role}\b") for role, title in OFFICES.items()),
    ("citizen", "(.+?) is a citizen of (.+)",
     r"\b(?:citizen(?:ship)?|nationality|national|passport)\b"),
    ("birth", "(.+?) was born in the city of (.+)",
     r"\b(?:birth(?:place)?|born)\b"),
    ("died", "(.+?) died in the city of (.+)",
     r"\b(?:died?|death|demise|pass(?:ed)? away|passing|deceased)\b"),
    ("spouse", "(.+?) is married to (.+)",
     r"\b(?:spouse|husband|wife|marri(?:age|ed)|marry|partner|wed)\b"),
    ("work", "(.+?) worked in the city of (.+)",
     r"\b(?:work(?:s|ed|ing)?|workplace|employment)\b"),
    ("language", "(.+?) speaks the language of (.+)",
     r"\b(?:speak(?:s|ing)?|spoke|spoken|tongue|languages?)\b"),
    ("faith", "(.+?) is affiliated with the religion of (.+)",
     r"\b(?:faith|religio(?:us|n)|denomination|belief)\b"),
    ("sport", "(.+?) is associated with the sport of (.+)",
     r"\b(?:sport(?:s|ing)?|athletic)\b"),
    ("position", "(.+?) plays the position of (.+)",
     r"\b(?:positions?|role)\b"),
    ("field", "(.+?) works in the field of (.+)",
     r"\b(?:field|profession|career|occupation|discipline|area|expertise|job)\b"),
    ("prominence", "(.+?) is famous for (.+)",
     r"\b(?:well[- ]?known|famous|notable|noted|renowned|known|notable work)\b"),
    ("company", "(.+?) is employed by (.+)",
     r"\b(?:employer|employs?|employed|work(?:s|ed)? for|employment)\b"),
    ("continent", "(.+?) is located in the continent of (.+)",
     r"\bcontinent(?:al)?\b"),
    ("origin", "(.+?) was created in the country of (.+)",
     r"\b(?:country|created in|origin(?:ate[sd]?)?|come from|birthplace)\b"),
    ("creator", "(.+?) was created by (.+)",
     r"\b(?:creat(?:or|e[ds]?|ion)|design(?:ed|er)|invent(?:or|ed)?)\b"),
    ("develop", "(.+?) was developed by (.+)",
     r"\b(?:develop(?:ed|er|ment)?|programmer)\b"),
    ("founder", "(.+?) was founded by (.+)",
     r"\b(?:founders?|founded|established?|establishment)\b"),
    ("founded", "(.+?) was founded in the (?:city|country) of (.+)",
     r"\b(?:founded|established|establishment|founding|into existence|form(?:ation|ed))\b"),
    ("perform", "(.+?) was performed by (.+)",
     r"\b(?:perform(?:er|ed|ance|s)?|sang|sing(?:s|er)?|artist|musician|recorded)\b"),
    ("written", "(.+?) was written in the language of (.+)",
     r"\b(?:language|written in)\b"),
    ("author", "The author of (.+?) is (.+)",
     r"\b(?:authors?|wrote|written|writer|penned|writ(?:e|ing)|authored)\b"),
    ("capital", "The capital of (.+?) is (.+)",
     r"\bcapital\b"),
    ("producer", "The company that produced (.+?) is (.+)",
     r"\b(?:produc(?:ed?|er|tion)|studio)\b"),
    ("coach", "The head coach of (.+?) is (.+)",
     r"\b(?:coach|coaches|coaching|coached|manager)\b"),
    ("leader", "The (?:name of the )?current head of the (.+?) government is (.+)",
     r"\b(?:head|leader|government|leads?|mayor|governor|ruler)\b"),
    ("chief", "The (?:current )?chief executive officer of (.+?) is (.+)",
     r"\b(?:ceo|chief executive officer|heads?|runs?|leads?|leader)\b"),
    ("head", "The (?:name of the )?(?:current )?head of state in (.+?) is (.+)",
     r"\b(?:head|leader|president|ruler)\b"),
    ("broadcast", "The (?:origianl|original) broadcaster of (.+?) is (.+)",
     r"\b(?:broadcast(?:er)?|channel|aired|network)\b"),
    ("official", "The official language of (.+?) is (.+)",
     r"\b(?:official|language|spoken)\b"),
    ("hq", "The headquarters of (.+?) is located in the city of (.+)",
     r"\b(?:headquarter(?:s|ed)?|head office|hqs?)\b"),
    ("educated", "The (?:univeristy|university) where (.+?) was educated is (.+)",
     r"\b(?:universit(?:y|ies)|school|college|educat(?:ed|ion|ional)|stud(?:ied|y)|attend(?:ed)?|graduate(?:d)?|alma mater|institution)\b"),
    ("music", "The type of music that (.+?) plays is (.+)",
     r"\b(?:music(?:al)?|genre|style)\b"),
    # Keep the full title for other named posts. Specific relations have priority.
    ("holder", r"The (.+?) is (.+)",
     r"\b(?:position|office|officeholder|incumbent|holder|current|serve[ds]?|serving)\b"),
]
ALIASES = {
    "died": r"pass(?:es|ed)? on|perish(?:ed)?|decease|deathplace",
    "head": r"chief of state|chief executive|leader|chief public representative|head of the state|governs?|president",
    "leader": r"municipal|govern(?:ing|ment)|leader|chief executive",
    "founder": r"founding|founded|found|create(?:d|r)?|establishing|originator",
    "founded": r"headquarters?|first established|establishment|come into being",
    "citizen": r"country|nation|origins?|belong(?:s)?|comes? from|native",
    "birth": r"came into the world|began life|hail(?:s|ed)? from",
    "prominence": r"significant|fame|work|well known|notability|renown|celebrated",
    "field": r"professional|speciali[zs](?:e|es|ation|ed)|vocation|professional role",
    "child": r"successor|offspring|descendant",
    "direction": r"managed|management|helmed|director|directing",
    "sport": r"sportsperson|speciali[zs](?:e|es|ation|ed)|plays?|athlete",
    "origin": r"origin(?:ate[sd]?|al(?:ly)?|ating)?|came from|hail(?:s|ed)?|began|gave rise|traces?|incept(?:ed|ion)|first play(?:ed)?",
    "capital": r"headquartered|seat of government|principal city|seat of power",
    "language": r"communicates?|native tongue|mother tongue|tongue",
    "company": r"works? for|company|hired|organization",
    "creator": r"made|devised|originator|designed",
    "spouse": r"significant other|wedded|husband|wife",
    "music": r"genre|musical|music style",
    "coach": r"coached|coaching|manages?",
    "producer": r"manufacturer|manufactured|manufactures?"
}


def required_text(statement):
    # Skip a regex only when the template has plain literals around two captures.
    prefix, first, rest = statement.partition("(.+?)")
    middle, second, suffix = rest.partition("(.+)")
    if first and second and not suffix and re.fullmatch(r"[a-zA-Z -]+", prefix + middle):
        return max(prefix, middle, key=len).lower()
    return ""


PATTERNS = [(key, re.compile(statement, re.I), required_text(statement)) for key, statement, _ in RELATIONS]
UNPREFIXED = [entry for entry in PATTERNS if not entry[1].pattern.startswith("The ")]
CLUES = {key: re.compile(clue, re.I) for key, _, clue in RELATIONS}
INDIRECT = {key: re.compile(r"\b(?:" + value + r")\b", re.I) for key, value in ALIASES.items()}


POSSESSIVE = re.compile(r"(?<=\w)['’]s\b")
WORDS = re.compile(r"\w+")


def normalize(text):
    folded = unicodedata.normalize("NFKC", text).casefold()
    return " ".join(WORDS.findall(POSSESSIVE.sub(" ", folded)))


def statements(chunks):
    text = " ".join(chunk.strip() for chunk in chunks)
    # A number inside a title may end with a period too. The pinned log
    # starts at zero and increases by one, including at chunk boundaries.
    start = None
    number = 0
    for marker in re.finditer(r"(?<!\S)(\d+)\.\s+", text):
        if int(marker[1]) != number:
            continue
        if start is not None:
            yield text[start:marker.start()].strip().removesuffix(".")
        start = marker.end()
        number += 1
    if start is None:
        raise ValueError("No numbered facts in history")
    yield text[start:].strip().removesuffix(".")


def fact_graph(chunks):
    graph = defaultdict(dict)
    for text in statements(chunks):
        choices = PATTERNS if text[:4].casefold() == "the " else UNPREFIXED
        # re.IGNORECASE also matches non-ASCII letters with special case mappings.
        lower = text.lower() if text.isascii() else ""
        for relation, pattern, hint in choices:
            if lower and hint not in lower:
                continue
            match = pattern.fullmatch(text)
            if match:
                graph[normalize(match[1])][relation] = match[2]
                break
    if not graph:
        raise ValueError("No supported facts")
    return graph


def entity(graph, tokens):
    hits = []
    for start in range(len(tokens)):
        key = ""
        for width, token in enumerate(tokens[start:start + 15], 1):
            key = key + " " + token if key else token
            if key in graph:
                hits.append((width, len(key), start, key))
    if not hits:
        return None, ""
    width, _, start, seed = max(hits)
    return seed, " ".join(tokens[:start] + tokens[start + width:])


# Reserve multiword relations before looking for individual clues. Otherwise
# one phrase, such as "head coach", can supply two unrelated graph edges.
PHRASES = re.compile(
    r"\b(?:"
    r"(?P<died>breathe[sd]? (?:(?:his|her|their) )?last|last breath)|"
    r"(?P<coach>head coach)|(?P<chief>chief executive officer)|"
    r"(?P<leader>(?:head|leader) of (?:the )?government|government leader)|"
    r"(?P<head>head of (?:the )?state)|"
    r"(?P<official>official languages?|languages? (?:do|does|did|is|are|of|in) (?:the )?"
    r"official (?:government )?(?:documents?|records?|communications?))|"
    rf"(?P<office>{'|'.join(sorted(OFFICES, key=len, reverse=True))})|"
    r"(?P<original>original languages?)|"
    r"(?P<capital>(?:seat|center|centre) of (?:the )?government|capital city)|"
    r"(?P<citizen>country of citizenship)|(?P<origin>country of origin)|"
    r"(?P<field>(?:kind|type|field|line) of work)|(?P<work>place of work)"
    r")\b"
)


def location_clause(text, prefix_end):
    parts = re.split(r"\b(?:before|after|since|until|while|prior to|if)\b", text, maxsplit=1)
    if len(parts) == 1:
        return text
    main, qualifier = parts
    if CLUES["birth"].search(main) or CLUES["died"].search(main):
        return main
    if not (CLUES["work"].search(main) or re.search(r"\b(?:employed|job|occupation)\b", main)):
        return text
    # In "was the firm ... before retiring founded?", only "founded" belongs
    # to the outer question. A clause like "before the firm was founded" ends there.
    if text.startswith((" was ", " is "), prefix_end):
        predicate = re.search(r"\b(?:founded|established|formed|headquartered)(?: in)?$", qualifier)
        if predicate and not re.search(r"\b(?:was|is|be|being|been)\s+$", qualifier[:predicate.start()]):
            return main + predicate[0]
    return main


def relation_phrases(text):
    phrases = defaultdict(list)

    def reserve(match):
        key = match[0] if match.lastgroup == "office" else match.lastgroup
        phrases[key].append(match.start())
        return " " * len(match[0])

    location = re.match(r"(?:in )?(?:which|what) (?:city|town|location)\b", text)
    if location:
        text = location_clause(text, location.end())
        # Keep the underlying clue available for paths through the profession or employer.
        for clue in re.finditer(r"\b(?:occupation|job|employment|employed(?! by\b))\b", text):
            phrases["work"].append(clue.start())
    return PHRASES.sub(reserve, text), phrases


def clues(text, relation, used, phrases):
    positions = [p for p in phrases.get(relation, ()) if p not in used]
    if positions:
        return positions, 3
    if relation == "leader" and re.search("head (?:of (?:the )?state|coach)", text):
        return [], 0
    if relation == "head" and "government" in text:
        return [], 0
    for source, weight in [(CLUES, 2), (INDIRECT, 1)]:
        if relation not in source:
            continue
        offsets = [m.start() for m in source[relation].finditer(text) if m.start() not in used]
        if offsets:
            return offsets, weight
    return [], 0


def fact_answer(graph, question):
    seed, text = entity(graph, normalize(question).split())
    if seed is None:
        return "Unknown"
    text, phrases = relation_phrases(text)
    # Nested questions usually state the last hop first. Traverse outwards
    # from the named entity, spending each matching phrase at most once.
    # An unnamed edge must not stand in for a different, explicitly requested office.
    named_office = not OFFICES.keys().isdisjoint(phrases)
    best, answer = float("-inf"), "Unknown"
    stack = [(seed, 0, len(text) + 1, set(), {seed})]
    while stack:
        node, score, previous, used, visited = stack.pop()
        edges = graph.get(node, {})
        for relation, value in edges.items():
            target = normalize(value)
            if target in visited:
                continue
            offsets, weight = clues(text, relation, used, phrases)
            if not offsets:
                if named_office or (used and len(edges) > 3):
                    continue
                offsets, weight = [previous - 0.5], -1 if len(edges) == 1 else -1.5
            for position in offsets:
                if position > previous and weight <= 1:
                    continue
                delta = weight + (0.25 if position < previous else -0.75)
                total = score + delta - 0.1 * len(used)
                if total > best:
                    best, answer = total, value
                if len(visited) < 4 and (total > 0 or not used):
                    stack.append((target, total, position, used | {position}, visited | {target}))
    return answer


if __name__ == "__main__":
    request = json.load(sys.stdin)
    if request["task"] == "facts":
        history = fact_graph(request["chunks"])
        result = [fact_answer(history, q) for q in request["questions"]]
    elif request["task"] == "events":
        result = [events(q) for q in request["questions"]]
    else:
        raise ValueError("Unsupported local task")
    json.dump(result, sys.stdout)
