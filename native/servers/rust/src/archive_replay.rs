use super::*;
use crate::sessions::time_key;
use std::env;

const TOO_LARGE: &str = "this session is too large to replay in one response";
const INVALID: &str = "invalid or unsupported replay transcript";

fn field<'a>(row: &'a Value, key: &str) -> &'a str {
    row[key].as_str().unwrap_or_default()
}

fn event(row: &Value, offset: i64) -> Value {
    let id = field(row, "id");
    let title = nonempty(row, "title").unwrap_or("tool");
    let body = field(row, "narrative");
    let duration = (body.encode_utf16().count() * 25).clamp(300, 20000);
    let mut item = json!({"id":id,"ts":row["timestamp"],"sessionId":row["sessionId"],"offsetMs":offset,"durationMs":duration});
    if row["type"] == "conversation" {
        let response = title == "Assistant response"
            || (id.starts_with("obs_replay_") && id.ends_with("_response"));
        item["kind"] = json!(if response { "response" } else { "prompt" });
        let default = if response {
            "Assistant response"
        } else {
            "User prompt"
        };
        let text = if body.is_empty() { default } else { body };
        let label = if text.encode_utf16().count() > 80 {
            let mut used = 0;
            let mut label = text
                .chars()
                .take_while(|ch| {
                    used += ch.len_utf16();
                    used <= 79
                })
                .collect::<String>();
            label.push('…');
            label
        } else {
            text.to_owned()
        };
        item["label"] = json!(label);
        if !body.is_empty() {
            item["body"] = json!(body);
        }
    } else {
        let suffix = if row["type"] == "error" {
            "error"
        } else if id.starts_with("obs_replay_") && id.ends_with("_call") {
            "call"
        } else {
            "result"
        };
        item["kind"] = json!(format!("tool_{suffix}"));
        item["label"] = json!(format!("{title} ▸ {suffix}"));
        item["toolName"] = json!(title);
        if !body.is_empty() {
            item["toolOutput"] = json!(body);
        }
    }
    item
}

fn replay(h: &History, op: &str, args: &Value) -> Reply {
    if op == "replay/sessions" {
        fields(args, &[])?;
        let mut list: Vec<_> = h.sessions().collect();
        list.sort_by_cached_key(|r| std::cmp::Reverse(time_key(r, "startedAt")));
        return Ok(json!({"success":true,"sessions":list}));
    }
    fields(args, &["sessionId"])?;
    let sid = nonempty(args, "sessionId").ok_or("sessionId is required")?;
    let mut rows: Vec<_> = h.observations().filter(|r| r["sessionId"] == sid).collect();
    rows.sort_by_cached_key(|r| time_key(r, "timestamp"));
    let now = iso(Utc::now());
    let begin = rows.first().map_or(now.as_str(), |r| field(r, "timestamp"));
    let end = rows.last().map_or(begin, |r| field(r, "timestamp"));
    let simultaneous = begin == end
        || DateTime::parse_from_rfc3339(begin).ok() == DateTime::parse_from_rfc3339(end).ok();
    let base = rows
        .first()
        .map(|r| date(r, "timestamp"))
        .transpose()?
        .unwrap_or_default();
    let mut total = 0;
    let mut events = Vec::new();
    let mut retention = Vec::new();
    let mut bytes = 0;
    for row in &rows {
        let offset = if simultaneous {
            total
        } else {
            (date(row, "timestamp")? - base).max(0)
        };
        let item = event(row, offset);
        total = offset + item["durationMs"].as_i64().unwrap_or(300);
        let source = json!({"observationId":row["id"],"retained":false});
        bytes += source.to_string().len() + item.to_string().len() + 2;
        if bytes > MAX_BYTES {
            return Err(TOO_LARGE);
        }
        retention.push(source);
        events.push(item);
    }
    Ok(
        json!({"success":true,"timeline":{"sessionId":if events.is_empty(){""}else{sid},"startedAt":begin,"endedAt":end,"totalDurationMs":total,"eventCount":events.len(),"events":events},"sourceRetention":retention,"session":h.get(sid)}),
    )
}

// Only the operator's immutable, pinned file is eligible. Never open a caller-supplied path.
fn source(path: &str, digest: &str) -> Option<String> {
    files::read(path).filter(|s| hash(s) == digest)
}

// Only known tool names can be paired with a result excerpt.
fn tool(name: &str) -> &str {
    match name {
        "Read" | "Edit" | "Write" | "Bash" | "Grep" | "Glob" | "MultiEdit" => name,
        _ => "tool",
    }
}

fn replay_text(content: &Value) -> String {
    let joined;
    let value = if let Some(parts) = content.as_array() {
        // Screen a whole turn at once, including private tags split over blocks.
        joined = Value::String(
            parts
                .iter()
                .filter_map(|part| {
                    if part["type"] == "text" {
                        part["text"].as_str()
                    } else {
                        part.as_str()
                    }
                })
                .collect(),
        );
        &joined
    } else {
        content
    };
    crate::capture::excerpt(value)
        .unwrap_or_default()
        .to_owned()
}

