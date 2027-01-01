use super::*;

fn passages(rows: &[Value], reverse: &HashMap<String, String>) -> Vec<Value> {
    let mut out = Vec::new();
    for row in rows {
        let id = text(row, "id");
        if reverse.contains_key(id) {
            continue;
        }
        let Some(messages) = row["messages"].as_array() else {
            continue;
        };
        for (i, msg) in messages.iter().enumerate() {
            let mut rest = text(msg, "content");
            let mut start = 0;
            while !rest.is_empty() {
                let n = rest
                    .char_indices()
                    .scan(0, |count, (i, c)| {
                        *count += c.len_utf16();
                        Some((*count, i))
                    })
                    .find(|(n, _)| *n > 900)
                    .map_or(rest.len(), |(_, i)| i);
                let piece = &rest[..n];
                let end = start + piece.encode_utf16().count();
                let mut p = json!({"id":format!("{id}.{i}.{start}"),"sourceId":id,"session":row["session"],"author":row["author"],"role":msg["role"],"message":i,"start":start,"end":end,"content":piece});
                if let Some(ts) = msg["timestamp"]
                    .as_i64()
                    .and_then(DateTime::from_timestamp_millis)
                {
                    p["date"] = json!(crate::records::iso(ts));
                }
                if i == 0 && start == 0 && row.get("summary").is_some() {
                    p["summary"] = row["summary"].clone();
                }
                out.push(p);
                rest = &rest[n..];
                start = end;
            }
        }
    }
    out
}
fn key(p: &Value) -> (&str, &str) {
    (text(p, "author"), text(p, "session"))
}
fn search(items: Vec<Value>, args: &Value) -> Result<Value> {
    let from = args["from"].as_i64();
    let until = args["until"].as_i64();
    if matches!((from,until),(Some(a),Some(b)) if a>=b) {
        return Err(invalid());
    }
    if args["ranking"] == "hybrid" {
        return Err(err(503, "Workspace embedding worker unavailable"));
    }
    let count = items.iter().map(key).collect::<HashSet<_>>().len();
    let terms: HashSet<String> = text(args, "query")
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .map(str::to_lowercase)
        .collect();
    let mut hits = Vec::new();
    for mut item in items {
        if args.get("session").is_some_and(|s| s != &item["session"])
            || args["exclude"]
                .as_array()
                .is_some_and(|a| a.contains(&item["id"]))
        {
            continue;
        }
        if from.is_some() || until.is_some() {
            let Ok(ts) = DateTime::parse_from_rfc3339(text(&item, "date")) else {
                continue;
            };
            if ts.timestamp_millis() < from.unwrap_or(i64::MIN)
                || ts.timestamp_millis() >= until.unwrap_or(i64::MAX)
            {
                continue;
            }
        }
        let score = ["content", "summary"]
            .iter()
            .flat_map(|k| text(&item, k).split(|c: char| !c.is_alphanumeric()))
            .filter(|w| terms.contains(&w.to_lowercase()))
            .count();
        if score > 0 {
            item["score"] = json!(score);
            hits.push(item);
        }
    }
    hits.sort_unstable_by(|a, b| {
        number(b, "score")
            .cmp(&number(a, "score"))
            .then(text(a, "id").cmp(text(b, "id")))
    });
    if args["groupBy"] == "session" {
        let mut seen = HashSet::new();
        hits.retain(|v| seen.insert((text(v, "author").to_owned(), text(v, "session").to_owned())));
    }
    hits.truncate(args["limit"].as_u64().unwrap_or(10) as usize);
    Ok(response(
        200,
        json!({"indexedSessions":count,"results":hits}),
    ))
}
fn signature(
    messages: &Value,
    session: &str,
    summary: Option<&str>,
    supersedes: &Value,
    node: bool,
) -> Result<String> {
    let mut canonical = Vec::new();
    for m in messages.as_array().ok_or_else(invalid)? {
        // Zod emits role, content and (when present) timestamp in this order.
        canonical.push(if node {
            let time = m
                .get("timestamp")
                .map_or(String::new(), |ts| format!(r#","timestamp":{ts}"#));
            format!(
                r#"{{"role":{},"content":{}{time}}}"#,
                m["role"], m["content"]
            )
        } else {
            json!([m["role"], m["content"], m["timestamp"]]).to_string()
        });
    }
    let suffix = if node && summary.is_none() && supersedes.is_null() {
        String::new()
    } else {
        format!(",{},{}", json!(summary), supersedes)
    };
    Ok(hash(&format!(
        "[{},[{}]{}]",
        json!(session),
        canonical.join(","),
        suffix
    )))
}
async fn save(c: &IIIClient, scope: &str, actor: &str, args: &Value) -> Result<Value> {
    let id = if let Some(event) = args["eventId"].as_str() {
        format!("evt_{}", event_hash(scope, actor, event))
    } else {
        crate::records::id("note")
    };
    let mut messages = args["messages"].clone();
    let node = NODE_KEYS.get() == Some(&true);
    for m in messages.as_array_mut().ok_or_else(invalid)? {
        for k in ["role", "content"] {
            m[k] = json!(redact(text(m, k)));
        }
        if m["timestamp"]
            .as_i64()
            .is_some_and(|v| v.unsigned_abs() > 9_223_372_036_854)
        {
            return Err(invalid());
        }
    }
    let original = args["session"].as_str().unwrap_or(&id);
    let session = redact(original);
    let summary = args["summary"].as_str().map(redact);
    let fingerprint = signature(
        &messages,
        &session,
        summary.as_deref(),
        &args["supersedes"],
        node,
    )?;
    if args.get("eventId").is_some() {
        let prior = get(c, scope, &id).await?;
        if prior.get("forgottenAt").is_some() {
            return Err(err(410, "Record forgotten"));
        }
        if !prior.is_null() {
            // Node may have preserved benign text that native redaction masks.
            // Compare its exact signature on retry without writing the raw input.
            if prior["fingerprint"] != fingerprint
                && (!node
                    || prior["fingerprint"]
                        != signature(
                            &args["messages"],
                            original,
                            args["summary"].as_str(),
                            &args["supersedes"],
                            true,
                        )?)
            {
                return Err(err(409, "Event conflicts with an earlier write"));
            }
            return Ok(response(200, json!({"id":id,"replay":true})));
        }
    }
    let mut row = json!({"id":id,"author":actor,"session":session,"fingerprint":fingerprint,"messages":messages,"createdAt":crate::records::iso(Utc::now())});
    if let Some(s) = summary {
        row["summary"] = json!(s);
    }
    if let Some(target) = args["supersedes"].as_str() {
        let prior = get(c, scope, target).await?;
        if prior.is_null() || prior.get("forgottenAt").is_some() {
            return Err(err(404, "Record not found"));
        }
        if rows(c, scope)
            .await?
            .iter()
            .any(|r| r["supersedes"] == target)
        {
            return Err(err(409, "Record already superseded"));
        }
        row["supersedes"] = json!(target);
    }
    put(c, scope, actor, "save", row).await?;
    Ok(response(201, json!({"id":id,"replay":false})))
}
pub(super) async fn run(
    c: &IIIClient,
    scope: &str,
    actor: &str,
    op: &str,
    args: &Value,
) -> Result<Value> {
    if op == "save" {
        return save(c, scope, actor, args).await;
    }
    let id = text(args, "id");
    let missing = || err(404, "Record not found");
    if op == "forget" {
        let old = get(c, scope, id).await?;
        if old.is_null() || old.get("forgottenAt").is_some() {
            return Err(missing());
        }
        let mut tombstone = json!({"id":id,"forgottenAt":crate::records::iso(Utc::now())});
        if let Some(s) = old.get("supersedes") {
            tombstone["supersedes"] = s.clone();
        }
        put(c, scope, actor, op, tombstone).await?;
        return Ok(response(200, json!({"id":id})));
    }
    let mut rows = rows(c, scope).await?;
    let mut reverse = HashMap::new();
    for row in &rows {
        if let Some(old) = row["supersedes"].as_str() {
            reverse.insert(old.to_owned(), text(row, "id").to_owned());
        }
    }
    rows.retain(|r| r.get("forgottenAt").is_none());
    rows.sort_unstable_by(|a, b| {
        (text(a, "createdAt"), text(a, "id")).cmp(&(text(b, "createdAt"), text(b, "id")))
    });
    if op == "export" {
        for r in &mut rows {
            if let Some(id) = reverse.get(text(r, "id")) {
                r["supersededBy"] = json!(id);
            }
        }
        audit(c, actor, op, "", rows.len()).await?;
        return Ok(response(200, json!({"records":rows})));
    }
    if op == "search" {
        return search(passages(&rows, &reverse), args);
    }
    let row = rows.iter().find(|r| r["id"] == id).ok_or_else(missing)?;
    if let Some(w) = args.get("window") {
        if reverse.contains_key(id) {
            return Err(err(409, "Record superseded"));
        }
        let anchor = format!("{id}.{}.{}", number(w, "message"), number(w, "start"));
        let mut items = passages(&rows, &reverse);
        items.retain(|r| key(r) == key(row));
        let at = items
            .iter()
            .position(|r| r["id"] == anchor)
            .ok_or_else(|| err(404, "Passage not found"))?;
        let start = at.saturating_sub(w["before"].as_u64().unwrap_or(2) as usize);
        let end = at + 1 + w["after"].as_u64().unwrap_or(2) as usize;
        return Ok(response(
            200,
            json!({"window":{"anchor":anchor,"hasBefore":start>0,"hasAfter":end<items.len(),"passages":items[start..end.min(items.len())]}}),
        ));
    }
    let mut value = json!({"record":row});
    if let Some(id) = reverse.get(id) {
        value["supersededBy"] = json!(id);
    }
    Ok(response(200, value))
}
