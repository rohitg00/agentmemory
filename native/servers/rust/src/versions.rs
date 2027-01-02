use crate::{
    archive::state,
    memory::{log_audit, nonempty, string_list, visible, Reply, SCOPE},
    records::fields,
    Store,
};
use chrono::Utc;
use iii_sdk::IIIClient;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

async fn persist(c: &IIIClient, row: &Value) -> Result<(), &'static str> {
    state(c, "set", json!({"scope":SCOPE,"key":row["id"],"value":row})).await?;
    Ok(())
}

fn complete_parent(parent: &mut Value, child: Option<&Value>) -> Result<(), &'static str> {
    if let Some(v) = child {
        if v["parentId"] != parent["id"]
            || v["project"] != parent["project"]
            || v["agentId"] != parent["agentId"]
        {
            return Err("conflicting memory version");
        }
        parent["isLatest"] = json!(false);
        parent["updatedAt"] = v["createdAt"].clone();
    }
    parent.as_object_mut().unwrap().remove("pendingVersion");
    Ok(())
}

async fn stored(c: &IIIClient, id: &str) -> Reply {
    let row = state(c, "get", json!({"scope":SCOPE,"key":id})).await?;
    if !row.is_null() && (row["id"] != id || !row["content"].is_string()) {
        return Err("invalid memory in storage");
    }
    Ok(row)
}

impl Store {
    // Hold the writer lock across recovery. A retry, edit or deletion must
    // never erase the durable intent before its predecessor is retired.
    pub(crate) async fn edit_memories(
        &self,
        c: &IIIClient,
    ) -> Result<tokio::sync::RwLockWriteGuard<'_, super::Index>, &'static str> {
        let mut index = self.memories.write().await;
        if let Some((id, child)) = index.interrupted.clone() {
            Box::pin(resume(c, &mut index, &id, child.as_deref())).await?;
            index.interrupted = None;
        }
        Ok(index)
    }
}

async fn resume(
    c: &IIIClient,
    index: &mut super::Index,
    id: &str,
    child: Option<&str>,
) -> Result<(), &'static str> {
    let mut row = stored(c, id).await?;
    if let Some(key) = child {
        if row.is_null() {
            return Err("missing version parent");
        }
        let next = stored(c, key).await?;
        if row["pendingVersion"] == key {
            complete_parent(&mut row, (!next.is_null()).then_some(&next))?;
            persist(c, &row).await?;
        }
        if !next.is_null() {
            index.insert(next);
        }
    } else if row["pendingImport"] == true {
        row.as_object_mut().unwrap().remove("pendingImport");
        return crate::archive::save_import(c, index, row).await;
    }
    if !row.is_null() {
        index.insert(row);
    }
    Ok(())
}

pub async fn recover(c: &IIIClient, index: &mut super::Index) -> Result<(), &'static str> {
    let mut updates = Vec::new();
    let mut imports = Vec::new();
    for row in index.rows.values() {
        if let Some(pending) = row.get("pendingImport") {
            if pending != true {
                return Err("invalid pending import");
            }
            imports.push(row["id"].as_str().unwrap().to_owned());
        }
        let Some(next) = row.get("pendingVersion") else {
            continue;
        };
        let child = next.as_str().ok_or("invalid pending version")?;
        let mut original = index.full(row).into_owned();
        complete_parent(&mut original, index.rows.get(child).map(AsRef::as_ref))?;
        persist(c, &original).await?;
        updates.push(original);
    }
    for row in updates {
        index.insert(row);
    }
    for id in imports {
        let mut row = index.full(&index.rows[id.as_str()]).into_owned();
        row.as_object_mut().unwrap().remove("pendingImport");
        crate::archive::save_import(c, index, row).await?;
    }
    Ok(())
}

