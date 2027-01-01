use super::*;

#[path = "workspace_links.rs"]
mod links;
#[path = "workspace_terms.rs"]
mod terms;

#[derive(Default, Clone)]
struct Passage {
    eligible: bool,
    neighbors: [Option<usize>; 2],
    score: f64,
    via: Option<(usize, &'static str)>,
    similarity: Option<f64>,
}

fn sort(hits: &mut [usize], passages: &[Passage]) {
    hits.sort_by(|&a, &b| passages[b].score.total_cmp(&passages[a].score));
}

fn expand(items: &[Value], passages: &mut [Passage], direct: &[usize], query: &str) {
    let seeds: Vec<_> = direct
        .iter()
        .take(5)
        .map(|&i| (i, passages[i].score))
        .collect();
    for (rank, (i, score)) in seeds.into_iter().enumerate() {
        let weight = score / (1. + rank as f64 * 0.15);
        let promote = |hit: &mut Passage, value, relation| {
            if hit.eligible && hit.score < value {
                hit.score = value;
                hit.via = Some((i, relation));
            }
        };
        for j in passages[i].neighbors.into_iter().flatten() {
            promote(&mut passages[j], weight * 0.57, "neighbor");
        }
        if rank >= 2 {
            continue;
        }
        let names = links::references(text(&items[i], "content"), query);
        if names.is_empty() {
            continue;
        }
        let mut links: Vec<_> = items
            .iter()
            .enumerate()
            .filter(|(j, _)| *j != i && passages[*j].eligible)
            .filter_map(|(j, p)| {
                let n = links::shared(text(p, "content"), &names);
                (n > 0).then_some((j, n))
            })
            .collect();
        links.sort_by_key(|&(_, n)| std::cmp::Reverse(n));
        for (k, &(j, n)) in links.iter().take(6).enumerate() {
            promote(
                &mut passages[j],
                weight * 0.7 * n as f64 / links[0].1 as f64 / (1. + k as f64 * 0.3),
                "reference",
            );
        }
    }
}

fn distinct(order: &mut Vec<usize>, items: &[Value]) {
    let mut seen = HashSet::new();
    order.retain(|&i| seen.insert(key(&items[i])));
}

#[derive(Default)]
struct Session<'a> {
    words: usize,
    counts: std::collections::BTreeMap<&'a str, usize>,
}

fn group(
    hits: &mut Vec<usize>,
    items: &[Value],
    passages: &mut [Passage],
    totals: &HashMap<(&str, &str), Session<'_>>,
    terms: &HashMap<String, f64>,
) {
    distinct(hits, items);
    if hits.len() < 2 {
        return;
    }
    // Only retain term frequencies for query words, using the already
    // filtered passages to compute the whole-conversation BM25 score.
    let n = totals.len() as f64;
    let mut df = HashMap::new();
    let mut length = 0;
    for session in totals.values() {
        length += session.words;
        for &term in session.counts.keys() {
            *df.entry(term).or_insert(0) += 1;
        }
    }
    let avg = length as f64 / n;
    let mut sessions = Vec::new();
    for &i in hits.iter() {
        let session = &totals[&key(&items[i])];
        if session.counts.is_empty() {
            continue;
        }
        let penalty = 1.2 * (0.25 + 0.75 * session.words as f64 / avg);
        let score = session
            .counts
            .iter()
            .map(|(&term, &count)| {
                let idf = ((n + 1.) / (df[term] as f64 + 0.5)).ln();
                terms[term] * idf * 2.2 * count as f64 / (count as f64 + penalty)
            })
            .sum::<f64>();
        sessions.push((i, score));
    }
    sessions.sort_by(|a, b| b.1.total_cmp(&a.1));
    for (rank, &i) in hits.iter().enumerate() {
        passages[i].score = 1. / (61. + rank as f64);
    }
    for (rank, (i, _)) in sessions.into_iter().enumerate() {
        passages[i].score += 1. / (61. + rank as f64);
    }
    sort(hits, passages);
}

