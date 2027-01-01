use crate::{
    memory::{log_audit, nonempty, page_number, visible, Reply},
    stored_rows, Store,
};
use chrono::{SecondsFormat, Utc};
use iii_sdk::{protocol::TriggerRequest, IIIClient};
use serde_json::{json, Value};
use std::{
    cmp::Reverse,
    collections::{BTreeMap, BTreeSet},
    env,
};
use uuid::Uuid;

pub const DISABLED: &str = "Team memory not enabled";

fn setting(name: &str) -> Option<String> {
    env::var(name)
        .ok()
        .filter(|s| !s.trim().is_empty() && !s.contains(char::is_control))
}

fn scope(team: &str) -> String {
    format!("mem:native:team-shared:{team}")
}

pub async fn count(c: &IIIClient, team: &str) -> Reply {
    let mut count = 0;
    if setting("TEAM_ID").as_deref() == Some(team) && setting("USER_ID").is_some() {
        let keys = c
            .trigger(TriggerRequest::new(
                "state::list_keys",
                json!({"scope":scope(team)}),
            ))
            .await
            .map_err(|_| "storage unavailable")?;
        count = keys
            .as_array()
            .or_else(|| keys["keys"].as_array())
            .ok_or("storage unavailable")?
            .len();
    }
    Ok(json!({"teamId":team,"sharedItems":count}))
}

pub(crate) fn unsafe_to_share(row: &Value) -> bool {
    match row {
        Value::Array(items) => items.iter().any(unsafe_to_share),
        Value::Object(obj) => obj.values().any(unsafe_to_share),
        Value::String(s) => {
            let lower = s.to_ascii_lowercase();
            [
                "<private",
                "</private",
                "private key",
                "password",
                "credential",
                "token",
                "secret",
                "passwd",
                "authorization:",
                "api_key",
                "apikey",
                "api-key",
                "ghp_",
                "ghu_",
                "ghs_",
                "github_pat_",
                "xoxb-",
                "akia",
                "aiza",
                "eyj",
                "npm_",
                "glpat-",
                "dop_v1_",
            ]
            .iter()
            .any(|word| lower.contains(*word))
                || ["sk-", "pk-", "rk-", "ak-"].iter().any(|prefix| {
                    lower.match_indices(prefix).any(|(i, _)| {
                        // Ignore short word endings such as task-42. A long
                        // key-shaped suffix is sensitive even without a boundary.
                        i == 0
                            || !lower.as_bytes()[i - 1].is_ascii_alphanumeric()
                            || lower[i + 3..]
                                .bytes()
                                .take_while(|b| {
                                    b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')
                                })
                                .take(16)
                                .count()
                                == 16
                    })
                })
                || lower
                    .match_indices("bearer")
                    .any(|(i, _)| lower[i + 6..].starts_with(char::is_whitespace))
                || lower.contains("://") && lower.contains('@')
        }
        _ => false,
    }
}

fn frequencies(rows: &[Value], field: &str, name: &str) -> Vec<Value> {
    let mut counts = BTreeMap::new();
    for value in rows
        .iter()
        .filter(|r| r["type"] != "observation")
        .flat_map(|r| r["content"][field].as_array().into_iter().flatten())
        .filter_map(Value::as_str)
    {
        *counts.entry(value).or_insert(0usize) += 1;
    }
    let mut ranked = counts.into_iter().collect::<Vec<_>>();
    ranked.sort_by_key(|(_, n)| Reverse(*n));
    ranked
        .into_iter()
        .take(10)
        .map(|(key, count)| json!({(name):key,"frequency":count}))
        .collect()
}

pub async fn execute(c: &IIIClient, store: &Store, op: &str, args: &Value) -> Reply {
    let team = setting("TEAM_ID").ok_or(DISABLED)?;
    let user = setting("USER_ID").ok_or(DISABLED)?;
    let allowed: &[&str] = match op {
        "team-share" => &["itemId", "itemType", "sessionId", "agentId", "project"],
        "team-feed" => &["limit"],
        "team-profile" => &[],
        _ => return Err("unsupported team operation"),
    };
    crate::records::fields(args, allowed)?;
    let scope = scope(&team);
    let now = Utc::now();
    let ts = now.to_rfc3339_opts(SecondsFormat::Millis, true);
    if op == "team-share" {
        let id = nonempty(args, "itemId").ok_or("itemId required")?;
        let kind = nonempty(args, "itemType")
            .filter(|s| matches!(*s, "memory" | "pattern" | "observation"))
            .ok_or("invalid itemType")?;
        let sid = nonempty(args, "sessionId");
        if (kind == "observation") != sid.is_some()
            || args.get("sessionId").is_some() && sid.is_none()
        {
            return Err("sessionId is required only for observations");
        }
        let memories = store.memories.read().await;
        let row = memories
            .rows
            .get(id)
            .filter(|r| visible(r, args, now.timestamp_millis()) && r["sessionId"].as_str() == sid)
            .map(|row| memories.full(row).into_owned())
            .ok_or("Item not found")?;
        drop(memories);
        if unsafe_to_share(&row) {
            return Err("private or sensitive content cannot be shared");
        }
        let key = format!("ts_{}_{}", now.timestamp_millis(), Uuid::new_v4().simple());
        let shared = json!({"id":key,"sharedBy":user,"sharedAt":ts,"type":kind,"visibility":"shared",
            "content":row,"project":nonempty(args,"project").unwrap_or_default()});
        c.trigger(TriggerRequest::new(
            "state::set",
            json!({"scope":scope,"key":key,"value":shared}),
        ))
        .await
        .map_err(|_| "storage unavailable")?;
        log_audit(c, "share", id).await;
        return Ok(json!({"success":true,"sharedItem":shared}));
    }
    let mut rows = stored_rows(c, &scope, "id")
        .await
        .map_err(|_| "storage unavailable")?;
    rows.retain(|r| r["visibility"] == "shared");
    fn order(row: &Value) -> (Option<&str>, Option<&str>) {
        (row["sharedAt"].as_str(), row["id"].as_str())
    }
    rows.sort_unstable_by(|a, b| order(b).cmp(&order(a)));
    let total = rows.len();
    if op == "team-feed" {
        rows.truncate(page_number(args, "limit", 20)?.min(500));
        return Ok(json!({"total":total,"items":rows}));
    }
    let members = rows
        .iter()
        .filter_map(|r| r["sharedBy"].as_str())
        .collect::<BTreeSet<_>>();
    let patterns = rows
        .iter()
        .filter(|r| r["type"] == "pattern")
        .filter_map(|r| r["content"]["content"].as_str())
        .take(10)
        .map(|s| s.chars().take(100).collect::<String>())
        .collect::<Vec<_>>();
    Ok(
        json!({"teamId":team,"updatedAt":ts,"totalSharedItems":total,"members":members,
        "topConcepts":frequencies(&rows,"concepts","concept"),"topFiles":frequencies(&rows,"files","file"),"sharedPatterns":patterns}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reject_unsafe_share_fields() {
        assert!(unsafe_to_share(&json!({"concepts":["<PRIVATE>hidden"]})));
        assert!(unsafe_to_share(&json!({"narrative":"Bearer example"})));
        assert!(!unsafe_to_share(&json!("Fix task-42 in work-17")));
        assert!(unsafe_to_share(&json!("Fix task-42 with SK-example")));
        assert!(unsafe_to_share(&json!("itemsk-0123456789abcdef")));
        assert!(!unsafe_to_share(&json!({"content":"track changes"})));
    }
}
