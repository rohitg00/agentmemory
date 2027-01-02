#[path = "archive_files.rs"]
mod files;
#[path = "archive_graphify.rs"]
mod graphify;
#[path = "archive_replay.rs"]
mod replay;
use crate::{
    memory::{log_audit, nonempty, page_number, string_list, Index, Reply, SCOPE},
    records::{fields, iso, strings},
    sessions::History,
    Store,
};
use chrono::{DateTime, Utc};
use iii_sdk::{protocol::TriggerRequest, IIIClient};
use ring::digest::{digest, SHA256};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Arc,
};

const SNAPSHOTS: &str = "mem:native:snapshots";
const BLOBS: &str = "mem:native:snapshot-data";
const OBS: &str = "mem:native:observations";
const SESSIONS: &str = "mem:native:sessions";
const MAX_BYTES: usize = 1_048_576;

// These archives only cover the native search corpus. A bundled server must
// never accept one as a complete export for a destructive replacement.
const VERSION: &str = "native-v1";

pub(crate) async fn state(c: &IIIClient, op: &str, payload: Value) -> Reply {
    c.trigger(TriggerRequest::new(format!("state::{op}"), payload))
        .await
        .map_err(|_| "storage unavailable")
}

fn export(history: &History, index: &Index, args: &Value) -> Reply {
    fields(
        args,
        &[
            "collections",
            "maxSessions",
            "offset",
            "collectionLimit",
            "collectionOffset",
        ],
    )?;
    let selection = string_list(args.get("collections"))?;
    if args.get("collections").is_some()
        && (selection.is_empty()
            || selection
                .iter()
                .any(|s| !matches!(*s, "memories" | "sessions" | "summaries")))
    {
        return Err("unsupported archive collection");
    }
    let selected = |name| selection.is_empty() || selection.contains(&name);
    let max = page_number(args, "maxSessions", usize::MAX)?;
    let limit = page_number(args, "collectionLimit", usize::MAX)?;
    let skip = page_number(args, "offset", 0)?;
    let offset = page_number(args, "collectionOffset", 0)?;
    if max == 0 || limit == 0 {
        return Err("positive page size required");
    }
    let max = if args.get("maxSessions").is_some() {
        max.min(1000)
    } else {
        max
    };
    let mut ids: Vec<_> = index
        .rows
        .iter()
        .filter_map(|(id, row)| row.get("sessionId").is_none().then_some(id))
        .collect();
    ids.sort_unstable();
    let mut budget = MAX_BYTES;
    let mut charge = |row: &Value| -> Result<(), &'static str> {
        budget = budget
            .checked_sub(row.to_string().len())
            .ok_or("export too large")?;
        Ok(())
    };
    let mut memories = vec![];
    if selected("memories") {
        for id in ids.iter().skip(offset).take(limit) {
            let row = index.full(&index.rows[*id]);
            charge(&row)?;
            memories.push(row);
        }
    }
    let mut sessions = vec![];
    let mut observations = BTreeMap::<&str, Vec<Value>>::new();
    if selected("sessions") {
        let mut keys: Vec<_> = history.sessions.keys().collect();
        keys.sort_unstable();
        for key in keys.into_iter().skip(skip).take(max) {
            let row = &history.sessions[key];
            charge(row)?;
            let mut public = row.clone();
            public.as_object_mut().unwrap().remove("commitShas");
            sessions.push(public);
            observations.insert(key, vec![]);
        }
        for (id, row) in &history.observations {
            if let Some(group) = nonempty(row, "sessionId").and_then(|s| observations.get_mut(s)) {
                charge(row)?;
                let mut out = row.as_ref().clone();
                if let Some(cwd) = history.file_cwd(id) {
                    out["fileCwd"] = json!(cwd)
                }
                group.push(out);
            }
        }
        for group in observations.values_mut() {
            group.sort_unstable_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()))
        }
    }
    let mut data = json!({"version":VERSION,"exportedAt":iso(Utc::now()),"memories":memories,"sessions":sessions,"observations":observations,"summaries":[]});
    if !selection.is_empty() || args.get("collectionLimit").is_some() || offset > 0 {
        let mut page = json!({"offset":offset,"totals":{"memories":ids.len(),"summaries":0},"hasMore":selected("memories") && offset.saturating_add(limit)<ids.len()});
        if args.get("collectionLimit").is_some() {
            page["limit"] = json!(limit)
        }
        if !selection.is_empty() {
            page["collections"] = json!(selection)
        }
        data["collectionPagination"] = page;
    }
    if args.get("maxSessions").is_some() || skip > 0 {
        data["pagination"] = json!({"offset":skip,"limit":max.min(1_000_000_000),"total":history.len(),"hasMore":skip.saturating_add(max)<history.len()});
    }
    if data.to_string().len() > MAX_BYTES {
        return Err("export too large");
    }
    Ok(data)
}