pub async fn execute(c: &IIIClient, store: &Store, op: &str, args: &Value) -> Reply {
    if op == "migrate" {
        fields(args, &["step", "dryRun"])?;
        if args["step"] != "infer-memory-projects" {
            return Err("unsupported migration");
        }
        let dry = match args.get("dryRun") {
            Some(v) => v.as_bool().ok_or("invalid dryRun")?,
            None => false,
        };
        let history = store.sessions.read().await;
        let mut index = store.edit_memories(c).await?;
        let (mut skipped, mut ambiguous) = (0, 0);
        let mut changes = Vec::new();
        for (id, row) in &index.rows {
            if !id.starts_with("mem_") {
                continue;
            }
            if nonempty(row, "project").is_some() {
                skipped += 1;
                continue;
            }
            let mut counts = HashMap::<&str, usize>::new();
            let mut n = 0;
            let mut seen = HashSet::new();
            for sid in string_list(row.get("sessionIds"))? {
                if !seen.insert(sid) {
                    continue;
                }
                let Some(owner) = history.get(sid) else {
                    continue;
                };
                if owner["agentId"] != row["agentId"] {
                    counts.clear();
                    break;
                }
                if let Some(p) = nonempty(owner, "project") {
                    *counts.entry(p).or_default() += 1;
                    n += 1;
                }
            }
            if let Some((p, _)) = counts.into_iter().find(|(_, v)| *v > n / 2) {
                changes.push((id.clone(), p));
            } else {
                ambiguous += 1;
            }
        }
        let updated = changes.len();
        if !dry {
            for (key, p) in changes {
                let mut row = index.full(&index.rows[&key]).into_owned();
                row["project"] = json!(p);
                persist(c, &row).await?;
                index.insert(row);
            }
        }
        return Ok(
            json!({"success":true,"step":"infer-memory-projects","updated":updated,"skipped":skipped,"ambiguous":ambiguous}),
        );
    }
    if op == "cascade-update" {
        fields(args, &["supersededMemoryId"])?;
        let id = nonempty(args, "supersededMemoryId").ok_or("supersededMemoryId required")?;
        let index = store.memories.read().await;
        let Some(prior) = index.rows.get(id).filter(|_| id.starts_with("mem_")) else {
            return Ok(json!({"success":false,"error":"superseded memory not found"}));
        };
        let concepts = string_list(prior.get("concepts"))?
            .iter()
            .map(|s| s.to_lowercase())
            .collect::<HashSet<_>>();
        let now = Utc::now().timestamp_millis();
        let mut count = 0;
        if concepts.len() >= 2 {
            for (key, row) in &index.rows {
                if key.as_ref() != id
                    && key.starts_with("mem_")
                    && row["project"] == prior["project"]
                    && row["agentId"] == prior["agentId"]
                    && visible(row, args, now)
                    && string_list(row.get("concepts"))?
                        .iter()
                        .filter(|s| concepts.contains(&s.to_lowercase()))
                        .take(2)
                        .count()
                        == 2
                {
                    count += 1;
                }
            }
        }
        // The native graph is derived from live records and has no stale postings to flag.
        return Ok(
            json!({"success":true,"graphDeferred":false,"graphTruncated":false,"flagged":{"nodes":0,"edges":0,"siblingMemories":count},"total":count}),
        );
    }
    fields(args, &["memoryId", "newContent", "newTitle", "newType"])?;
    let id = nonempty(args, "memoryId").ok_or("memoryId required")?;
    let mut index = store.edit_memories(c).await?;
    let Some(row) = index.rows.get(id).filter(|_| id.starts_with("mem_")) else {
        return Ok(json!({"success":false,"code":"not_found","error":"memory not found"}));
    };
    if row["isLatest"] == false {
        return Ok(
            json!({"success":false,"code":"not_latest","error":"memory is not the latest version"}),
        );
    }
    if !visible(row, args, Utc::now().timestamp_millis()) {
        return Err("memory not found");
    }
    let mut old = index.full(row).into_owned();
    let kind = args.get("newType").unwrap_or(&old["type"]);
    if kind
        .as_str()
        .is_none_or(|v| v.trim().is_empty() || v.trim() != v)
    {
        return Err("invalid type");
    }
    let mut next = super::record(&json!({"type":kind,"content":args["newContent"]}))?;
    if let Some(title) = args.get("newTitle") {
        if title
            .as_str()
            .is_none_or(|s| s.trim().is_empty() || s.len() > 4096)
        {
            return Err("invalid title");
        }
        next["title"] = title.clone();
    } else {
        let content = old["content"].as_str().unwrap_or_default();
        // Recognize older generated titles capped at 80 scalars or UTF-8 bytes.
        let mut end = content.len().min(80);
        while !content.is_char_boundary(end) {
            end -= 1;
        }
        if old["title"] != crate::recall::prefix(content, 80, false)
            && old["title"] != content.chars().take(80).collect::<String>()
            && old["title"] != content[..end]
        {
            next["title"] = old["title"].clone();
        }
    }
    if ["type", "title", "content"]
        .iter()
        .all(|k| next[k] == old[k])
    {
        return Ok(json!({"success":false,"error":"nothing changed","code":"unchanged"}));
    }
    let mut evolved = old.clone();
    for key in ["id", "title", "type", "content", "createdAt", "updatedAt"] {
        evolved[key] = next[key].take();
    }
    if evolved["type"] != "workflow" {
        evolved.as_object_mut().unwrap().remove("metadata");
    }
    evolved["parentId"] = json!(id);
    evolved["supersedes"]
        .as_array_mut()
        .ok_or("invalid supersedes")?
        .insert(0, json!(id));
    evolved["version"] = json!(old["version"]
        .as_u64()
        .and_then(|n| n.checked_add(1))
        .ok_or("invalid version")?);
    let mut intent = old.clone();
    intent["pendingVersion"] = evolved["id"].clone();
    index.interrupted = Some((
        id.to_owned(),
        Some(evolved["id"].as_str().unwrap().to_owned()),
    ));
    persist(c, &intent).await?;
    persist(c, &evolved).await?;
    old["isLatest"] = json!(false);
    old["updatedAt"] = evolved["createdAt"].clone();
    persist(c, &old).await?;
    index.interrupted = None;
    index.insert(old);
    index.insert(evolved.clone());
    drop(index);
    log_audit(c, "evolve", id).await;
    Ok(json!({"success":true,"previousId":id,"memory":evolved}))
}
