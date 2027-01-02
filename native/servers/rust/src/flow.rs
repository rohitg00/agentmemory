use crate::{
    archive::state,
    memory::{log_audit, nonempty, string_list, Reply, SCOPE},
    records::{fields, iso, strings},
    workspace::redact,
    Store,
};
use chrono::Utc;
use iii_sdk::IIIClient;
use ring::digest::{digest, SHA256};
use serde_json::{json, Value};
use std::collections::BTreeSet;

fn short(text: &str) -> String {
    let mut n = 0;
    redact(text)
        .chars()
        .take_while(|c| {
            n += c.len_utf16();
            n <= 220
        })
        .collect()
}

pub async fn execute(c: &IIIClient, store: &Store, args: &Value) -> Reply {
    fields(args, &["runId", "actionIds", "project", "agentId"])?;
    strings(args, &["runId", "project", "agentId"])?;
    let requested = nonempty(args, "project");
    let owner = nonempty(args, "agentId");
    let run = nonempty(args, "runId");
    let explicit = args.get("actionIds");
    if explicit.is_some_and(|v| !v.is_array() || run.is_some())
        || owner.is_some_and(|v| v.encode_utf16().count() > 128)
    {
        return Err("invalid flow selector");
    }
    let actions = store.action_rows(c).await?;
    let mut ids: Vec<String> = if let Some(run) = run {
        let table = store.routines.lock(c).await?;
        let row = table
            .data
            .get(run)
            .filter(|v| v["run"]["actionIds"].is_array())
            .ok_or("run not found")?;
        if nonempty(&row["run"], "initiatedBy")
            .is_some_and(|v| v != "unknown" && owner.is_some_and(|a| a != v))
        {
            return Err("flow owner mismatch");
        }
        string_list(row["run"].get("actionIds"))?
            .into_iter()
            .map(str::to_owned)
            .collect()
    } else if explicit.is_some() {
        string_list(explicit)?
            .into_iter()
            .map(str::to_owned)
            .collect()
    } else if let Some(p) = requested {
        actions
            .data
            .iter()
            .filter(|(_, r)| {
                r["action"]["project"] == p
                    && r["action"]["status"] == "done"
                    && owner.is_none_or(|a| r["action"]["createdBy"] == a)
            })
            .take(129)
            .map(|(k, _)| k.clone())
            .collect()
    } else {
        return Err("runId, actionIds, or project is required");
    };
    if ids.len() > 128 || (explicit.is_some() && ids.is_empty()) {
        return Err("expected 1 to 128 actions");
    }
    ids.sort_unstable();
    let mut project = None;
    let mut agent = None;
    let mut items = vec![];
    if ids.windows(2).any(|pair| pair[0] == pair[1]) {
        return Err("duplicate action");
    }
    for id in &ids {
        let row = actions
            .data
            .get(id)
            .map(|r| &r["action"])
            .ok_or("action not found")?;
        let p = nonempty(row, "project").unwrap_or_default();
        let a = nonempty(row, "createdBy").unwrap_or("unknown");
        if requested.is_some_and(|v| v != p)
            || project.replace(p).is_some_and(|v| v != p)
            || owner.is_some_and(|v| v != a)
            || agent.replace(a).is_some_and(|v| v != a)
            || a.encode_utf16().count() > 128
        {
            return Err("flow owner mismatch");
        }
        if row["status"] == "done" {
            items.push(row)
        }
    }
    if items.is_empty() {
        return Ok(
            json!({"success":true,"message":"No completed actions to compress","compressed":0}),
        );
    }
    let project = project.unwrap_or_default().to_owned();
    let agent = agent.unwrap_or("unknown").to_owned();
    let count = items.len();
    let keys: Vec<_> = items
        .iter()
        .map(|row| row["id"].as_str().unwrap_or_default())
        .collect();
    let seed = format!(
        "{}:{project}:{}:{agent}:{}",
        project.len(),
        agent.len(),
        keys.join("\n")
    );
    let hex: String = digest(&SHA256, seed.as_bytes())
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let id = format!("mem_flow_{hex}");
    let meta = json!({"flowCompressed":true,"actionCount":count,"actionIds":keys});
    items.sort_by_key(|r| {
        (
            r["metadata"]["stepOrder"].as_u64().unwrap_or(u64::MAX),
            r["createdAt"].as_str(),
            r["id"].as_str(),
        )
    });
    let goal = short(nonempty(items[0], "title").unwrap_or("Workflow"));
    let outcome = format!("{count} completed");
    let mut lines = vec![];
    let mut tags = BTreeSet::new();
    for (i, row) in items.iter().enumerate() {
        let title = short(nonempty(row, "title").unwrap_or("Action"));
        let result = nonempty(row, "result")
            .map(short)
            .filter(|v| v != "[REDACTED_SECRET]");
        lines.push(match result {
            Some(text) => format!("{}. {title} ({text})", i + 1),
            None => format!("{}. {title}", i + 1),
        });
        for tag in row["tags"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            if tag.len() <= 128
                && !tag.starts_with("routine:")
                && !tag.trim().is_empty()
                && redact(tag) == tag
            {
                tags.insert(tag.to_owned());
            }
        }
    }
    let steps = lines.join("\n");
    let content = format!("Goal: {goal}\n\nOutcome: {outcome}\n\nSteps: {steps}");
    if content.len() > 65536 || tags.len() > 128 {
        return Err("flow exceeds memory limits");
    }
    let summary = json!({"goal":goal,"outcome":outcome,"steps":steps});
    let reply = json!({"success":true,"compressed":count,"memoryId":id,"summary":summary});
    drop(actions);
    let mut index = store.edit_memories(c).await?;
    if let Some(existing) = index.rows.get(id.as_str()) {
        if existing["metadata"] != meta
            || existing["content"] != content
            || existing["isLatest"] != true
            || existing["agentId"] != agent
            || nonempty(existing, "project").unwrap_or_default() != project
        {
            return Err("existing workflow differs");
        }
        return Ok(reply);
    }
    let now = iso(Utc::now());
    let mut row = json!({"id":id,"title":goal,"type":"workflow","content":content,"createdAt":now,"updatedAt":now,"isLatest":true,"strength":1,"version":1,"agentId":agent,"metadata":meta,
    "origin":{"channel":"agent","capturedAt":now},"files":[],"concepts":tags,"sessionIds":[],"sourceObservationIds":[],"supersedes":[]});
    if !project.is_empty() {
        row["project"] = json!(project);
    }
    state(c, "set", json!({"scope":SCOPE,"key":id,"value":row})).await?;
    index.insert(row);
    drop(index);
    log_audit(c, "compress", &id).await;
    Ok(reply)
}