fn hash(text: &str) -> String {
    digest(&SHA256, text.as_bytes())
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

async fn snapshot(c: &IIIClient, h: &History, index: &Index, message: Option<&str>) -> Reply {
    let data = export(h, index, &json!({}))?;
    validate(&data, h, index)?;
    let stamp = nonempty(&data, "exportedAt").unwrap();
    let text = data.to_string();
    let key = hash(&text);
    let meta = json!({"id":format!("snap_{key}"),"commitHash":key,"createdAt":stamp,"message":message.map(str::to_owned).unwrap_or_else(||format!("Snapshot {stamp}")),
        "storage":"native","stats":{"sessions":h.len(),"observations":h.observations.len(),"memories":data["memories"].as_array().unwrap().len(),"graphNodes":0}});
    state(
        c,
        "set",
        json!({"scope":BLOBS,"key":key,"value":{"text":text}}),
    )
    .await?;
    state(c, "set", json!({"scope":SNAPSHOTS,"key":key,"value":meta})).await?;
    log_audit(c, "snapshot", &key).await;
    Ok(meta)
}

fn same_owner(row: &Value, other: &Value) -> bool {
    [
        "project",
        "agentId",
        "sessionId",
        "captureProject",
        "repositoryId",
    ]
    .iter()
    .all(|k| row[*k] == other[*k])
}

fn check_id<'a>(row: &'a Value, prefix: &str) -> Result<&'a str, &'static str> {
    let id = row["id"].as_str().ok_or("invalid record id")?;
    if id.len() > 512
        || id.trim() != id
        || id.len() <= prefix.len()
        || !id.starts_with(prefix)
        || id.contains(char::is_control)
    {
        return Err("invalid record id");
    }
    Ok(id)
}

fn date(row: &Value, key: &str) -> Result<i64, &'static str> {
    DateTime::parse_from_rfc3339(row[key].as_str().unwrap_or_default())
        .map(|ts| ts.timestamp_millis())
        .map_err(|_| "invalid timestamp")
}

