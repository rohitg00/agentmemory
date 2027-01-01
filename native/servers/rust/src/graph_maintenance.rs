use super::*;
use crate::{
    records::{self, Rows},
    Store,
};
use iii_sdk::{protocol::TriggerRequest, IIIClient};
use ring::digest::{digest, SHA256};

pub(super) fn fingerprint(value: &str) -> String {
    let hash = digest(&SHA256, value.as_bytes());
    format!(
        "{:032x}",
        u128::from_be_bytes(hash.as_ref()[..16].try_into().unwrap())
    )
}

fn page<'a>(
    items: &'a [String],
    args: &Value,
    max: usize,
    scope: &str,
) -> Result<(&'a [String], Option<String>), &'static str> {
    let limit = page_number(args, "limit", max)?;
    if limit == 0 || limit > max {
        return Err("invalid graph page limit");
    }
    let stamp = fingerprint(&format!("{scope}:{}", items.join("\n")));
    let offset = if let Some(cursor) = args.get("cursor") {
        cursor
            .as_str()
            .and_then(|s| s.strip_prefix(&format!("{stamp}.")))
            .and_then(|n| n.parse::<usize>().ok())
            .filter(|o| *o > 0 && *o < items.len())
            .ok_or("invalid or expired graph cursor")?
    } else {
        0
    };
    let end = (offset + limit).min(items.len());
    Ok((
        &items[offset..end],
        (end < items.len()).then(|| format!("{stamp}.{end}")),
    ))
}

// Store only hashed file/concept IDs. Titles, names and evidence always come
// from visible records, so an expired or deleted source cannot leak via a posting.
fn posting(row: &Value) -> Value {
    let project = project(row);
    let targets: BTreeSet<String> = LINKS
        .into_iter()
        .flat_map(|(key, kind, _)| {
            names(row, key)
                .map(move |name| fingerprint(&format!("{kind}:{}:{project}:{name}", project.len())))
        })
        .collect();
    json!({"id":row["id"],"projectKey":fingerprint(project),"revision":row.get("updatedAt").unwrap_or(&row["timestamp"]),"targets":targets})
}

fn current<'a>(table: &'a Rows, row: &Value) -> Option<&'a Value> {
    let item = table.data.get(nonempty(row, "id")?)?;
    (item["revision"] == *row.get("updatedAt").unwrap_or(&row["timestamp"])
        && item["targets"].is_array())
    .then_some(item)
}

fn detail(index: &Index, table: &Rows, args: &Value) -> Reply {
    records::fields(args, &["id", "project", "limit", "cursor"])?;
    let id = nonempty(args, "id").ok_or("id required")?;
    let key = fingerprint(id);
    let graph = Graph::from_filter(index, args, |row| {
        row["id"] == id || current(table, row).is_none_or(|p| names(p, "targets").any(|t| t == key))
    });
    let node = graph.nodes.get(id).ok_or("graph node not found")?;
    let mut links = BTreeMap::new();
    for ((from, to), kind) in &graph.edges {
        let (direction, next) = if *from == id {
            ("out", to.as_str())
        } else if to == id {
            ("in", *from)
        } else {
            continue;
        };
        let edge_id = format!("link:{}:{from}:{to}", from.len());
        let neighbor = &graph.nodes[next];
        links.insert(edge_id.clone(),json!({"edgeId":edge_id,"type":kind,"direction":direction,"weight":1,"observationCount":graph.nodes[*from].sources.len(),
            "neighbor":{"id":next,"type":neighbor.kind,"name":neighbor.name}}));
    }
    let keys = links.keys().cloned().collect::<Vec<_>>();
    let (slice, cursor) = page(&keys, args, 200, id)?;
    let mut memories = vec![];
    let mut observations = vec![];
    let mut obs_ids = vec![];
    let mut truncated = false;
    for source in &node.sources {
        let row = &index.rows[*source];
        if row.get("sessionId").is_some() {
            if observations.len() >= 40 {
                truncated = true;
                continue;
            }
            observations.push(json!({"id":source,"title":row["title"],"type":row["type"],"timestamp":row["timestamp"],"sessionId":row["sessionId"]}));
            obs_ids.push(source);
        } else {
            if memories.len() >= 25 {
                truncated = true;
                continue;
            }
            memories.push(json!({"id":source,"type":row["type"],"title":row["title"],"project":node.project,"via":"name"}));
        }
    }
    Ok(
        json!({"node":{"id":id,"type":node.kind,"name":node.name,"properties":{},"project":node.project,"createdAt":node.created,"sourceObservationIds":node.sources},
        "degree":links.len(),"relations":slice.iter().map(|k| &links[k]).collect::<Vec<_>>(),"relationsTotal":links.len(),"relationsTotalExact":true,
        "relationsCursor":cursor,"relationsTruncated":cursor.is_some(),"provenance":{"truncated":truncated,"observationIds":obs_ids,
        "observations":observations,"sessions":[],"projects":[node.project],"memories":memories,"structural":null}}),
    )
}

