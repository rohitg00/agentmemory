use super::{field, matches, paginate, time_key, History, CONFLICT};
use crate::{
    memory::{log_audit, nonempty, page_number, Reply},
    stored_rows,
};
use chrono::{DateTime, NaiveDate, SecondsFormat, Utc};
use iii_sdk::{protocol::TriggerRequest, Error, IIIClient};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
use uuid::Uuid;

const SCOPE: &str = "mem:native:observations";

fn describe(args: &Value, session: &Value, event: &str) -> Reply {
    let data = &args["data"];
    let (tool, kind) = match args["hookType"].as_str().unwrap_or_default() {
        "post_tool_failure" | "post_tool_use" => {
            let tool = nonempty(data, "tool_name").ok_or("tool_name required")?;
            let kind = match tool {
                "Read" => "file_read",
                "Write" => "file_write",
                "Edit" | "MultiEdit" => "file_edit",
                "Bash" => "command_run",
                "Grep" | "Glob" => "search",
                _ => return Err("unsupported tool"),
            };
            (
                tool,
                if args["hookType"] == "post_tool_failure" {
                    "error"
                } else {
                    kind
                },
            )
        }
        _ if !data.is_object()
            || data.get("tool_input").is_some()
            || data.get("tool_name").is_some() =>
        {
            return Err("invalid event data")
        }
        "notification" => ("Permission requested", "notification"),
        "prompt_submit" => ("Prompt submitted", "conversation"),
        "stop" => ("Assistant response", "conversation"),
        "subagent_start" => ("Subagent started", "subagent"),
        "subagent_stop" => ("Subagent stopped", "subagent"),
        "task_completed" => ("Task completed", "task"),
        _ => return Err("unsupported hook"),
    };
    let at = nonempty(args, "timestamp")
        .and_then(|v| DateTime::parse_from_rfc3339(v).ok())
        .ok_or("RFC3339 timestamp required")?
        .with_timezone(&Utc)
        .to_rfc3339_opts(SecondsFormat::Millis, true);
    let input = &args["data"]["tool_input"];
    // The failure hook serializes and clips input to 4000 UTF-16 units.
    // A partial or non-object payload still records the failure without a path.
    let decoded;
    let input = if let (true, Some(text)) = (kind == "error", input.as_str()) {
        decoded = if text.len() <= 16000 && text.encode_utf16().count() <= 4000 {
            serde_json::from_str::<Value>(text)
                .ok()
                .filter(Value::is_object)
        } else {
            None
        };
        decoded.as_ref().unwrap_or(&Value::Null)
    } else {
        input
    };
    if !input.is_object() && !input.is_null() {
        return Err("invalid tool_input");
    }
    let mut title = tool.to_owned();
    let mut files = Vec::new();
    if input.get("file_path").is_some() {
        let path = nonempty(input, "file_path")
            .filter(|p| {
                p.len() <= 4096
                    && !p.contains(char::is_control)
                    && !p.contains("://")
                    && (!crate::team::unsafe_to_share(&input["file_path"])
                        || crate::workspace::redact(p) == *p)
            })
            .ok_or("invalid file_path")?;
        title.push(' ');
        title.push_str(path);
        files.push(path);
    }
    if kind == "error" {
        title.push_str(" failed")
    }
    let mut row = json!({"id":format!("obs_{event}"),"sessionId":session["id"],"timestamp":at,"type":kind,
        "captureProject":session["project"],"title":title,"narrative":title,"facts":[title],"files":files,"concepts":[],"importance":5});
    if let Some(agent) = session.get("agentId") {
        row["agentId"] = agent.clone()
    }
    Ok(row)
}

fn keyword(row: &Value, q: &str) -> bool {
    ["title", "narrative"]
        .iter()
        .any(|k| field(row, k).to_lowercase().contains(q))
}

