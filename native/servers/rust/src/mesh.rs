use crate::{
    archive::{state, validate},
    memory::{log_audit, nonempty, page_number, string_list, visible, Reply, SCOPE},
    records::{fields, id, iso, strings},
    team::unsafe_to_share,
    Store,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use chrono::{DateTime, Utc};
use iii_sdk::{protocol::TriggerRequest, IIIClient};
use ring::digest::{digest, SHA256};
use serde_json::{json, Value};
use std::{collections::HashSet, env};

const MAX: usize = 1_048_576;
const COLLECTIONS: [&str; 2] = ["memories", "actions"];

// Mesh peers still hold copies after a local deletion. Record only a digest,
// before deleting, so further pulls cannot restore the forgotten row.
const FORGOTTEN: &str = "mem:native:mesh-forgotten";

fn marker(id: &str) -> String {
    digest(&SHA256, id.as_bytes())
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

pub(crate) async fn suppress(c: &IIIClient, row: &Value) -> Result<(), &'static str> {
    if nonempty(row, "project").is_some()
        && row.get("agentId").is_none()
        && row.get("sessionId").is_none()
    {
        let key = marker(nonempty(row, "id").ok_or("invalid memory id")?);
        state(c, "set", json!({"scope":FORGOTTEN,"key":key,"value":true})).await?;
    }
    Ok(())
}

fn setting(name: &str) -> Result<String, &'static str> {
    env::var(name)
        .ok()
        .filter(|s| {
            !s.trim().is_empty()
                && s.trim() == s
                && s.len() <= 4096
                && !s.contains(char::is_control)
        })
        .ok_or("mesh disabled")
}

fn selected(raw: Option<&Value>) -> Result<Vec<&'static str>, &'static str> {
    if raw.is_none() {
        return Ok(COLLECTIONS.to_vec());
    }
    let requested = string_list(raw)?;
    let scopes: Vec<_> = COLLECTIONS
        .into_iter()
        .filter(|s| requested.contains(s))
        .collect();
    if scopes.is_empty() || scopes.len() != requested.len() {
        return Err("unsupported mesh collection");
    }
    Ok(scopes)
}

fn date(row: &Value, k: &str) -> Result<i64, &'static str> {
    DateTime::parse_from_rfc3339(nonempty(row, k).ok_or("timestamp required")?)
        .map(|d| d.timestamp_millis())
        .map_err(|_| "invalid timestamp")
}

fn shared(row: &Value, project: &str) -> bool {
    row["project"] == project
        && row.get("agentId").is_none()
        && row.get("sessionId").is_none()
        && !unsafe_to_share(row)
}

fn standalone(action: &Value) -> bool {
    ["parentId", "assignedTo", "metadata", "crystallizedInto"]
        .iter()
        .all(|k| action.get(k).is_none())
        && action["status"] != "active"
        && nonempty(action, "title").is_some()
}