async fn embed(
    c: &IIIClient,
    texts: &[&str],
    deadline: tokio::time::Instant,
) -> Option<(String, Vec<Vec<f32>>)> {
    let mut request = TriggerRequest::new("workspace::embed", json!({"texts":texts}));
    let ms = deadline
        .saturating_duration_since(tokio::time::Instant::now())
        .as_millis();
    if ms == 0 {
        return None;
    }
    request.timeout_ms = Some(ms as _);
    let reply = tokio::time::timeout_at(deadline, c.trigger(request))
        .await
        .ok()?
        .ok()?;
    let model = reply["model"].as_str()?;
    let rows = reply["vectors"].as_array()?;
    if model.is_empty() || model.encode_utf16().count() > 128 || rows.len() != texts.len() {
        return None;
    }
    let mut result = Vec::with_capacity(rows.len());
    for row in rows {
        let values = row.as_array()?;
        if values.is_empty() || values.len() > 4096 {
            return None;
        }
        let mut norm = 0f64;
        for v in values {
            norm = norm.hypot(v.as_f64()?);
        }
        if norm == 0. || !norm.is_finite() {
            return None;
        }
        let mut unit = Vec::with_capacity(values.len());
        for v in values {
            unit.push((v.as_f64()? / norm) as f32);
        }
        result.push(unit);
    }
    Some((model.to_owned(), result))
}

async fn hybrid(
    c: &IIIClient,
    items: &[Value],
    passages: &mut [Passage],
    lexical: &[usize],
    query: &str,
    expand: bool,
) -> Option<Vec<usize>> {
    let mut pool = Vec::new();
    let mut units = 0;
    for (i, p) in passages.iter().enumerate() {
        if !p.eligible {
            continue;
        }
        units += number(&items[i], "end") - number(&items[i], "start");
        if pool.len() == 1024 || units > 128 * 1024 {
            pool = lexical.to_vec();
            break;
        }
        pool.push(i);
    }
    if pool.is_empty() {
        return Some(pool);
    }
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(20);
    let (model, question) =
        embed(c, &[crate::recall::prefix(query, 4096, false)], deadline).await?;
    let q = &question[0];
    for &i in &pool {
        passages[i].score = 0.;
        if passages[i].via.is_some() && !lexical.contains(&i) {
            passages[i].via = None;
        }
    }
    for (rank, &i) in lexical.iter().enumerate() {
        passages[i].score = 0.15 / (1. + rank as f64 / 8.);
    }
    for batch in pool.chunks(32) {
        let inputs: Vec<_> = batch.iter().map(|&i| text(&items[i], "content")).collect();
        let (worker, rows) = embed(c, &inputs, deadline).await?;
        if worker != model {
            return None;
        }
        for (&i, row) in batch.iter().zip(rows) {
            if row.len() != q.len() {
                return None;
            }
            let similarity: f64 = row.iter().zip(q).map(|(&a, &b)| a as f64 * b as f64).sum();
            passages[i].similarity = Some(similarity);
            passages[i].score += similarity;
        }
    }
    if expand && pool.len() > 2 {
        let n = pool.len() as f64;
        let mean = pool.iter().map(|&i| passages[i].score).sum::<f64>() / n;
        let threshold = mean
            + (pool
                .iter()
                .map(|&i| (passages[i].score - mean).powi(2))
                .sum::<f64>()
                / n)
                .sqrt();
        // Freeze support scores to prevent it passing through several turns.
        let scores: Vec<_> = passages.iter().map(|p| p.score).collect();
        for &i in &pool {
            let mut best = threshold;
            for j in passages[i].neighbors.into_iter().flatten() {
                if passages[j].similarity.is_some() && items[i]["role"] != items[j]["role"] {
                    best = best.max(scores[j]);
                }
            }
            passages[i].score += (best - threshold) * 0.35;
        }
    }
    sort(&mut pool, passages);
    Some(pool)
}

