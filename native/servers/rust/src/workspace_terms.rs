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

pub(super) fn words(s: &str) -> impl Iterator<Item = &str> {
    s.split(|c: char| !c.is_alphanumeric() && c != '_')
        .filter(|s| s.len() >= 2)
}
fn tokens(s: &str) -> impl Iterator<Item = String> + '_ {
    words(s).map(|w| stem(w.to_lowercase()))
}

pub(super) fn query(s: &str) -> HashMap<String, f64> {
    let words = words(s).collect::<Vec<_>>();
    let stop=" a an the of in at to from for by as and or is are am was were be been being what which who whom whose when where how why can could should would do does did have has had this that these those it its they them their we us our my me you your ";
    let mut terms = HashMap::new();
    for word in &words {
        let lower = word.to_lowercase();
        if words.len() >= 4
            && !word.bytes().all(|b| b.is_ascii_uppercase())
            && stop.contains(&format!(" {lower} "))
        {
            continue;
        }
        terms.insert(stem(lower), 1.);
    }
    if terms.is_empty() {
        terms.extend(tokens(s).map(|w| (w, 1.)))
    }
    for group in schema::ALIASES.split(';') {
        if group.split_whitespace().any(|t| terms.get(t) == Some(&1.)) {
            for t in group.split_whitespace() {
                terms.entry(t.to_owned()).or_insert(0.7);
            }
        }
    }
    terms
}