async fn reset(client: &IIIClient, store: &Store) -> Reply {
    let mut index = store.memories.write().await;
    let mut sources = index.rows.keys().cloned().collect::<BTreeSet<_>>();
    for data in index.graphify.values() {
        sources.extend(
            data["nodes"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|r| nonempty(r, "id").map(str::to_owned)),
        );
    }
    let row = json!({"id":"origins","hidden":sources});
    if row.to_string().len() > 512 * 1024 {
        return Err("graph reset exceeds the single-record limit");
    }
    client
        .trigger(TriggerRequest::new(
            "state::set",
            json!({"scope":RESET,"key":"origins","value":row}),
        ))
        .await
        .map_err(|_| "storage unavailable")?;
    index.graph_reset = sources.into_iter().collect();
    Ok(
        json!({"success":true,"resetMode":"generation","physicalStorageRetained":true,"cleared":{"origins":index.graph_reset.len()}}),
    )
}

async fn compact(
    client: &IIIClient,
    table: &mut Rows,
    index: tokio::sync::RwLockReadGuard<'_, Index>,
    args: &Value,
) -> Reply {
    records::fields(args, &["project", "scope", "dryRun", "limit", "offset"])?;
    let scope = nonempty(args, "scope").unwrap_or("nodes");
    if !matches!(scope, "nodes" | "edges" | "snapshot" | "history") {
        return Err("invalid scope");
    }
    let dry = args
        .get("dryRun")
        .map_or(Some(false), Value::as_bool)
        .ok_or("invalid dryRun")?;
    let offset = page_number(args, "offset", 0)?;
    let limit = page_number(args, "limit", 500)?;
    if limit == 0 {
        return Err("positive limit required");
    }
    let project_key = nonempty(args, "project").map(fingerprint);
    let snapshot = scope == "snapshot";
    let now = Utc::now().timestamp_millis();
    let mut stale = vec![];
    let mut total = 0;
    let mut scanned = 0;
    let mut removed = 0;
    for (key, row) in &table.data {
        if key == "@job"
            || scope == "history"
            || snapshot != key.starts_with("@snapshot:")
            || project_key
                .as_ref()
                .is_some_and(|p| row["projectKey"] != *p)
        {
            continue;
        }
        total += 1;
        if total <= offset || scanned >= limit {
            continue;
        }
        scanned += 1;
        if snapshot
            || index.graph_reset.contains(key)
            || !index
                .rows
                .get(key)
                .is_some_and(|r| visible(r, args, now) && current(table, r).is_some())
        {
            stale.push(key.clone());
            removed += 1 + names(row, "targets").count();
        }
    }
    drop(index);
    if !dry {
        for id in &stale {
            table.remove(client, id).await?;
        }
    }
    let next =
        (offset + scanned < total).then(|| offset + scanned - if dry { 0 } else { stale.len() });
    Ok(
        json!({"success":true,"dryRun":dry,"total":total,"nextOffset":next,"idsRemoved":removed,"nodesScanned":scanned,"nodesTrimmed":stale.len(),
        "edgesScanned":removed.saturating_sub(stale.len()),"edgesTrimmed":removed.saturating_sub(stale.len()),"historyScanned":0,"historyTrimmed":0,"snapshotTrimmed":snapshot&&!stale.is_empty()}),
    )
}

