use super::*;

const OPENERS:&str=" and but for from how that the then this these those there use what when where which who why she her hers herself him his himself itself our ours ourselves they their theirs them themselves you your yours yourself yourselves are was were can could did does had has have may might must shall should will would ";

#[derive(PartialEq, Eq, PartialOrd, Ord, Clone, Copy)]
enum Context {
    Plain,
    Possible,
    Subject,
    Quoted,
    Identifier,
}

pub(super) struct Reference<'a> {
    context: Context,
    quoted: HashSet<&'a str>,
}

fn words(s: &str) -> impl Iterator<Item = (usize, &str)> {
    s.split(|c: char| !c.is_alphanumeric() && c != '_' && c != '-')
        .filter(|w| !w.is_empty())
        .map(|w| (w.as_ptr() as usize - s.as_ptr() as usize, w))
}

fn context(s: &str, at: usize, word: &str, opener: bool) -> Context {
    use Context::*;
    let before = &s[..at];
    let after = &s[at + word.len()..];
    if word.chars().any(|c| c.is_numeric() || c == '_' || c == '-')
        || word.chars().skip(1).any(char::is_uppercase)
    {
        return Identifier;
    }
    if before.ends_with('`') && after.starts_with('`') {
        return Quoted;
    }
    if opener {
        return Plain;
    }
    let prev = before
        .trim_end_matches(|c: char| c.is_whitespace() && c != '\n' || "\"'`([{>*-".contains(c));
    if !prev.is_empty() && !prev.ends_with(['.', '!', '?', '\n']) {
        return if word.chars().any(char::is_uppercase) {
            Identifier
        } else {
            Plain
        };
    }
    if after.starts_with("'s") || after.starts_with("’s") {
        return Subject;
    }
    if !after.starts_with(char::is_whitespace) {
        return Plain;
    }
    let mut tail = after.split_whitespace();
    let verb = tail
        .next()
        .unwrap_or("")
        .trim_end_matches(|c: char| !c.is_alphabetic());
    if verb == "can" {
        let noun = tail.next().unwrap_or("");
        if noun.ends_with('s')
            && !noun.ends_with("ss")
            && !noun.ends_with("us")
            && matches!(
                tail.next(),
                Some("for" | "from" | "with" | "in" | "on" | "at" | "of" | "to")
            )
        {
            return Possible;
        }
    }
    if matches!(
        verb,
        "is" | "are"
            | "was"
            | "were"
            | "has"
            | "have"
            | "had"
            | "do"
            | "does"
            | "did"
            | "will"
            | "would"
            | "can"
            | "could"
            | "may"
            | "might"
            | "must"
            | "shall"
            | "should"
            | "went"
    ) {
        return Subject;
    }
    if verb.len() >= 3 && (verb.ends_with('s') || verb.ends_with("ed")) {
        Possible
    } else {
        Plain
    }
}

pub(super) fn references<'a>(s: &'a str, query: &str) -> (HashMap<String, Reference<'a>>, String) {
    use Context::*;
    let known: HashSet<_> = words(query).map(|(_, w)| w.to_lowercase()).collect();
    let mut names = HashMap::new();
    let mut labels = Vec::new();
    for (at, word) in words(s) {
        if word.chars().count() < 3 || s[at + word.len()..].starts_with(':') {
            continue;
        }
        let key = word.to_lowercase();
        if known.contains(&key) || (names.len() == 6 && !names.contains_key(&key)) {
            continue;
        }
        let opener = OPENERS.contains(&format!(" {key} "));
        let kind = context(s, at, word, opener);
        if kind < Quoted && (opener || !word.chars().any(char::is_uppercase)) {
            continue;
        }
        let seed = names.entry(key).or_insert_with(|| {
            labels.push(word);
            Reference {
                context: kind,
                quoted: HashSet::new(),
            }
        });
        seed.context = seed.context.max(kind);
        if kind == Quoted {
            seed.quoted.insert(word);
        }
    }
    (names, labels.join(" "))
}

pub(super) fn shared(s: &str, names: &HashMap<String, Reference<'_>>) -> bool {
    use Context::*;
    words(s).any(|(at, word)| {
        let key = word.to_lowercase();
        let Some(seed) = names.get(&key) else {
            return false;
        };
        let opener = OPENERS.contains(&format!(" {key} "));
        if seed.context == Identifier && !opener {
            return true;
        }
        let kind = context(s, at, word, opener);
        kind >= Quoted
            || matches!(kind, Possible | Subject) && matches!(seed.context, Possible | Subject)
            || kind == Subject && seed.quoted.contains(word) && word.chars().any(char::is_uppercase)
    })
}

fn named_role<'a>(messages: &'a [Value], query: &HashSet<String>) -> Option<&'a str> {
    if messages.len() < 4 {
        return None;
    }
    let mut speakers = HashMap::new();
    for msg in messages {
        let role = text(msg, "role");
        if !matches!(role, "user" | "assistant") {
            return None;
        }
        let (name, rest) = text(msg, "content").split_once(':')?;
        let len = name.chars().count();
        if !(2..=40).contains(&len)
            || !name.chars().next()?.is_uppercase()
            || !name.chars().skip(1).all(char::is_lowercase)
            || !rest.starts_with([' ', '\t'])
            || rest.trim_start().is_empty()
            || rest.trim_start().starts_with('>')
        {
            return None;
        }
        let name = name.to_lowercase();
        if matches!(name.as_str(), "from" | "to" | "subject" | "date" | "sent") {
            return None;
        }
        let entry = speakers.entry(role).or_insert((name.clone(), 0));
        if name != entry.0 {
            return None;
        }
        entry.1 += 1;
    }
    let mut named = None;
    if speakers.len() != 2 {
        return None;
    }
    for (role, (name, n)) in speakers {
        if n < 2 {
            return None;
        }
        if query.contains(&name) && named.replace(role).is_some() {
            return None;
        }
    }
    named
}

pub(super) fn dialogue(
    rows: &[Value],
    terms: &HashSet<String>,
    items: &[Value],
    hits: &[usize],
    passages: &mut [Passage],
) {
    let names: HashMap<_, _> = rows
        .iter()
        .filter_map(|row| {
            Some((
                text(row, "id"),
                named_role(row["messages"].as_array()?, terms)?,
            ))
        })
        .collect();
    if names.is_empty() {
        return;
    }
    for &i in hits {
        let p = &items[i];
        let Some(role) = names.get(text(p, "sourceId")) else {
            continue;
        };
        let content = text(p, "content");
        if number(p, "start") != 0 || content.contains(['\r', '\n']) {
            continue;
        }
        if *role == text(p, "role") {
            let first = content
                .split(|c: char| !c.is_alphanumeric())
                .any(|w| matches!(w.to_lowercase().as_str(), "i" | "we" | "my" | "me" | "our"));
            passages[i].score *= if first { 2. } else { 1.5 };
        }
        if content.trim_end().ends_with(['?', '？']) {
            passages[i].score *= 0.8;
        }
    }
}