pub(crate) fn validate(data: &Value, h: &History, index: &Index) -> Result<(), &'static str> {
    fields(
        data,
        &[
            "version",
            "exportedAt",
            "memories",
            "sessions",
            "observations",
            "summaries",
            "pagination",
            "collectionPagination",
        ],
    )?;
    if data["version"] != VERSION
        || !data["summaries"].as_array().is_some_and(Vec::is_empty)
        || data.to_string().len() > MAX_BYTES
    {
        return Err("expected a native-v1 archive");
    }
    let memories = data["memories"]
        .as_array()
        .ok_or("memories must be an array")?;
    let mut ids = BTreeSet::new();
    for row in memories {
        let id = check_id(row, "mem_")?;
        if !ids.insert(id) || index.rows.get(id).is_some_and(|r| !same_owner(row, r)) {
            return Err("duplicate id or conflicting scope");
        }
        fields(
            row,
            &[
                "id",
                "project",
                "agentId",
                "content",
                "title",
                "type",
                "strength",
                "version",
                "isLatest",
                "createdAt",
                "updatedAt",
                "lastAccessedAt",
                "lastDecayedAt",
                "origin",
                "concepts",
                "files",
                "sourceObservationIds",
                "supersedes",
                "sessionIds",
                "forgetAfter",
                "relatedIds",
                "tier",
                "parentId",
                "metadata",
            ],
        )?;
        strings(row, &["project", "agentId", "parentId"])?;
        if let Some(meta) = row.get("metadata") {
            fields(meta, &["flowCompressed", "actionCount", "actionIds"])?;
            let list = meta["actionIds"]
                .as_array()
                .ok_or("invalid flow metadata")?;
            if row["type"] != "workflow"
                || meta["flowCompressed"] != true
                || meta["actionCount"] != list.len()
                || !(1..=128).contains(&list.len())
                || !list.iter().all(|id| {
                    id.as_str()
                        .is_some_and(|s| s.starts_with("act_") && s.len() <= 512)
                })
            {
                return Err("invalid flow metadata");
            }
        }
        if row.get("parentId").is_some_and(|v| {
            v.as_str().is_none_or(|p| {
                !p.starts_with("mem_") || p.len() <= 4 || p.len() > 512 || p == id || p != p.trim()
            })
        }) {
            return Err("invalid parentId");
        }
        if row
            .get("tier")
            .is_some_and(|v| !matches!(v.as_str(), Some("episodic" | "semantic" | "procedural")))
        {
            return Err("invalid memory tier");
        }
        if row["content"]
            .as_str()
            .is_none_or(|s| s.trim().is_empty() || s.len() > 65536)
            || !matches!(
                row["type"].as_str(),
                Some("fact" | "preference" | "bug" | "architecture" | "workflow" | "pattern")
            )
            || !row["strength"].is_number()
            || !row["isLatest"].is_boolean()
        {
            return Err("invalid memory");
        }
        date(row, "createdAt")?;
        for key in ["forgetAfter", "lastAccessedAt", "lastDecayedAt"] {
            if row.get(key).is_some() {
                date(row, key)?;
            }
        }
        for key in [
            "files",
            "concepts",
            "sourceObservationIds",
            "supersedes",
            "sessionIds",
            "relatedIds",
        ] {
            if key == "relatedIds" && row.get(key).is_none() {
                continue;
            }
            if !row[key]
                .as_array()
                .is_some_and(|list| list.iter().all(Value::is_string))
            {
                return Err("invalid memory list");
            }
        }
    }
    let mut owners = BTreeMap::new();
    for s in data["sessions"]
        .as_array()
        .ok_or("sessions must be an array")?
    {
        let id = check_id(s, "")?;
        fields(
            s,
            &[
                "id",
                "project",
                "agentId",
                "cwd",
                "repositoryId",
                "startedAt",
                "firstStartedAt",
                "endedAt",
                "status",
                "observationCount",
            ],
        )?;
        strings(s, &["project", "agentId", "cwd", "repositoryId"])?;
        date(s, "startedAt")?;
        if nonempty(s, "project").is_none()
            || nonempty(s, "cwd").is_none()
            || !matches!(s["status"].as_str(), Some("active" | "completed"))
            || owners.insert(id, s).is_some()
            || h.get(id).is_some_and(|r| !same_owner(s, r))
        {
            return Err("invalid or conflicting session");
        }
    }
    for (key, group) in data["observations"]
        .as_object()
        .ok_or("invalid observations")?
    {
        let owner = owners.get(key.as_str()).ok_or("missing session")?;
        for row in group.as_array().ok_or("invalid observation group")? {
            let id = check_id(row, "obs_")?;
            fields(
                row,
                &[
                    "id",
                    "sessionId",
                    "timestamp",
                    "type",
                    "captureProject",
                    "title",
                    "narrative",
                    "facts",
                    "files",
                    "concepts",
                    "importance",
                    "agentId",
                    "fileCwd",
                ],
            )?;
            if !ids.insert(id)
                || row["sessionId"] != *key
                || row["captureProject"] != owner["project"]
                || row["agentId"] != owner["agentId"]
                || index.rows.get(id).is_some_and(|r| !same_owner(row, r))
            {
                return Err("invalid observation owner");
            }
            date(row, "timestamp")?;
            strings(row, &["fileCwd", "agentId"])?;
            if !row["title"].is_string()
                || !row["files"].is_array()
                || !row["narrative"].is_string()
            {
                return Err("invalid observation");
            }
        }
    }
    Ok(())
}