fn timeline(mut rows: Vec<&Value>, args: &Value) -> Reply {
    let anchor = nonempty(args, "anchor").ok_or("anchor required")?;
    let before = page_number(args, "before", 5)?.min(500);
    let after = page_number(args, "after", 5)?.min(500);
    rows.sort_by_cached_key(|r| time_key(r, "timestamp"));
    let parsed = DateTime::parse_from_rfc3339(anchor)
        .ok()
        .map(|t| t.timestamp_millis())
        .or_else(|| {
            NaiveDate::parse_from_str(anchor, "%Y-%m-%d")
                .ok()?
                .and_hms_opt(0, 0, 0)
                .map(|t| t.and_utc().timestamp_millis())
        });
    let pos = if let Some(at) = parsed {
        rows.iter()
            .enumerate()
            .min_by_key(|(_, s)| {
                DateTime::parse_from_rfc3339(field(s, "timestamp"))
                    .map_or(u64::MAX, |d| at.abs_diff(d.timestamp_millis()))
            })
            .map(|(i, _)| i)
    } else {
        let q = anchor.to_lowercase();
        rows.iter()
            .rposition(|r| r["id"] == anchor || keyword(r, &q))
    };
    let Some(pos) = pos else {
        return Ok(json!({"entries":[],"anchor":anchor,"reason":"no_match"}));
    };
    let start = pos.saturating_sub(before);
    let entries=rows.into_iter().enumerate().skip(start).take(pos-start+1+after).map(|(i,row)|json!({"observation":row,"sessionId":row["sessionId"],"relativePosition":i as i64-pos as i64})).collect::<Vec<_>>();
    Ok(json!({"entries":entries,"anchorIndex":pos-start}))
}

impl History {
    pub(super) async fn load_observations(
        &mut self,
        c: &IIIClient,
        index: &mut crate::memory::Index,
    ) -> Result<(), Error> {
        for mut row in stored_rows(c, SCOPE, "id").await? {
            let s = self
                .get(field(&row, "sessionId"))
                .ok_or("missing observation owner")?;
            if row["captureProject"] != s["project"]
                || row["agentId"] != s["agentId"]
                || !row["id"].as_str().is_some_and(|s| s.starts_with("obs_"))
            {
                return Err("invalid observation scope".into());
            }
            if let Some(cwd) = nonempty(&row, "fileCwd") {
                self.file_cwds
                    .insert(field(&row, "id").to_owned(), cwd.to_owned());
            }
            row.as_object_mut().unwrap().retain(|k, _| {
                matches!(
                    k.as_str(),
                    "id" | "agentId"
                        | "sessionId"
                        | "timestamp"
                        | "type"
                        | "captureProject"
                        | "title"
                        | "narrative"
                        | "facts"
                        | "files"
                        | "concepts"
                        | "importance"
                )
            });
            index.insert_shared(self.add_observation(row));
        }
        Ok(())
    }
    fn add_observation(&mut self, row: Value) -> Arc<Value> {
        let s = self
            .sessions
            .get_mut(field(&row, "sessionId"))
            .expect("validated observation owner");
        s["observationCount"] = json!(s["observationCount"].as_u64().unwrap_or(0) + 1);
        let row = Arc::new(row);
        self.observations
            .insert(field(&row, "id").to_owned(), row.clone());
        row
    }
    fn read_observations(&self, op: &str, args: &Value) -> Reply {
        let visible = |row: &Value| {
            self.get(field(row, "sessionId"))
                .is_some_and(|s| matches(s, args))
        };
        if op == "observations/locate" {
            let ids = nonempty(args, "ids").ok_or("ids required")?;
            let mut sessions = HashMap::new();
            for id in ids
                .split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .take(200)
            {
                if let Some(row) = self.observations.get(id).filter(|r| visible(r)) {
                    sessions.insert(id, &row["sessionId"]);
                }
            }
            return Ok(json!({"sessions":sessions}));
        }
        if op == "timeline" {
            return timeline(self.observations().filter(|r| visible(r)).collect(), args);
        }
        let sid = nonempty(args, "sessionId").ok_or("sessionId required")?;
        let q = nonempty(args, "q").map(str::to_lowercase);
        let importance = match args.get("minImportance") {
            None => 0.0,
            Some(v) => v
                .as_f64()
                .or_else(|| v.as_str()?.parse().ok())
                .filter(|n| n.is_finite() && *n >= 0.0)
                .ok_or("invalid minImportance")?,
        };
        let mut rows = self
            .observations()
            .filter(|r| {
                r["sessionId"] == sid
                    && visible(r)
                    && args.get("type").is_none_or(|k| r["type"] == *k)
                    && q.as_ref().is_none_or(|s| keyword(r, s))
                    && r["importance"].as_f64().unwrap_or(0.0) >= importance
            })
            .collect::<Vec<_>>();
        let total = rows.len();
        let next = paginate(&mut rows, args, "timestamp", 5000)?;
        Ok(json!({"observations":rows,"total":total,"nextCursor":next}))
    }
}