async fn export(c: &IIIClient, store: &Store, args: &Value, project: &str) -> Reply {
    fields(
        args,
        &["project", "collections", "limit", "since", "cursor"],
    )?;
    strings(args, &["project", "collections", "cursor", "since"])?;
    if args.get("project").is_some_and(|v| v != project) {
        return Err("mesh project mismatch");
    }
    let scopes = selected(args.get("collections"))?;
    let since = if args.get("since").is_some() {
        date(args, "since")?
    } else {
        0
    };
    let paged = args.get("cursor").is_some() || args.get("limit").is_some();
    let max = if paged {
        page_number(args, "limit", 500)?.min(5000)
    } else {
        usize::MAX
    };
    if max == 0 {
        return Err("invalid limit");
    }
    let mut start = 0;
    let mut after = String::new();
    if let Some(raw) = nonempty(args, "cursor") {
        let pos: Value = URL_SAFE_NO_PAD
            .decode(raw)
            .ok()
            .and_then(|s| serde_json::from_slice(&s).ok())
            .ok_or("invalid_cursor")?;
        fields(&pos, &["c", "after"])?;
        start = pos["c"]
            .as_u64()
            .filter(|n| *n < scopes.len() as u64)
            .ok_or("invalid_cursor")? as usize;
        if let Some(key) = pos.get("after") {
            after = key.as_str().ok_or("invalid_cursor")?.to_owned();
        }
    }
    let mut out = json!({});
    for name in &scopes {
        out[name] = json!([]);
    }
    let mut count = 0;
    let mut bytes = 4096usize;
    let now = Utc::now().timestamp_millis();
    for (i, name) in scopes.iter().enumerate().skip(start) {
        let boundary = after.clone();
        let mut append = |row: &Value| -> Result<bool, &'static str> {
            let size = row.to_string().len() + 1;
            if size > MAX - 4096 {
                return Err("export too large");
            }
            if count >= max || bytes + size > MAX {
                if !paged {
                    return Err("export too large");
                }
                out["nextCursor"] =
                    json!(URL_SAFE_NO_PAD.encode(json!({"c":i,"after":after}).to_string()));
                return Ok(false);
            }
            after = nonempty(row, "id").ok_or("invalid record id")?.to_owned();
            out[name].as_array_mut().unwrap().push(row.clone());
            count += 1;
            bytes += size;
            Ok(true)
        };
        if *name == "memories" {
            let index = store.memories.read().await;
            let mut ids = index
                .rows
                .iter()
                .filter_map(|(k, row)| {
                    (row["project"] == project
                        && row.get("sessionId").is_none()
                        && row.get("agentId").is_none()
                        && visible(row, args, now))
                    .then_some(k)
                })
                .collect::<Vec<_>>();
            ids.sort_unstable();
            for k in ids {
                let row = &index.rows[k];
                if k.as_str() <= boundary.as_str()
                    || date(row, "updatedAt")? <= since
                    || !shared(row, project)
                {
                    continue;
                }
                if !append(&index.full(row))? {
                    return Ok(out);
                }
            }
        } else {
            let actions = store.action_rows(c).await?;
            for (key, row) in &actions.data {
                let a = &row["action"];
                if key.as_str() <= boundary.as_str()
                    || row.get("lease").is_some()
                    || row["edges"].as_array().is_none_or(|e| !e.is_empty())
                    || !standalone(a)
                    || !shared(a, project)
                    || date(a, "updatedAt")? <= since
                {
                    continue;
                }
                if !append(a)? {
                    return Ok(out);
                }
            }
        }
        after.clear();
    }
    Ok(out)
}