// A public child may have arrived by mesh, including when restored later
// from a snapshot. Its links cannot retire a protected local record.
fn can_retire(child: &Value, parent: &Value) -> bool {
    same_owner(child, parent)
        && child["project"].as_str().is_none_or(|project| {
            crate::mesh::shared(parent, project) || !crate::mesh::shared(child, project)
        })
}

fn ancestors(child: &Value) -> impl Iterator<Item = &str> {
    child
        .get("parentId")
        .into_iter()
        .chain(child["supersedes"].as_array().into_iter().flatten())
        .filter_map(Value::as_str)
        .filter(|id| child["id"] != *id)
}

// Commit the child first. A crash between state writes leaves a recoverable
// marker on the child, never a retired parent with no replacement.
pub(crate) async fn save_import(
    c: &IIIClient,
    index: &mut Index,
    row: Value,
) -> Result<(), &'static str> {
    let retire = ancestors(&row)
        .filter(|id| {
            index
                .rows
                .get(*id)
                .is_some_and(|old| old["isLatest"] != false && can_retire(&row, old))
        })
        .collect::<BTreeSet<_>>();
    if !retire.is_empty() {
        index.interrupted = Some((row["id"].as_str().unwrap().to_owned(), None));
        let mut pending = row.clone();
        pending["pendingImport"] = json!(true);
        state(
            c,
            "set",
            json!({"scope":SCOPE,"key":row["id"],"value":pending}),
        )
        .await?;
        for id in retire {
            let mut old = index.full(&index.rows[id]).into_owned();
            old["isLatest"] = json!(false);
            state(c, "set", json!({"scope":SCOPE,"key":id,"value":old})).await?;
            index.insert(old);
        }
    }
    state(c, "set", json!({"scope":SCOPE,"key":row["id"],"value":row})).await?;
    index.insert(row);
    index.interrupted = None;
    Ok(())
}

pub(crate) async fn import_memories<'a>(
    c: &IIIClient,
    index: &mut Index,
    incoming: impl Iterator<Item = &'a Value> + Clone,
    strategy: &str,
) -> Result<usize, &'static str> {
    // Only a stored or successfully accepted descendant can retire an incoming
    // head. A skipped row must not affect other records in the same archive.
    let heads: BTreeMap<_, _> = incoming
        .clone()
        .filter(|row| row["isLatest"] == true)
        .map(|row| (row["id"].as_str().unwrap(), row))
        .collect();
    let mut retired = BTreeSet::new();
    let note = |child: &Value, retired: &mut BTreeSet<String>| {
        for id in ancestors(child) {
            if heads
                .get(id)
                .is_some_and(|parent| can_retire(child, parent))
            {
                retired.insert(id.to_owned());
            }
        }
    };
    if !heads.is_empty() {
        for child in index.rows.values() {
            note(child, &mut retired);
        }
    }
    let mut memories = 0;
    // If the archive also carries the old row as history, commit the new
    // version before applying the explicit isLatest=false update.
    let current = incoming.clone().filter(|row| row["isLatest"] == true);
    for row in current.chain(incoming.filter(|row| row["isLatest"] == false)) {
        let id = row["id"].as_str().unwrap();
        if index.rows.get(id).is_some_and(|r| {
            strategy == "skip"
                || (r["isLatest"] == false && row["isLatest"] == true)
                || (!retired.contains(id) && index.full(r).as_ref() == row)
        }) {
            continue;
        }
        let mut saved = row.clone();
        if retired.contains(id) {
            saved["isLatest"] = json!(false);
        }
        save_import(c, index, saved).await?;
        note(row, &mut retired);
        memories += 1;
    }
    Ok(memories)
}