pub(super) async fn execute(c: &IIIClient, store: &crate::Store, op: &str, args: &Value) -> Reply {
    let history = &store.sessions;
    if op != "observe" {
        return history.read().await.read_observations(op, args);
    }
    deliver(c, store, args, None).await
}

pub(crate) async fn retry(c: &IIIClient, store: &crate::Store, receipt: &Value) -> Reply {
    let args = &receipt["payload"];
    if args["eventId"] != receipt["id"] || !receipt["startedAt"].is_string() {
        return Err("invalid receipt");
    }
    deliver(c, store, args, Some(receipt)).await
}

async fn deliver(
    c: &IIIClient,
    store: &crate::Store,
    args: &Value,
    receipt: Option<&Value>,
) -> Reply {
    let op = "observe";
    let history = &store.sessions;
    let sid = nonempty(args, "sessionId").ok_or("sessionId required")?;
    let project = nonempty(args, "project").ok_or("project required")?;
    let cwd = nonempty(args, "cwd").ok_or("cwd required")?;
    let event = match args.get("eventId") {
        None => Uuid::new_v4().simple().to_string(),
        Some(v) => v
            .as_str()
            .filter(|s| {
                (8..=128).contains(&s.len())
                    && s.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"_:.-".contains(&b))
            })
            .ok_or("invalid eventId")?
            .to_owned(),
    };
    let mut h = history.write().await;
    let s = h.get(sid).ok_or("session not found")?;
    if !matches(s, args)
        || s["project"] != project
        || s["cwd"] != cwd
        || args
            .get("repositoryId")
            .is_some_and(|repo| s["repositoryId"] != *repo)
    {
        return Err(CONFLICT);
    }
    if let Some(prior) = receipt {
        if s["startedAt"] != prior["startedAt"]
            || s["agentId"] != args["agentId"]
            || s["repositoryId"] != args["repositoryId"]
            || store.inbox.lock(c).await?.data.get(&event) != Some(prior)
        {
            return Err(CONFLICT);
        }
    }
    let mut row = describe(args, s, &event)?;
    if let Some(text) = crate::capture::narrative(store, args) {
        row["narrative"] = json!(text);
    } else if receipt.is_some()
        && crate::capture::keys(&args["hookType"])
            .iter()
            .any(|k| args["data"].get(k).is_some())
    {
        // Never turn a previously admitted excerpt into a metadata-only ACK.
        return Err(CONFLICT);
    }
    let id = field(&row, "id").to_owned();
    if let Some(existing) = h.observations.get(&id) {
        if existing.as_ref() != &row || h.file_cwd(&id).is_some_and(|original| original != cwd) {
            return Err(CONFLICT);
        }
        if receipt.is_some() {
            store.inbox.lock(c).await?.remove(c, &event).await?;
        }
        h.duplicates += 1;
        return Ok(
            json!({"status":"duplicate","state":"completed","eventId":event,"observationId":id,"deduplicated":true}),
        );
    }
    if s["status"] != "active" && !(receipt.is_some() && s["status"] == "completed") {
        return Err("session is not active");
    }
    if store.capture_inbox && receipt.is_none() {
        crate::capture::prepare(c, store, s, args, &row, &event).await?;
    }
    let mut stored = row.clone();
    if stored["files"]
        .as_array()
        .is_some_and(|files| !files.is_empty())
    {
        stored["fileCwd"] = json!(cwd)
    }
    c.trigger(TriggerRequest::new(
        "state::set",
        json!({"scope":SCOPE,"key":id,"value":stored}),
    ))
    .await
    .map_err(|_| "storage unavailable")?;
    if stored.get("fileCwd").is_some() {
        h.file_cwds.insert(id.clone(), cwd.to_owned());
    }
    store
        .memories
        .write()
        .await
        .insert_shared(h.add_observation(row));
    h.accepted += 1;
    if receipt.is_some() {
        h.recovered += 1;
    }
    if store.capture_inbox || receipt.is_some() {
        store.inbox.lock(c).await?.remove(c, &event).await?;
    }
    drop(h);
    log_audit(c, op, &id).await;
    Ok(
        json!({"status":"accepted","state":"completed","eventId":event,"observationId":id,"attempts":1}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn retain_tool_metadata_only() {
        let session = json!({"id":"ses","project":"alpha","agentId":"a"});
        let mut req = json!({"hookType":"post_tool_use","timestamp":"2027-01-01T10:30:00+01:00",
            "data":{"tool_name":"Read","tool_input":{"file_path":"abc.ts","content":"private"},"tool_response":"private"}});
        let obs = describe(&req, &session, "event-a1").unwrap();
        assert_eq!(obs["timestamp"], "2027-01-01T09:30:00.000Z");
        assert_eq!(obs["files"], json!(["abc.ts"]));
        assert!(!obs.to_string().contains("private"));
        req["hookType"] = json!("prompt_submit");
        assert!(describe(&req, &session, "event-a2").is_err());
    }
    #[test]
    fn failure_hook_only_retains_a_valid_path_from_complete_json() {
        let session = json!({"id":"ses","project":"alpha"});
        let mut req = json!({"hookType":"post_tool_failure","timestamp":"2027-01-01T00:00:00Z",
            "data":{"tool_name":"Write","tool_input":json!({"file_path":"src/failure.ts","content":"private"}).to_string(),"error":"private"}});
        let row = describe(&req, &session, "event-b1").unwrap();
        assert_eq!(row["type"], "error");
        assert_eq!(row["files"], json!(["src/failure.ts"]));
        assert!(!row.to_string().contains("private"));
        for raw in [
            "private".to_string(),
            r#"{"file_path":"private"#.to_string(),
            json!({"file_path":"private","input":"a".repeat(4000)}).to_string(),
        ] {
            req["data"]["tool_input"] = json!(raw);
            let row = describe(&req, &session, "event-b2").unwrap();
            assert_eq!(row["files"], json!([]));
            assert!(!row.to_string().contains("private"));
        }
        req["data"]["tool_input"] = json!(json!({"file_path":"https://private"}).to_string());
        assert!(describe(&req, &session, "event-b3").is_err());
    }
    #[test]
    fn timeline_finds_latest_keyword_and_nearest_timestamp() {
        let a = json!({"id":"a","title":"Read x","timestamp":"2027-01-01T00:00:00.000Z"});
        let b = json!({"id":"b","title":"Read y","timestamp":"2027-01-01T00:01:00.000Z"});
        for (anchor, expected) in [("read", "b"), ("2027-01-01T00:00:05Z", "a")] {
            let timeline =
                timeline(vec![&b, &a], &json!({"anchor":anchor,"before":0,"after":0})).unwrap();
            assert_eq!(timeline["entries"][0]["observation"]["id"], expected);
            assert_eq!(timeline["entries"][0]["relativePosition"], 0);
        }
    }
}