pub(super) async fn run(
    c: &IIIClient,
    rows: &[Value],
    mut items: Vec<Value>,
    args: &Value,
) -> Result<Value> {
    let from = args["from"].as_i64();
    let until = args["until"].as_i64();
    if matches!((from,until),(Some(a),Some(b)) if a>=b) {
        return Err(invalid());
    }
    let vector = args["ranking"] == "hybrid";
    let grouped = args["groupBy"] == "session";
    let expand_links = args["expand"] != false;
    let limit = args["limit"].as_u64().unwrap_or(10) as usize;
    let query = text(args, "query");
    let safe = vector.then(|| redact(query));
    let query = safe.as_deref().unwrap_or(query);
    let terms = terms::query(query);
    // Suffix removal preserves the initial. Avoid allocating for unrelated words.
    let mut initials = [false; 128];
    for term in terms.keys() {
        if let Some(&first) = term.as_bytes().first().filter(|c| c.is_ascii()) {
            initials[first as usize] = true;
        }
    }
    let mut passages = vec![Passage::default(); items.len()];
    let mut last = HashMap::new();
    let mut totals = HashMap::new();
    let mut hits = Vec::new();
    for (i, item) in items.iter().enumerate() {
        // Mark adjacency before filtering. A hidden turn is never a bridge.
        if let Some(j) = last.insert(key(item), i) {
            passages[j].neighbors[1] = Some(i);
            passages[i].neighbors[0] = Some(j);
        }
        if args.get("session").is_some_and(|s| s != &item["session"])
            || args["exclude"]
                .as_array()
                .is_some_and(|a| a.contains(&item["id"]))
        {
            continue;
        }
        if from.is_some() || until.is_some() {
            let Ok(ts) = DateTime::parse_from_rfc3339(text(item, "date")) else {
                continue;
            };
            if ts.timestamp_millis() < from.unwrap_or(i64::MIN)
                || ts.timestamp_millis() >= until.unwrap_or(i64::MAX)
            {
                continue;
            }
        }
        let mut session = grouped.then(|| totals.entry(key(item)).or_insert_with(Session::default));
        let mut score = 0.;
        for word in ["content", "summary"]
            .iter()
            .flat_map(|k| terms::words(text(item, k)))
        {
            if let Some(doc) = &mut session {
                doc.words += 1;
            }
            let first = word.as_bytes()[0].to_ascii_lowercase();
            if first.is_ascii() && !initials[first as usize] {
                continue;
            }
            if let Some((term, weight)) = terms.get_key_value(&terms::stem(word.to_lowercase())) {
                if let Some(doc) = &mut session {
                    *doc.counts.entry(term).or_default() += 1;
                }
                score += weight;
            }
        }
        passages[i].eligible = true;
        passages[i].score = score;
        if score > 0. {
            hits.push(i)
        }
    }
    let count = last.len();
    sort(&mut hits, &passages);
    if !grouped {
        let max = if vector { 200 } else { 20.max(limit * 2) };
        for i in hits.drain(max.min(hits.len())..) {
            passages[i].score = 0.;
        }
    }
    if expand_links && !hits.is_empty() {
        expand(&items, &mut passages, &hits, query);
        hits.extend(
            (0..items.len())
                .filter(|&i| passages[i].via.is_some() && !hits.contains(&i))
                .collect::<Vec<_>>(),
        );
        if from.is_none()
            && until.is_none()
            && args["exclude"].as_array().is_none_or(Vec::is_empty)
            && query.trim_end().ends_with(['?', '？'])
        {
            let names = query
                .split(|c: char| !c.is_alphanumeric())
                .map(str::to_lowercase)
                .collect();
            links::dialogue(rows, &names, &items, &hits, &mut passages);
        }
        sort(&mut hits, &passages);
    }
    if grouped {
        group(&mut hits, &items, &mut passages, &totals, &terms);
    }
    if vector {
        hits.truncate(100);
        hits = hybrid(c, &items, &mut passages, &hits, query, expand_links)
            .await
            .ok_or_else(|| err(503, "Workspace embedding worker unavailable"))?;
        if grouped {
            distinct(&mut hits, &items)
        }
    }
    hits.truncate(limit);
    for &i in &hits {
        let p = &passages[i];
        items[i]["score"] = json!(p.score);
        if let Some(similarity) = p.similarity {
            items[i]["similarity"] = json!(similarity)
        }
        if let Some((via, relation)) = p.via {
            items[i]["relation"] = json!(relation);
            items[i]["via"] = items[via]["id"].clone();
        }
    }
    let results: Vec<_> = hits.into_iter().map(|i| items[i].take()).collect();
    Ok(response(
        200,
        json!({"indexedSessions":count,"results":results}),
    ))
}