async fn import(c: &IIIClient, store: &Store, data: &Value, strategy: &str) -> Reply {
    if !matches!(strategy, "merge" | "skip") {
        return Err("native import supports merge and skip only");
    }
    let mut h = store.sessions.write().await;
    let mut index = store.edit_memories(c).await?;
    validate(data, &h, &index)?;
    let mut skipped = 0;
    let mut sessions = 0;
    let mut observations = 0;
    // Never reopen or rewind a live session when importing an older archive.
    for row in data["sessions"].as_array().unwrap() {
        let id = row["id"].as_str().unwrap();
        if h.get(id).is_some() {
            skipped += 1;
            continue;
        }
        let mut saved = row.clone();
        saved["observationCount"] = json!(0);
        state(c, "set", json!({"scope":SESSIONS,"key":id,"value":saved})).await?;
        h.sessions.insert(id.to_owned(), saved);
        sessions += 1;
    }
    for (sid, rows) in data["observations"].as_object().unwrap() {
        for row in rows.as_array().unwrap() {
            let id = row["id"].as_str().unwrap();
            if h.observations.contains_key(id) {
                skipped += 1;
                continue;
            }
            state(c, "set", json!({"scope":OBS,"key":id,"value":row})).await?;
            let mut public = row.clone();
            if let Some(cwd) = public.as_object_mut().unwrap().remove("fileCwd") {
                h.file_cwds
                    .insert(id.to_owned(), cwd.as_str().unwrap().to_owned());
            }
            let public = Arc::new(public);
            h.observations.insert(id.to_owned(), public.clone());
            index.insert_shared(public);
            let count = &mut h.sessions.get_mut(sid).unwrap()["observationCount"];
            *count = json!(count.as_u64().unwrap_or(0) + 1);
            observations += 1;
        }
    }
    let incoming = data["memories"].as_array().unwrap();
    let memories = import_memories(c, &mut index, incoming.iter(), strategy).await?;
    skipped += incoming.len() - memories;
    drop(index);
    drop(h);
    log_audit(c, "import", VERSION).await;
    Ok(
        json!({"success":true,"strategy":strategy,"memories":memories,"observations":observations,"sessions":sessions,"summaries":0,"skipped":skipped,"sourceTruncated":0,"sourceOmitted":0}),
    )
}

fn filtered(index: &Index, args: &Value) -> Result<Vec<String>, &'static str> {
    fields(
        args,
        &[
            "type",
            "dateFrom",
            "dateTo",
            "qualityBelow",
            "project",
            "reason",
            "dryRun",
        ],
    )?;
    strings(args, &["project", "reason"])?;
    let types = string_list(args.get("type"))?;
    if args.get("type").is_some()
        && (!args["type"].is_array()
            || types.is_empty()
            || types.iter().any(|t| t.trim().is_empty() || t.trim() != *t))
    {
        return Err("invalid types");
    }
    let from = args
        .get("dateFrom")
        .map(|_| date(args, "dateFrom"))
        .transpose()?;
    let to = args
        .get("dateTo")
        .map(|_| date(args, "dateTo"))
        .transpose()?;
    let quality = args
        .get("qualityBelow")
        .map(|v| v.as_f64().ok_or("invalid qualityBelow"))
        .transpose()?;
    if args.get("dryRun").is_some_and(|v| !v.is_boolean()) {
        return Err("invalid dryRun");
    }
    if types.is_empty()
        && from.is_none()
        && to.is_none()
        && args.get("project").is_none()
        && quality.is_none()
    {
        return Err("at least one filter is required");
    }
    let mut ids = vec![];
    for (id, row) in &index.rows {
        if row.get("sessionId").is_some()
            || args.get("project").is_some_and(|p| row["project"] != *p)
            || (!types.is_empty() && !types.contains(&row["type"].as_str().unwrap_or_default()))
            || quality.is_some_and(|n| row["strength"].as_f64().is_none_or(|s| s >= n))
        {
            continue;
        }
        let ts = date(row, "createdAt")?;
        if from.is_some_and(|f| ts < f) || to.is_some_and(|t| ts > t) {
            continue;
        }
        ids.push(id.to_string());
    }
    ids.sort_unstable();
    Ok(ids)
}

