use super::*;

fn measure(s: &str) -> usize {
    s.as_bytes()
        .windows(2)
        .filter(|w| b"aeiouy".contains(&w[0]) && !b"aeiouy".contains(&w[1]))
        .count()
}
fn cvc(s: &str) -> bool {
    let b = s.as_bytes();
    let n = b.len();
    n >= 3
        && !b"aeiou".contains(&b[n - 3])
        && b"aeiou".contains(&b[n - 2])
        && !b"aeiouwxy".contains(&b[n - 1])
}

fn replace(word: &mut String, rules: &[(&str, &str)], minimum: usize) {
    for &(suffix, after) in rules {
        if let Some(base) = word.strip_suffix(suffix) {
            if measure(base) >= minimum {
                word.truncate(base.len());
                word.push_str(after);
            }
            break;
        }
    }
}

// Keep these transitions aligned with src/state/stemmer.ts.
pub(super) fn stem(mut w: String) -> String {
    if w.len() <= 2 || !w.is_ascii() {
        return w;
    }
    if w.ends_with("sses") || w.ends_with("ies") {
        w.truncate(w.len() - 2);
    } else if !w.ends_with("ss") && w.ends_with('s') {
        w.pop();
    }
    let has_vowel = |s: &str| s.bytes().any(|b| b"aeiou".contains(&b));
    if let Some(base) = w.strip_suffix("eed") {
        if measure(base) > 0 {
            w.pop();
        }
    } else if let Some(base) = w
        .strip_suffix("ed")
        .or_else(|| w.strip_suffix("ing"))
        .filter(|base| has_vowel(base))
    {
        w.truncate(base.len());
        let n = w.len();
        let b = w.as_bytes();
        if w.ends_with("at") || w.ends_with("bl") || w.ends_with("iz") {
            w.push('e');
        } else if n >= 2 && b[n - 1] == b[n - 2] && !b"aeiou".contains(&b[n - 1]) {
            if !b"lsz".contains(&b[n - 1]) {
                w.pop();
            }
        } else if cvc(&w) && measure(&w) == 1 {
            w.push('e');
        }
    }
    if w.ends_with('y') && has_vowel(&w) {
        w.pop();
        w.push('i');
    }
    replace(
        &mut w,
        &[
            ("ational", "ate"),
            ("tional", "tion"),
            ("enci", "ence"),
            ("anci", "ance"),
            ("izer", "ize"),
            ("iser", "ise"),
            ("abli", "able"),
            ("alli", "al"),
            ("entli", "ent"),
            ("eli", "e"),
            ("ousli", "ous"),
            ("ization", "ize"),
            ("isation", "ise"),
            ("ation", "ate"),
            ("ator", "ate"),
            ("alism", "al"),
            ("iveness", "ive"),
            ("fulness", "ful"),
            ("ousness", "ous"),
            ("aliti", "al"),
            ("iviti", "ive"),
            ("biliti", "ble"),
        ],
        1,
    );
    replace(
        &mut w,
        &[
            ("icate", "ic"),
            ("ative", ""),
            ("alize", "al"),
            ("alise", "al"),
            ("iciti", "ic"),
            ("ical", "ic"),
            ("ful", ""),
            ("ness", ""),
        ],
        1,
    );
    for suffix in [
        "ement", "ment", "tion", "sion", "ance", "ence", "able", "ible", "ism", "ate", "iti",
        "ous", "ive", "ize", "ise", "ant", "ent", "al", "er", "ic", "ou",
    ] {
        if let Some(base) = w.strip_suffix(suffix) {
            if measure(base) > 1 {
                w.truncate(base.len());
            }
            break;
        }
    }
    if let Some(base) = w.strip_suffix('e') {
        let m = measure(base);
        if m > 1 || m == 1 && !cvc(base) {
            w.pop();
        }
    }
    if w.ends_with("ll") && measure(&w[..w.len() - 1]) > 1 {
        w.pop();
    }
    w
}

fn filename(s: &str) -> bool {
    s.rsplit_once('.').is_some_and(|(_, ext)| {
        ext.starts_with(|c: char| c.is_ascii_alphabetic())
            && ext.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
    })
}

fn words(s: &str) -> impl Iterator<Item = &str> {
    s.split(|c: char| !c.is_alphanumeric() && !"./\\_-".contains(c))
        .map(|s| s.trim_end_matches('.'))
        .flat_map(|s| {
            let path = s.contains(['/', '\\']) || filename(s);
            s.split(move |c| c == '-' && !path)
        })
        .filter(|w| w.len() >= 2 && w.contains(char::is_alphanumeric))
}

