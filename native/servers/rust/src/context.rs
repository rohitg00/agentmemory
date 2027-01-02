use crate::{
    memory::{nonempty, string_list, visible, Reply},
    recent,
    sessions::CONFLICT,
    Store,
};
use chrono::Utc;
use serde_json::{json, Value};
use std::cmp::Reverse;

pub async fn execute(store: &Store, op: &str, args: &Value) -> Reply {
    let id = nonempty(args, "sessionId").ok_or("sessionId required")?;
    let allowed: &[&str] = match op {
        "enrich" => &["files", "terms", "toolName", "enrichTimeoutMs"],
        "context" => &["budget", "contextScope"],
        _ => &[],
    };
    for (k, v) in args.as_object().ok_or("object required")? {
        if !matches!(k.as_str(), "sessionId" | "project" | "agentId")
            && !allowed.contains(&k.as_str())
        {
            return Err("invalid argument");
        }
        match k.as_str() {
            "files" | "terms"
                if v.as_array().is_some_and(|a| a.len() <= 64)
                    && string_list(Some(v))?
                        .iter()
                        .all(|s| !s.trim().is_empty() && s.len() <= 4096) => {}
            "budget" | "enrichTimeoutMs"
                if v.as_u64().is_some_and(|n| (1..=2147483647).contains(&n)) => {}
            "contextScope" if v == "default" => (),
            "sessionId" | "project" | "agentId" | "toolName" if nonempty(args, k).is_some() => (),
            _ => return Err("invalid argument"),
        }
    }
    let history = store.sessions.read().await;
    let session = history.get(id).ok_or("session not found")?;
    if !visible(session, args, Utc::now().timestamp_millis()) {
        return Err(CONFLICT);
    }
    let project = nonempty(session, "project").ok_or("invalid session")?;
    if op == "summarize" {
        return Ok(
            json!({"success":true,"summary":recent::selected(&history,project,Some(id))[0],"incremental":false}),
        );
    }
    if op == "context" && nonempty(args, "project").is_none() {
        return Err("project required");
    }
    let paths = string_list(args.get("files"))?;
    if op == "enrich" && paths.is_empty() {
        return Err("files required");
    }
    let budget = args["budget"].as_u64().unwrap_or(1500).min(16384) as usize * 3;
    let index = store.memories.read().await;
    let now = Utc::now().timestamp_millis();
    // Hooks can omit agentId. Bind them to the session owner even in a shared project.
    let mut candidates = Vec::new();
    for (key, row) in &index.rows {
        if !key.starts_with("mem_")
            || row["agentId"] != session["agentId"]
            || row["project"] != project
            || !visible(row, args, now)
        {
            continue;
        }
        if !paths.is_empty()
            && !row["files"].as_array().is_some_and(|names| {
                names
                    .iter()
                    .any(|s| s.as_str().is_some_and(|p| paths.contains(&p)))
            })
        {
            continue;
        }
        candidates.push((row["createdAt"].as_str(), key));
    }
    candidates.sort_unstable_by_key(|pair| Reverse(*pair));
    let mut lines = Vec::new();
    let mut remaining = budget;
    for (_, key) in candidates {
        let Some(content) = nonempty(&index.rows[key], "content") else {
            continue;
        };
        let size = content.len() + usize::from(!lines.is_empty());
        if size <= remaining {
            lines.push(content);
            remaining -= size;
        }
        if remaining == 0 || lines.len() == 20 {
            break;
        }
    }
    Ok(json!({"context":lines.join("\n")}))
}