async fn governance(c: &IIIClient, store: &Store, op: &str, args: &Value) -> Reply {
    let mut h = store.sessions.write().await;
    let mut index = store.edit_memories(c).await?;
    let ids = if op == "governance/bulk-delete" {
        let ids = filtered(&index, args)?;
        if args["dryRun"] == true {
            return Ok(json!({"success":true,"dryRun":true,"wouldDelete":ids.len(),"ids":ids}));
        }
        ids
    } else {
        fields(args, &["memoryIds", "reason"])?;
        strings(args, &["reason"])?;
        if !(if op == "governance-mcp" {
            args["memoryIds"].is_string()
        } else {
            args["memoryIds"].is_array()
        }) {
            return Err("invalid memoryIds");
        }
        let ids = string_list(args.get("memoryIds"))?;
        if ids.is_empty()
            || ids.iter().any(|id| {
                id.len() > 512
                    || id.trim().is_empty()
                    || id.trim() != *id
                    || id.contains(char::is_control)
            })
        {
            return Err("invalid memoryIds");
        }
        ids.into_iter().map(str::to_owned).collect()
    };
    let mut removed = vec![];
    let mut missing = vec![];
    let mut failed = vec![];
    let mut observations = 0;
    for id in ids.iter().collect::<BTreeSet<_>>() {
        if !index.rows.contains_key(id.as_str()) {
            missing.push(id);
            continue;
        }
        let obs = h.observations.contains_key(id);
        let scope = if obs { OBS } else { SCOPE };
        if (!obs
            && crate::mesh::suppress(c, &index.rows[id.as_str()])
                .await
                .is_err())
            || state(c, "delete", json!({"scope":scope,"key":id}))
                .await
                .is_err()
        {
            failed.push(json!({"id":id,"error":"delete_failed"}));
            continue;
        }
        if let Some(row) = h.observations.remove(id) {
            h.file_cwds.remove(id);
            if let Some(owner) = h
                .sessions
                .get_mut(row["sessionId"].as_str().unwrap_or_default())
            {
                owner["observationCount"] = json!(owner["observationCount"]
                    .as_u64()
                    .unwrap_or(0)
                    .saturating_sub(1));
            }
            observations += 1;
        }
        index.remove(id);
        removed.push(id);
    }
    drop(index);
    drop(h);
    // Facet readers acquire the facet lock before the index lock.
    let mut cleanup = 0;
    for id in removed.iter().chain(missing.iter()) {
        if (id.starts_with("mem_") || id.starts_with("obs_"))
            && crate::facets::cleanup(c, store, id).await.is_err()
        {
            cleanup += 1
        }
    }
    if !removed.is_empty() || !failed.is_empty() {
        let key = format!(
            "{}_{}",
            Utc::now().timestamp_millis(),
            uuid::Uuid::new_v4().simple()
        );
        let event = json!({"id":key,"operation":"delete","target":op,"targetIds":removed,"timestamp":iso(Utc::now()),"reason":args["reason"],"failed":failed.len()});
        if state(
            c,
            "set",
            json!({"scope":"mem:native:audit","key":key,"value":event}),
        )
        .await
        .is_err()
        {
            cleanup += 1
        }
    }
    Ok(
        json!({"success":failed.is_empty(),"deleted":removed.len(),"total":ids.len(),"observationsDeleted":observations,"notFound":missing,"failed":failed.len(),"failures":failed,"cleanupFailed":cleanup}),
    )
}