pub(super) async fn execute(client: &IIIClient, store: &Store, op: &str, args: &Value) -> Reply {
    records::strings(args, &["project", "cursor", "id", "scope"])?;
    if op == "graph/reset" {
        records::fields(args, &[])?;
        return reset(client, store).await;
    }
    let mut table = store.graph_index.lock(client).await?;
    let index = store.memories.read().await;
    match op {
        "graph/node" => return detail(&index, &table, args),
        "graph/compact" => return compact(client, &mut table, index, args).await,
        "graph/snapshot-rebuild" => {
            records::fields(args, &["project", "repairIndexes", "force"])?;
            if ["repairIndexes", "force"]
                .iter()
                .any(|k| args.get(k).is_some_and(|v| !v.is_boolean()))
            {
                return Err("invalid snapshot options");
            }
            let key = nonempty(args, "project")
                .map(fingerprint)
                .unwrap_or("all".into());
            let id = format!("@snapshot:{key}");
            if args["force"] != true && !table.data.contains_key(&id) {
                return Ok(
                    json!({"success":false,"legacyCorpus":true,"error":"No snapshot, supply force=true"}),
                );
            }
            let stats = Graph::stats(&index, args);
            let mut repair = Vec::new();
            if args["repairIndexes"] == true {
                let now = Utc::now().timestamp_millis();
                for (id, row) in &index.rows {
                    if visible(row, args, now)
                        && !index.graph_reset.contains(id)
                        && current(&table, row).is_none()
                    {
                        repair.push(row.clone());
                    }
                }
            }
            drop(index);
            for row in repair {
                table.set(client, posting(&row)).await?;
            }
            table.set(client,json!({"id":id,"projectKey":key,"stats":stats,"updatedAt":records::iso(Utc::now())})).await?;
            let mut result = stats;
            result["success"] = json!(true);
            return Ok(result);
        }
        "graph/index" => records::fields(args, &[])?,
        "graph/index/incomplete" => records::fields(args, &["limit", "cursor"])?,
        "graph/build" => records::fields(args, &["cursor", "batchSize", "timeBudgetMs"])?,
        "graph/extract" => records::fields(args, &["observations"])?,
        "graph/index/migrate" | "graph/index/resume" => {
            records::fields(args, &["allowLegacyScan"])?;
            if args.get("allowLegacyScan").is_some_and(|v| !v.is_boolean())
                || op == "graph/index/migrate" && args["allowLegacyScan"] != true
            {
                return Err("allowLegacyScan must be true to migrate");
            }
            if op == "graph/index/resume" && !table.data.contains_key("@job") {
                return Err("no graph migration to resume");
            }
        }
        _ => return Err("unsupported graph operation"),
    }
    let now = Utc::now().timestamp_millis();
    let included =
        |id: &str, row: &Value| !index.graph_reset.contains(id) && visible(row, args, now);
    let mut pending = vec![];
    if !matches!(op, "graph/index" | "graph/extract") {
        for (id, row) in &index.rows {
            if included(id, row) && current(&table, row).is_none() {
                pending.push(id);
            }
        }
        pending.sort_unstable();
    }
    let job = table
        .data
        .get("@job")
        .and_then(|r| nonempty(r, "jobId"))
        .map(str::to_owned);
    if op == "graph/index/incomplete" {
        let pending = pending.into_iter().cloned().collect::<Vec<_>>();
        let (slice, next) = page(&pending, args, 100, job.as_deref().unwrap_or("none"))?;
        let records = slice
            .iter()
            .map(|id| json!({"id":id,"kind":"node","reason":"unindexed"}))
            .collect::<Vec<_>>();
        return Ok(
            json!({"success":true,"records":records,"incompleteRecords":pending.len(),"buildId":job,"scanned":slice.len(),"nextCursor":next}),
        );
    }
    let mut selected = vec![];
    if op == "graph/extract" {
        let items = args["observations"]
            .as_array()
            .filter(|v| !v.is_empty() && v.len() <= 256)
            .ok_or("observations required")?;
        for item in items {
            let id = nonempty(item, "id").ok_or("observation id required")?;
            if index
                .rows
                .get(id)
                .is_none_or(|row| !included(id, row) || row.get("sessionId").is_none())
            {
                return Err("unknown observation");
            }
            if !selected.iter().any(|s| s == id) {
                selected.push(id.to_owned())
            }
        }
    } else if op != "graph/index" {
        if args.get("cursor").is_some() && job.as_deref() != nonempty(args, "cursor") {
            return Err("invalid graph build cursor");
        }
        let count = page_number(args, "batchSize", 256)?.clamp(1, 256);
        selected.extend(pending.into_iter().take(count).cloned());
    }
    // Hold only this batch across iii writes, never a lock on text search.
    let batch = selected
        .iter()
        .map(|id| index.rows[id].clone())
        .collect::<Vec<_>>();
    drop(index);
    let budget = page_number(args, "timeBudgetMs", 3000)?.clamp(1, 3000);
    let mut job_id = job;
    if op != "graph/index" && job_id.is_none() {
        let token = records::id("graph");
        table
            .set(client, json!({"id":"@job","jobId":token}))
            .await?;
        job_id = Some(token);
    }
    let mut batches = 0;
    let mut edges = 0;
    let mut sessions = BTreeSet::new();
    let start = std::time::Instant::now();
    for row in &batch {
        let item = posting(row);
        if let Some(session) = nonempty(row, "sessionId") {
            sessions.insert(session);
        }
        edges += names(&item, "targets").count();
        table.set(client, item).await?;
        batches += 1;
        if op != "graph/extract" && start.elapsed().as_millis() >= u128::from(budget as u64) {
            break;
        }
    }
    let index = store.memories.read().await;
    let mut total = 0;
    let mut incomplete = 0;
    for (id, row) in &index.rows {
        if !index.graph_reset.contains(id) && visible(row, args, now) {
            total += 1;
            if current(&table, row).is_none() {
                incomplete += 1;
            }
        }
    }
    let ready = job_id.is_some() && incomplete == 0;
    let state = if ready {
        "ready"
    } else if job_id.is_some() {
        "building"
    } else {
        "needs-migration"
    };
    Ok(
        json!({"success":true,"state":state,"ready":ready,"total":total,"coverage":if ready{"complete"}else{"partial"},
        "jobId":job_id,"buildId":job_id,"processed":total-incomplete,"incompleteRecords":incomplete,"sessions":sessions.len(),"batches":batches,
        "nodes":batches,"edges":edges,"failedBatches":0,"llm":false,"truncated":incomplete>0,"cursor":if incomplete==0{None}else{job_id}}),
    )
}
