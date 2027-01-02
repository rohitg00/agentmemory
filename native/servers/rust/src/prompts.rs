use crate::{
    memory::{execute, Reply},
    Store,
};
use iii_sdk::IIIClient;
use serde_json::{json, Value};
use std::collections::BTreeMap;

pub fn list() -> Value {
    let prompt = |name: &str, description: &str, key: &str, label: &str, required: bool| json!({"name":name,"description":description,"arguments":[{"name":key,"description":label,"required":required}]});
    json!({"prompts":[
        prompt("recall_context", "Search observations and memories to build context for a task",
               "task_description", "What you are working on", true),
        prompt("session_handoff", "Generate a handoff summary for continuing work in a new session",
               "session_id", "Session ID to hand off from", true),
        prompt("detect_patterns", "Detect recurring patterns across sessions for a project",
               "project", "Project path to analyze (optional)", false)
    ]})
}

fn argument<'a>(params: &'a Value, key: &str, required: bool) -> Result<&'a str, &'static str> {
    let Some(args) = params.get("arguments") else {
        return if required {
            Err("missing prompt argument")
        } else {
            Ok("")
        };
    };
    let args = args.as_object().ok_or("arguments must be an object")?;
    if args.keys().any(|name| name != key) {
        return Err("unexpected prompt argument");
    }
    if args.is_empty() && !required {
        return Ok("");
    }
    args.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or("invalid prompt argument")
}

type Mask = [u64; 8];

fn count(mask: &Mask) -> u64 {
    mask.iter().map(|word| u64::from(word.count_ones())).sum()
}

pub async fn patterns(store: &Store, project: &str, limit: usize) -> Reply {
    const BUDGET: u64 = 5000;
    if !(1..=500).contains(&limit) {
        return Err("invalid session limit");
    }
    let mut args = json!({"limit": limit});
    if !project.is_empty() {
        args["project"] = json!(project);
    }
    let history = store.sessions.read().await;
    let listing = history.list(&args)?;
    let sessions = listing["sessions"]
        .as_array()
        .ok_or("storage unavailable")?;
    let mut skipped = Vec::new();
    let mut scanned = 0;
    let mut budget = BUDGET;
    let mut members = BTreeMap::new();
    // One bit per scoped session keeps co-occurrence state linear in the file count.
    let mut files: BTreeMap<String, Mask> = BTreeMap::new();
    let mut errors: BTreeMap<String, (u64, Mask)> = BTreeMap::new();
    for (i, s) in sessions.iter().take(limit).enumerate() {
        if budget == 0 {
            break;
        }
        let count = s["observationCount"].as_u64().ok_or("invalid session")?;
        if count > budget {
            skipped.push(&s["id"]);
            continue;
        }
        budget -= count;
        members.insert(s["id"].as_str().ok_or("invalid session")?, i);
    }
    for obs in history.observations() {
        if scanned == BUDGET - budget {
            break;
        }
        let Some(&i) = obs["sessionId"].as_str().and_then(|id| members.get(id)) else {
            continue;
        };
        let bit = 1u64 << (i % 64);
        scanned += 1;
        for file in obs["files"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            files.entry(file.to_owned()).or_default()[i / 64] |= bit;
        }
        if obs["type"] == "error" {
            if let Some(title) = obs["title"].as_str().filter(|t| !t.is_empty()) {
                let entry = errors.entry(title.to_lowercase()).or_default();
                entry.0 += 1;
                entry.1[i / 64] |= bit;
            }
        }
    }
    drop(history);
    if scanned != BUDGET - budget {
        return Err("incomplete observations");
    }
    let mut best: Vec<Value> = Vec::new();
    let mut add = |frequency: u64, mask: Mask, name: &str, other: Option<&str>| {
        let index =
            best.partition_point(|p| p["frequency"].as_u64().unwrap_or_default() >= frequency);
        if index >= 20 {
            return;
        }
        let ids = sessions
            .iter()
            .take(limit)
            .enumerate()
            .filter(|(i, _)| mask[i / 64] & (1 << (i % 64)) != 0)
            .map(|(_, s)| &s["id"])
            .collect::<Vec<_>>();
        let (kind, description, paths) = match other {
            Some(b) => (
                "co_change",
                format!("{name} and {b} are frequently modified together"),
                json!([name, b]),
            ),
            None => (
                "error_repeat",
                format!("Recurring error: {name}"),
                json!([]),
            ),
        };
        best.insert(index,json!({"type":kind,"description":description,"files":paths,"frequency":frequency,"sessions":ids}));
        best.truncate(20);
    };
    let frequent: Vec<_> = files
        .into_iter()
        .filter(|(_, mask)| count(mask) >= 3)
        .collect();
    for (i, (a, left)) in frequent.iter().enumerate() {
        for (b, right) in &frequent[i + 1..] {
            let common = std::array::from_fn(|i| left[i] & right[i]);
            let frequency = count(&common);
            if frequency >= 3 {
                add(frequency, common, a, Some(b));
            }
        }
    }
    for (title, (count, mask)) in errors {
        if count >= 2 {
            add(count, mask, &title, None);
        }
    }
    Ok(
        json!({"patterns":best,"sessionsInScope":sessions.len(),"sessionsProcessed":members.len(),
              "sessionsSkipped":skipped,"sessionLimit":limit,"observationsScanned":scanned}),
    )
}

pub async fn get(client: &IIIClient, params: &Value, store: &Store) -> Reply {
    let input = params.as_object().ok_or("prompt parameters required")?;
    if input
        .keys()
        .any(|k| !matches!(k.as_str(), "name" | "arguments" | "_meta"))
    {
        return Err("unexpected prompt parameter");
    }
    let text = match params["name"].as_str() {
        Some("recall_context") => {
            let task = argument(params, "task_description", true)?;
            let search = execute(client, store, "search", json!({"query":task,"limit":10})).await?;
            let latest =
                execute(client, store, "memories", json!({"limit":5,"latest":true})).await?;
            format!("Here is relevant context from past sessions for the task: \"{task}\"\n\n## Past Observations\n{search:#}\n\n## Relevant Memories\n{:#}", latest["memories"])
        }
        Some("session_handoff") => {
            let id = argument(params, "session_id", true)?;
            let history = store.sessions.read().await;
            let row = history.get(id).unwrap_or(&Value::Null);
            let summary = row["summary"].as_str().unwrap_or("No summary available");
            format!(
                "## Session Handoff\n\n### Session\n{row:#}\n\n### Summary\n{}",
                json!(summary)
            )
        }
        Some("detect_patterns") => {
            let project = argument(params, "project", false)?;
            let report = patterns(store, project, 50).await?;
            format!("## Pattern Analysis\n\n{report:#}")
        }
        _ => return Err("unknown prompt"),
    };
    Ok(json!({"messages":[{"role":"user","content":{"type":"text","text":text}}]}))
}