pub async fn execute(c: &IIIClient, store: &Store, op: &str, args: &Value) -> Reply {
    if op.starts_with("snapshot") && !store.snapshot_enabled {
        return Err("Snapshots not enabled");
    }
    match op {
        "graph/import-graphify"
        | "compress-file"
        | "obsidian/export"
        | "claude-bridge/read"
        | "claude-bridge/sync"
        | "claude-bridge-mcp" => Box::pin(files::execute(c, store, op, args)).await,
        "replay/load" | "replay/sessions" | "replay/import-source" | "replay/import-jsonl" => {
            Box::pin(replay::execute(c, store, op, args)).await
        }
        "export" => {
            let h = store.sessions.read().await;
            let index = store.memories.read().await;
            export(&h, &index, args)
        }
        "import" => {
            fields(
                args,
                &[
                    "exportData",
                    "strategy",
                    "fileImport",
                    "expectedEmbeddingProvider",
                ],
            )?;
            let provider = if store.cuda.is_some() {
                "cuda (384 dims)"
            } else {
                "none"
            };
            if args
                .get("expectedEmbeddingProvider")
                .is_some_and(|v| v != provider)
            {
                return Ok(json!({"success":false,"error":"embedding_provider_changed"}));
            }
            strings(args, &["strategy"])?;
            if args.get("fileImport").is_some_and(|v| !v.is_boolean()) {
                return Err("invalid fileImport");
            }
            if args["fileImport"] == true {
                let mut data = args["exportData"].clone();
                let invalid = "invalid CLI file import";
                if args["strategy"] != "skip"
                    || args.get("expectedEmbeddingProvider").is_none()
                    || data["version"].as_str().is_none_or(|s| {
                        s.strip_prefix("0.9.")
                            .is_none_or(|v| v.parse::<u16>().is_err())
                    })
                    || data["sessions"] != json!([])
                    || data["observations"] != json!({})
                    || data["summaries"] != json!([])
                {
                    return Err(invalid);
                }
                data["version"] = json!(VERSION);
                for row in data["memories"]
                    .as_array_mut()
                    .filter(|v| v.len() <= 50)
                    .ok_or(invalid)?
                {
                    if row["origin"]["channel"] != "import"
                        || row["type"] != "fact"
                        || nonempty(row, "project").is_none()
                        || row["sessionIds"] != json!([])
                        || row.get("supersedes").is_some()
                        || row.get("sourceObservationIds").is_some()
                    {
                        return Err(invalid);
                    }
                    row["sourceObservationIds"] = json!([]);
                    row["supersedes"] = json!([]);
                }
                return import(c, store, &data, "skip").await;
            }
            import(
                c,
                store,
                &args["exportData"],
                nonempty(args, "strategy").unwrap_or("merge"),
            )
            .await
        }
        "snapshots" => {
            fields(args, &[])?;
            let mut list = crate::stored_rows(c, SNAPSHOTS, "commitHash")
                .await
                .map_err(|_| "storage unavailable")?;
            list.sort_unstable_by(|a, b| b["createdAt"].as_str().cmp(&a["createdAt"].as_str()));
            Ok(json!({"snapshots":list}))
        }
        "snapshot/create" => {
            fields(args, &["message"])?;
            strings(args, &["message"])?;
            let h = store.sessions.read().await;
            let index = store.memories.read().await;
            let meta = snapshot(c, &h, &index, nonempty(args, "message")).await?;
            Ok(json!({"success":true,"snapshot":meta}))
        }
        "snapshot/restore" => {
            fields(args, &["commitHash", "mode", "force"])?;
            if args.get("mode").is_some_and(|s| s != "merge")
                || args.get("force").is_some_and(|f| f != false)
            {
                return Err("native snapshots support merge only");
            }
            let key = args["commitHash"]
                .as_str()
                .filter(|k| k.len() == 64 && k.bytes().all(|b| b.is_ascii_hexdigit()))
                .ok_or("invalid commitHash")?;
            let blob = state(c, "get", json!({"scope":BLOBS,"key":key})).await?;
            let text = blob["text"]
                .as_str()
                .filter(|text| hash(text) == key)
                .ok_or("snapshot missing or corrupt")?;
            let data = serde_json::from_str(text).map_err(|_| "invalid snapshot")?;
            let result = import(c, store, &data, "merge").await?;
            Ok(json!({"success":true,"mode":"merge","commitHash":key,"counts":result}))
        }
        "governance/memories" | "governance/bulk-delete" | "governance-mcp" => {
            governance(c, store, op, args).await
        }
        _ => Err("invalid archive operation"),
    }
}
