use crate::{
    memory::{log_audit, nonempty, page_number, Reply},
    records::{active, expires, fields, id, iso, strings, Rows},
    Store,
};
use chrono::Utc;
use iii_sdk::IIIClient;
use serde_json::{json, Value};
use std::cmp::Reverse;

fn eligible(row: &Value, agent: &str, unread: bool, now: i64) -> bool {
    active(row, now)
        && if unread {
            row["to"] == agent && row.get("readAt").is_none()
        } else {
            row.get("to").is_none() || row["from"] == agent || row["to"] == agent
        }
}

fn message(rows: &Rows, args: &Value) -> Reply {
    fields(
        args,
        &[
            "from",
            "to",
            "content",
            "type",
            "threadId",
            "replyTo",
            "metadata",
            "expiresInMs",
        ],
    )?;
    let sender = nonempty(args, "from").ok_or("from required")?;
    let content = nonempty(args, "content")
        .filter(|s| s.len() <= 65536)
        .ok_or("content required")?;
    let kind = nonempty(args, "type").unwrap_or("info");
    if !matches!(kind, "info" | "request" | "response" | "alert" | "handoff")
        || args.get("metadata").is_some_and(|m| !m.is_object())
    {
        return Err("invalid signal type or metadata");
    }
    let now = Utc::now();
    let parent = nonempty(args, "replyTo")
        .and_then(|key| rows.data.get(key))
        .filter(|r| eligible(r, sender, false, now.timestamp_millis()));
    let thread = nonempty(args, "threadId")
        .or_else(|| parent.and_then(|r| nonempty(r, "threadId").or_else(|| nonempty(r, "id"))))
        .map(str::to_owned)
        .unwrap_or_else(|| id("thr"));
    let mut signal = json!({"id":id("sig"),"threadId":thread,"from":sender,"content":content,"type":kind,"createdAt":iso(now)});
    for key in ["to", "replyTo"] {
        if let Some(v) = nonempty(args, key) {
            signal[key] = json!(v);
        }
    }
    if let Some(metadata) = args.get("metadata") {
        signal["metadata"] = metadata.clone();
    }
    if let Some(ms) = args.get("expiresInMs") {
        signal["expiresAt"] = expires(now, ms)?;
    }
    Ok(signal)
}

pub async fn execute(c: &IIIClient, store: &Store, op: &str, args: &Value) -> Reply {
    strings(
        args,
        &["from", "to", "threadId", "replyTo", "type", "agentId"],
    )?;
    let mut rows = store.signals.lock(c).await?;
    if op == "signal-send" {
        let row = message(&rows, args)?;
        rows.set(c, row.clone()).await?;
        drop(rows);
        log_audit(c, "signal_send", row["id"].as_str().unwrap()).await;
        return Ok(json!({"success":true,"signal":row}));
    }
    fields(
        args,
        &["agentId", "threadId", "type", "limit", "unreadOnly"],
    )?;
    let agent = nonempty(args, "agentId").ok_or("agentId required")?;
    let limit = page_number(args, "limit", 50)?.min(500);
    if limit == 0 {
        return Err("limit must be positive");
    }
    let unread = match args.get("unreadOnly") {
        None => false,
        Some(v) if v == true || v == "true" => true,
        Some(v) if v == false || v == "false" => false,
        _ => return Err("invalid unreadOnly"),
    };
    let now = Utc::now();
    let mut items = rows
        .data
        .values()
        .filter(|row| {
            eligible(row, agent, unread, now.timestamp_millis())
                && ["type", "threadId"]
                    .iter()
                    .all(|k| args.get(*k).is_none_or(|v| row[*k] == *v))
        })
        .collect::<Vec<_>>();
    items.sort_unstable_by_key(|r| Reverse((r["createdAt"].as_str(), r["id"].as_str())));
    let mut signals = items.into_iter().take(limit).cloned().collect::<Vec<_>>();
    for signal in &mut signals {
        if signal["to"] == agent && signal.get("readAt").is_none() {
            signal["readAt"] = json!(iso(now));
            rows.set(c, signal.clone()).await?;
            log_audit(c, "signal_send", signal["id"].as_str().unwrap()).await;
        }
    }
    Ok(json!({"success":true,"signals":signals}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_recipient_owns_read_state() {
        let mut row = json!({"from":"a","to":"b"});
        assert!(eligible(&row, "a", false, 1));
        assert!(!eligible(&row, "c", false, 1));
        assert!(!eligible(&row, "a", true, 1));
        assert!(eligible(&row, "b", true, 1));
        row["readAt"] = json!("timestamp");
        assert!(!eligible(&row, "b", true, 1));
        row["expiresAt"] = json!("1970-01-01T00:00:00.001Z");
        assert!(!eligible(&row, "b", false, 1));
        assert!(eligible(&json!({"from":"a"}), "c", false, 1));
    }
}