async fn receive(c: &IIIClient, store: &Store, args: &Value, project: &str) -> Reply {
    fields(args, &COLLECTIONS)?;
    if args.to_string().len() > MAX
        || args
            .as_object()
            .is_none_or(|m| m.is_empty() || m.values().any(|v| !v.is_array()))
    {
        return Err("invalid mesh payload");
    }
    let mut actions = store.action_rows(c).await?;
    let h = store.sessions.read().await;
    let mut index = store.memories.write().await;
    let source = args.get("memories").cloned().unwrap_or_else(|| json!([]));
    let archive = json!({"version":"native-v1","memories":source,"sessions":[],"observations":{},"summaries":[]});
    validate(&archive, &h, &index)?;
    drop(h);
    let mut writes = Vec::new();
    let mut changes = Vec::new();
    let mut seen = HashSet::new();
    let now = Utc::now().timestamp_millis();
    for row in args["memories"].as_array().into_iter().flatten() {
        let key = nonempty(row, "id").ok_or("invalid memory")?;
        let updated = date(row, "updatedAt")?;
        if !shared(row, project)
            || !visible(row, args, now)
            || row["isLatest"] != true
            || updated < date(row, "createdAt")?
        {
            return Err("invalid memory or scope");
        }
        if let Some(old) = index.rows.get(key) {
            if !shared(old, project)
                || !visible(old, args, now)
                || old["forgetAfter"] != row["forgetAfter"]
            {
                return Err("memory scope mismatch");
            }
            if date(old, "updatedAt")? >= updated {
                continue;
            }
        } else if !state(c, "get", json!({"scope":FORGOTTEN,"key":marker(key)}))
            .await?
            .is_null()
        {
            continue;
        }
        writes.push(row);
    }
    for a in args["actions"].as_array().into_iter().flatten() {
        fields(
            a,
            &[
                "id",
                "status",
                "priority",
                "project",
                "title",
                "description",
                "createdBy",
                "createdAt",
                "updatedAt",
                "result",
                "tags",
                "sourceMemoryIds",
                "sourceObservationIds",
            ],
        )?;
        let key = nonempty(a, "id")
            .filter(|s| {
                s.starts_with("act_")
                    && s.len() > 4
                    && s.len() <= 512
                    && *s == a["id"]
                    && !s.contains(char::is_control)
            })
            .ok_or("invalid action id")?;
        let updated = date(a, "updatedAt")?;
        if !shared(a, project)
            || !seen.insert(key)
            || !standalone(a)
            || updated < date(a, "createdAt")?
            || nonempty(a, "createdBy").is_none()
            || !matches!(
                a["status"].as_str(),
                Some("pending" | "done" | "blocked" | "cancelled")
            )
            || a["priority"]
                .as_i64()
                .is_none_or(|n| !(1..=10).contains(&n))
        {
            return Err("invalid action or scope");
        }
        crate::actions::patch(&mut json!({}), a, "")?;
        for k in ["tags", "sourceObservationIds", "sourceMemoryIds"] {
            if !a[k].is_array() {
                return Err("invalid action list");
            }
        }
        if let Some(old) = actions.data.get(key) {
            if old.get("lease").is_some()
                || old["edges"].as_array().is_none_or(|e| !e.is_empty())
                || !standalone(&old["action"])
                || !shared(&old["action"], project)
                || old["action"]["createdBy"] != a["createdBy"]
            {
                return Err("action scope mismatch");
            }
            if date(&old["action"], "updatedAt")? >= updated {
                continue;
            }
        }
        changes.push(json!({"id":key,"action":a,"edges":[]}));
    }
    let count = writes.len() + changes.len();
    for row in writes {
        state(c, "set", json!({"scope":SCOPE,"key":row["id"],"value":row})).await?;
        index.insert(row.clone());
    }
    for row in changes {
        actions.set(c, row).await?;
    }
    drop(index);
    drop(actions);
    log_audit(c, "mesh_sync", "receive").await;
    Ok(json!({"success":true,"accepted":count}))
}

async fn exchange(
    c: &IIIClient,
    store: &Store,
    peer: &Value,
    direction: &str,
    project: &str,
    counters: &mut Value,
) -> Result<(), &'static str> {
    let origin = setting("AGENTMEMORY_NATIVE_MESH_ORIGIN")?;
    if peer["url"] != origin || peer["syncFilter"]["project"] != project {
        return Err("peer no longer approved");
    }
    let scopes = selected(peer.get("sharedScopes"))?;
    for way in ["push", "pull"] {
        if direction != "both" && direction != way {
            continue;
        }
        let mut local = json!({"collections":scopes.join(","),"limit":100});
        let mut seen = HashSet::new();
        loop {
            let mut req =
                json!({"origin":origin,"project":project,"scopes":scopes,"direction":way});
            let mut cursor = None;
            if way == "push" {
                let mut page = export(c, store, &local, project).await?;
                cursor = page.as_object_mut().unwrap().remove("nextCursor");
                req["data"] = page;
            } else if let Some(token) = local.get("cursor") {
                req["cursor"] = token.clone();
            }
            let mut reply = c
                .trigger(TriggerRequest::new("mesh::exchange", req))
                .await
                .map_err(|_| "mesh transport unavailable")?;
            if reply.get("error").is_some() {
                return Err("mesh exchange failed");
            }
            let (name, n) = if way == "push" {
                (
                    "pushed",
                    reply["accepted"].as_u64().ok_or("invalid push response")?,
                )
            } else {
                cursor = reply
                    .as_object_mut()
                    .ok_or("invalid peer page")?
                    .remove("nextCursor");
                fields(&reply, &scopes)?;
                (
                    "pulled",
                    receive(c, store, &reply, project).await?["accepted"]
                        .as_u64()
                        .unwrap(),
                )
            };
            counters[name] = json!(counters[name]
                .as_u64()
                .unwrap()
                .checked_add(n)
                .ok_or("invalid count")?);
            let Some(token) = cursor else {
                break;
            };
            let key = token
                .as_str()
                .filter(|s| !s.is_empty() && s.len() <= 4096)
                .ok_or("invalid cursor")?;
            if !seen.insert(key.to_owned()) || seen.len() >= 1000 {
                return Err("peer cursor not advancing");
            }
            local["cursor"] = token;
        }
    }
    Ok(())
}