fn token(word: &str) -> String {
    if !word.contains(['/', '\\']) && !filename(word) {
        return stem(word.to_lowercase());
    }
    let path = word
        .trim_start_matches('-')
        .to_lowercase()
        .replace('\\', "/");
    if let Some(bare) = path
        .strip_prefix("./")
        .filter(|s| filename(s) || s.contains('/'))
    {
        return bare.to_owned();
    }
    path
}

pub(super) struct Query {
    terms: Vec<(String, f64)>,
    initials: [bool; 128],
    file: bool,
    pub(super) fallback: bool,
}

impl Query {
    pub(super) fn new(s: &str, literal: bool) -> Self {
        let words: Vec<_> = words(s).collect();
        let stop=" a an the of in at to from for by as and or is are am was were be been being what which who whom whose when where how why can could should would do does did have has had this that these those it its they them their we us our my me you your ";
        let mut selected: Vec<_> = words
            .iter()
            .copied()
            .filter(|word| {
                literal
                    || words.len() < 4
                    || word.bytes().all(|b| b.is_ascii_uppercase())
                    || !stop.contains(&format!(" {} ", word.to_lowercase()))
            })
            .collect();
        let long = !literal && words.len() >= 4 && !selected.is_empty();
        if selected.is_empty() {
            selected = words;
        }
        let fallback = long && selected.len() == 1;
        let mut hint = false;
        let mut filler = false;
        if long
            && selected.len() >= 3
            && s.ends_with(['?', '？'])
            && s.trim_end_matches(['?', '？'])
                .chars()
                .all(|c| c.is_alphanumeric() || c.is_whitespace() || c == ',')
        {
            let fillers=" he she him his her hers himself herself themselves theirs ours yours there here with about many much ";
            let focused: Vec<_> = selected
                .iter()
                .copied()
                .filter(|w| {
                    w.bytes().all(|b| b.is_ascii_uppercase())
                        || !fillers.contains(&format!(" {} ", w.to_lowercase()))
                })
                .collect();
            if focused.len() >= 2 {
                selected = focused;
                let lower = format!(" {} ", s.to_lowercase().trim_end_matches(['?', '？']));
                let object = [" what ", " which ", " who ", " how many ", " how much "]
                    .iter()
                    .any(|word| lower.starts_with(word));
                let flag = [
                    " set likely ",
                    " turn likely ",
                    " mark likely ",
                    " disable likely ",
                    " enable likely ",
                ]
                .iter()
                .any(|word| lower.contains(word));
                hint = selected.contains(&"likely")
                    && !lower.contains(" likely flag ")
                    && (lower.contains(" likely setting ")
                        || (lower.contains(" would ") && (object || !flag)));
                filler = hint
                    && (lower.contains(" be likely to ")
                        || lower.ends_with(" likely be ")
                        || ["i", "we", "you", "they", "he", "she", "it"]
                            .iter()
                            .any(|word| lower.contains(&format!(" would {word} likely ")))
                        || [" what ", " which ", " who "]
                            .iter()
                            .any(|word| lower.starts_with(&format!("{word}would likely "))));
            }
        }
        let mut terms = Vec::new();
        let mut seen = HashSet::new();
        for word in selected {
            if hint && word == "likely" {
                continue;
            }
            let t = token(word);
            if seen.insert(t.clone()) {
                terms.push((t, 1.));
            }
        }
        for group in schema::ALIASES.split(';') {
            if group
                .split_whitespace()
                .any(|t| terms.iter().any(|(word, w)| *w == 1. && word == t))
            {
                for t in group.split_whitespace() {
                    if seen.insert(t.to_owned()) {
                        terms.push((t.to_owned(), 0.7));
                    }
                }
            }
        }
        if hint && !filler {
            let likely = stem("likely".to_owned());
            if !seen.contains(&likely) {
                terms.push((likely, 0.));
            }
        }
        let mut initials = [false; 128];
        let mut file = false;
        for (t, _) in &terms {
            if let Some(b) = t.bytes().next().filter(u8::is_ascii) {
                initials[b as usize] = true;
            }
            file |= filename(t);
        }
        Self {
            terms,
            initials,
            file,
            fallback,
        }
    }