fn project(text: &str, digest: &str, sid: &str, args: &Value, capture: bool) -> Reply {
    let mut rows = vec![];
    let mut tools = BTreeMap::new();
    let mut owner = String::new();
    for line in text.lines().filter(|l| !l.trim().is_empty()) {
        let record: Value = serde_json::from_str(line).map_err(|_| INVALID)?;
        if !record.is_object() {
            return Err(INVALID);
        }
        let role = field(&record, "type");
        if !matches!(role, "user" | "assistant") {
            continue;
        }
        let original = nonempty(&record, "sessionId").ok_or(INVALID)?;
        if owner.is_empty() {
            owner = original.to_owned();
        }
        if original != owner {
            return Err(INVALID);
        }
        let ts = date(&record, "timestamp")?;
        let timestamp = iso(DateTime::from_timestamp_millis(ts).ok_or(INVALID)?);
        let content = &record["message"]["content"];
        let mut append = |kind: &str,
                          title: &str,
                          ty: &str,
                          excerpt: Option<&Value>|
         -> Result<(), &'static str> {
            if rows.len() >= 1024 {
                return Err(INVALID);
            }
            let id = format!("obs_replay_{digest}_{:04}_{kind}", rows.len());
            let narrative = excerpt
                .filter(|_| capture)
                .map(replay_text)
                .unwrap_or_default();
            let mut row = json!({"id":id,"sessionId":sid,"timestamp":timestamp,"title":title,"narrative":narrative,"captureProject":"replay","type":ty,"files":[],"facts":[],"concepts":[],"importance":1});
            if let Some(agent) = args.get("agentId") {
                row["agentId"] = agent.clone();
            }
            rows.push(row);
            Ok(())
        };
        let mut said = false;
        let parts = if content.is_string() {
            std::slice::from_ref(content)
        } else {
            content.as_array().ok_or(INVALID)?.as_slice()
        };
        for part in parts {
            match field(part, "type") {
                "tool_use" if role == "assistant" => {
                    let label = tool(field(part, "name"));
                    if let Some(id) = nonempty(part, "id") {
                        let allow = capture
                            && label != "tool"
                            && crate::capture::safe_tool_input(&part["input"]);
                        tools.insert(id.to_owned(), (label.to_owned(), allow));
                    }
                    append("call", label, "discovery", None)?;
                }
                "tool_result" if role == "user" => {
                    let (label, allow) = tools
                        .get(field(part, "tool_use_id"))
                        .map_or(("tool", false), |(label, allow)| (label.as_str(), *allow));
                    let error = part["is_error"] == true;
                    append(
                        if error { "error" } else { "result" },
                        label,
                        if error { "error" } else { "discovery" },
                        allow.then_some(&part["content"]),
                    )?;
                }
                _ if !said && (part.is_string() || part["type"] == "text") => {
                    if role == "user" {
                        append("prompt", "User prompt", "conversation", Some(content))?;
                    } else {
                        append(
                            "response",
                            "Assistant response",
                            "conversation",
                            Some(content),
                        )?;
                    }
                    said = true;
                }
                _ => {}
            }
        }
    }
    if rows.is_empty() {
        return Err(INVALID);
    }
    let start = rows.iter().map(|r| field(r, "timestamp")).min();
    let end = rows.iter().map(|r| field(r, "timestamp")).max();
    let mut session = json!({"id":sid,"project":"replay","cwd":".","repositoryId":format!("alias_{}",&digest[..32]),"startedAt":start,"firstStartedAt":start,"endedAt":end,"status":"completed","observationCount":rows.len()});
    if let Some(agent) = args.get("agentId") {
        session["agentId"] = agent.clone();
    }
    Ok(
        json!({"version":VERSION,"memories":[],"sessions":[session],"observations":{(sid):rows},"summaries":[]}),
    )
}

pub(super) async fn execute(c: &IIIClient, store: &Store, op: &str, args: &Value) -> Reply {
    if matches!(op, "replay/load" | "replay/sessions") {
        let h = store.sessions.read().await;
        return replay(&h, op, args);
    }
    let path = env::var("AGENTMEMORY_REPLAY_FILE").unwrap_or_default();
    let digest = env::var("AGENTMEMORY_REPLAY_SHA256").unwrap_or_default();
    if !path.starts_with('/')
        || !path.ends_with(".jsonl")
        || digest.len() != 64
        || !digest
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    {
        return Err("replay source disabled");
    }
    if op == "replay/import-source" {
        fields(args, &[])?;
        return Ok(json!({"path":path,"supportsProfileRebind":false}));
    }
    fields(args, &["path", "maxFiles", "agentId", "rebindProfile"])?;
    strings(args, &["path", "agentId"])?;
    if args.get("path").is_some_and(|v| v != &path)
        || args
            .get("agentId")
            .is_some_and(|a| a.as_str().is_none_or(|s| s.len() > 128 || s != s.trim()))
        || args.get("rebindProfile").is_some_and(|v| v != false)
        || args
            .get("maxFiles")
            .is_some_and(|v| v.as_u64().is_none_or(|n| !(1..=1000).contains(&n)))
    {
        return Err("invalid or unsupported replay options");
    }
    let text = source(&path, &digest).ok_or("replay source unavailable or changed")?;
    let sid = format!("sess_{}", &digest[..16]);
    let data = project(&text, &digest, &sid, args, store.capture_text)?;
    let counts = import(c, store, &data, "skip").await?;
    let n = counts["observations"].as_u64().unwrap_or(0);
    Ok(
        json!({"success":true,"imported":if n>0{1}else{0},"sessionIds":[sid],"discovered":1,"truncated":false,"traversalCapped":false,"maxFiles":1,"maxFilesUpperBound":1,"observations":n,"sourceTruncated":0,"sourceOmitted":n}),
    )
}