pub async fn execute(c: &IIIClient, store: &Store, op: &str, args: &Value) -> Reply {
    let project = setting("AGENTMEMORY_NATIVE_MESH_PROJECT")?;
    if op == "mesh/export" {
        return export(c, store, args, &project).await;
    }
    if op == "mesh/receive" {
        return receive(c, store, args, &project).await;
    }
    let mut peers = store.mesh.lock(c).await?;
    let origin = setting("AGENTMEMORY_NATIVE_MESH_ORIGIN")?;
    let known = peers
        .data
        .values()
        .find(|p| p["url"] == origin && p["syncFilter"]["project"] == project);
    if op == "mesh-list" {
        fields(args, &[])?;
        return Ok(json!({"success":true,"peers":known.into_iter().collect::<Vec<_>>()}));
    }
    if op == "mesh-register" {
        fields(args, &["name", "url", "sharedScopes", "syncFilter"])?;
        strings(args, &["name", "url"])?;
        let name = nonempty(args, "name").ok_or("name required")?;
        if args["url"] != origin
            || !(origin.starts_with("https://") || origin.starts_with("http://127.0.0.1:"))
            || origin.split_once("://").is_none_or(|(_, host)| {
                host.is_empty() || host.contains(['/', '?', '#', '@', '\\'])
            })
            || unsafe_to_share(&args["name"])
        {
            return Err("unapproved peer");
        }
        if known.is_some() {
            return Err("peer already registered");
        }
        if let Some(filter) = args.get("syncFilter") {
            fields(filter, &["project"])?;
            if filter["project"] != project {
                return Err("unapproved project");
            }
        }
        if args.get("sharedScopes").is_some_and(|v| !v.is_array()) {
            return Err("sharedScopes array required");
        }
        let scopes = selected(args.get("sharedScopes"))?;
        let peer = json!({"id":id("peer"),"name":name,"url":origin,"syncFilter":{"project":project},"sharedScopes":scopes,"status":"disconnected"});
        peers.set(c, peer.clone()).await?;
        log_audit(c, "mesh_sync", peer["id"].as_str().unwrap()).await;
        return Ok(json!({"success":true,"peer":peer}));
    }
    fields(args, &["peerId", "direction"])?;
    strings(args, &["peerId", "direction"])?;
    let direction = nonempty(args, "direction").unwrap_or("both");
    if !matches!(direction, "push" | "pull" | "both") {
        return Err("invalid direction");
    }
    if args
        .get("peerId")
        .is_some_and(|key| known.is_none_or(|peer| *key != peer["id"]))
    {
        return Ok(json!({"success":false,"error":"peer not found"}));
    }
    let Some(mut peer) = known.cloned() else {
        return Ok(json!({"success":true,"results":[]}));
    };
    let mut result =
        json!({"peerId":peer["id"],"peerName":peer["name"],"pushed":0,"pulled":0,"errors":[]});
    match exchange(c, store, &peer, direction, &project, &mut result).await {
        Ok(()) => {
            peer["status"] = json!("connected");
            peer["lastSyncAt"] = json!(iso(Utc::now()));
        }
        Err(e) => {
            peer["status"] = json!("error");
            result["errors"] = json!([e]);
        }
    }
    peers.set(c, peer).await?;
    log_audit(c, "mesh_sync", result["peerId"].as_str().unwrap()).await;
    Ok(json!({"success":true,"results":[result]}))
}