    pub(super) fn document(&self, item: &Value) -> Document {
        let mut doc = Document::default();
        for raw in ["summary", "content"]
            .into_iter()
            .flat_map(|k| words(text(item, k)))
        {
            doc.words += 1;
            if raw.contains('/')
                && raw
                    .split('/')
                    .all(|p| !p.is_empty() && p.chars().all(char::is_alphanumeric))
            {
                for part in raw.split('/') {
                    self.component(&mut doc, part);
                }
            }
            if raw.contains('-') {
                for part in raw
                    .split(['/', '\\', '.'])
                    .filter(|s| s.contains('-'))
                    .flat_map(|s| s.split('-'))
                {
                    self.component(&mut doc, part);
                }
            }
            let first = match raw.as_bytes()[0] {
                b'\\' => b'/',
                byte => byte.to_ascii_lowercase(),
            };
            if first.is_ascii()
                && !self.initials[first as usize]
                && first != b'.'
                && first != b'-'
                && !(self.file && raw.contains(['/', '\\']))
            {
                continue;
            }
            let word = token(raw);
            if self.terms.iter().any(|(term, _)| related(&word, term)) {
                *doc.counts.entry(word).or_default() += 1;
            }
        }
        doc
    }

    // Components can complete a prose query but never increase document length.
    fn component(&self, doc: &mut Document, part: &str) {
        if part.len() < 2 {
            return;
        }
        let key = format!("#{}", stem(part.to_lowercase()));
        if self.terms.iter().any(|(t, _)| related(&key, t)) {
            *doc.counts.entry(key).or_default() += 1;
        }
    }

    // Retain only postings that match this request. Each completion contributes
    // at most once per document, and a literal posting wins over its prefixes.
    pub(super) fn rank(&self, docs: &[Document]) -> Vec<(usize, f64)> {
        if docs.is_empty() {
            return Vec::new();
        }
        let n = docs.len() as f64;
        let avg = docs.iter().map(|d| d.words).sum::<usize>() as f64 / n;
        let mut scores = vec![None; docs.len()];
        let mut hits = Vec::new();
        for (term, weight) in &self.terms {
            let bare = self.terms.len() == 1 && self.file && !term.contains('/');
            let mut exact = Vec::new();
            let mut partial = Vec::new();
            for (i, doc) in docs.iter().enumerate() {
                if let Some(&tf) = doc.counts.get(term) {
                    exact.push((i, tf, bare));
                } else {
                    let mut tf = 0;
                    let mut literal = false;
                    for (word, &count) in &doc.counts {
                        if related(word, term) {
                            tf = tf.max(count);
                            literal |= bare && word.rsplit('/').next() == Some(term);
                        }
                    }
                    if tf > 0 {
                        partial.push((i, tf, literal));
                    }
                }
            }
            let idf = |df: usize| weight * ((n + 1.) / (df as f64 + 0.5)).ln();
            for (matches, w) in [
                (&exact, idf(exact.len())),
                (&partial, 0.5 * idf(exact.len() + partial.len())),
            ] {
                for &(i, count, literal) in matches {
                    let tf = count as f64;
                    let penalty = 1.2 * (0.25 + 0.75 * docs[i].words as f64 / avg);
                    let score = scores[i].get_or_insert_with(|| {
                        hits.push(i);
                        0.
                    });
                    *score += w * (tf * 2.2 / (tf + penalty) + if literal { 2.2 } else { 0. });
                }
            }
        }
        let mut result: Vec<_> = hits.into_iter().map(|i| (i, scores[i].unwrap())).collect();
        result.sort_by(|a, b| b.1.total_cmp(&a.1));
        result
    }
}

fn related(word: &str, term: &str) -> bool {
    let prefix = word.strip_prefix('#').unwrap_or(word);
    word == term
        || (!term.contains('/') && prefix.starts_with(term))
        || (word.strip_suffix(term).is_some_and(|p| p.ends_with('/')) && filename(term))
}

#[derive(Default)]
pub(super) struct Document {
    words: usize,
    counts: HashMap<String, usize>,
}

impl Document {
    pub(super) fn extend(&mut self, other: &Self) {
        self.words += other.words;
        for (t, n) in &other.counts {
            *self.counts.entry(t.clone()).or_default() += n;
        }
    }
}

#[test]
fn ranks_network_directories_and_bare_filenames() {
    let item = json!({"content": r"\\server\share\docs \\server\share\guide.md"});
    for query in [r"\\server\share\docs", "//server/share/docs", "guide.md"] {
        let terms = Query::new(query, false);
        assert_eq!(terms.rank(&[terms.document(&item)]).len(), 1, "{query}");
    }
}
