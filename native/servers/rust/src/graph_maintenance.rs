use super::*;
use crate::{
    records::{self, Rows},
    Store,
};
use iii_sdk::IIIClient;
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
    if args["limit"]
        .as_str()
        .is_some_and(|v| v != limit.to_string())
    {
        return Err("invalid graph page limit");
    }
    if limit == 0 || limit > max {
        return Err("invalid graph page limit");
    }
    if args.get("cursor").is_none() && items.len() <= limit {
        return Ok((items, None));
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
    (!item["revision"].is_null()
        && item["revision"] == *row.get("updatedAt").unwrap_or(&row["timestamp"])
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
    let sources = node.source_sample();
    let mut truncated = sources.len() != node.sources.len();
    for source in &sources {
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
        json!({"node":{"id":id,"type":node.kind,"name":node.name,"properties":{},"project":node.project,"createdAt":node.created,"sourceObservationIds":sources},
        "degree":links.len(),"relations":slice.iter().map(|k| &links[k]).collect::<Vec<_>>(),"relationsTotal":links.len(),"relationsTotalExact":true,
        "relationsCursor":cursor,"relationsTruncated":cursor.is_some(),"provenance":{"truncated":truncated,"observationIds":obs_ids,
        "observations":observations,"sessions":[],"projects":[node.project],"memories":memories,"structural":null}}),
    )
}

async fn reset(client: &IIIClient, store: &Store) -> Reply {
    let started = std::time::Instant::now();
    let mut table = store.graph_index.lock(client).await?;
    let mut index = store.edit_memories(client).await?;
    let mut sources = index
        .rows
        .keys()
        .map(ToString::to_string)
        .collect::<HashSet<_>>();
    for data in index.graphify.values() {
        sources.extend(
            data["nodes"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|r| nonempty(r, "id").map(str::to_owned)),
        );
    }
    // Rotate cursors and invalidate old snapshots before publishing the reset.
    let token = records::id("graph");
    table
        .set(
            client,
            json!({"id":"@job","jobId":token,"generation":token}),
        )
        .await?;
    save_reset(client, &sources).await?;
    index.graph_reset = sources;
    Ok(
        json!({"success":true,"resetMode":"generation","physicalStorageRetained":true,"cleared":{"origins":index.graph_reset.len()},"tookMs":started.elapsed().as_millis()}),
    )
}

async fn compact(
    client: &IIIClient,
    table: &mut Rows,
    index: tokio::sync::RwLockReadGuard<'_, Index>,
    args: &Value,
) -> Reply {
    records::fields(args, &["project", "scope", "dryRun", "limit", "offset"])?;
    let started = std::time::Instant::now();
    let scope = args.get("scope").and_then(Value::as_str);
    if !matches!(
        scope,
        None | Some("nodes" | "edges" | "snapshot" | "history")
    ) {
        return Err("invalid scope");
    }
    let dry = args
        .get("dryRun")
        .map_or(Some(false), Value::as_bool)
        .ok_or("invalid dryRun")?;
    if ["limit", "offset"]
        .iter()
        .any(|k| args.get(k).is_some_and(|v| !v.is_u64()))
    {
        return Err("invalid pagination");
    }
    let offset = page_number(args, "offset", 0)?;
    let limit = page_number(args, "limit", usize::MAX)?;
    if limit == 0 {
        return Err("positive limit required");
    }
    let project_key = nonempty(args, "project").map(fingerprint);
    let now = Utc::now().timestamp_millis();
    let mut changes = vec![];
    let (mut nodes, mut edges) = (0usize, 0usize);
    let (mut nodes_trimmed, mut edges_trimmed) = (0, 0);
    // Native snapshots contain counts only and there is no edge history. A
    // posting holds both the origin and its links, each paginated independently.
    if !matches!(scope, Some("snapshot" | "history")) {
        for (key, row) in &table.data {
            if key.starts_with('@')
                || project_key
                    .as_ref()
                    .is_some_and(|p| row["projectKey"] != *p)
            {
                continue;
            }
            let targets = row["targets"].as_array().ok_or("invalid graph posting")?;
            let has_node = row["nodeTrimmed"] != true;
            let take_node =
                has_node && scope != Some("edges") && nodes >= offset && nodes - offset < limit;
            let first = offset.saturating_sub(edges).min(targets.len());
            let end = if scope == Some("nodes") {
                first
            } else {
                offset
                    .saturating_add(limit)
                    .saturating_sub(edges)
                    .min(targets.len())
            };
            if has_node && scope != Some("edges") {
                nodes += 1;
            }
            if scope != Some("nodes") {
                edges += targets.len();
            }
            if !take_node && first == end {
                continue;
            }
            if !index.graph_reset.contains(key)
                && index
                    .rows
                    .get(key.as_str())
                    .is_some_and(|r| visible(r, args, now) && current(table, r).is_some())
            {
                continue;
            }
            nodes_trimmed += usize::from(take_node);
            edges_trimmed += end - first;
            if !dry {
                let remaining = if (!has_node || take_node) && end - first == targets.len() {
                    None
                } else {
                    let mut kept = row.clone();
                    kept["nodeTrimmed"] = json!(!has_node || take_node);
                    kept["revision"] = Value::Null;
                    kept["targets"].as_array_mut().unwrap().drain(first..end);
                    Some(kept)
                };
                changes.push((key.clone(), remaining));
            }
        }
    }
    drop(index);
    for (id, row) in changes {
        if let Some(row) = row {
            table.set(client, row).await?;
        } else {
            table.remove(client, &id).await?;
        }
    }
    let scanned = |total: usize| total.saturating_sub(offset).min(limit);
    let mut result = json!({"success":true,"nextOffset":null,"idsRemoved":nodes_trimmed+edges_trimmed,
        "nodesScanned":scanned(nodes),"nodesTrimmed":nodes_trimmed,"edgesScanned":scanned(edges),"edgesTrimmed":edges_trimmed,
        "historyScanned":0,"historyTrimmed":0,"snapshotTrimmed":false,"tookMs":started.elapsed().as_millis()});
    if dry {
        result["dryRun"] = json!(true);
    }
    if let Some("nodes" | "edges" | "history") = scope {
        let total = nodes + edges;
        result["total"] = json!(total);
        if offset.saturating_add(limit) < total {
            result["nextOffset"] = json!(
                offset + limit
                    - if dry {
                        0
                    } else {
                        nodes_trimmed + edges_trimmed
                    }
            );
        }
    }
    Ok(result)
}

pub(super) async fn execute(client: &IIIClient, store: &Store, op: &str, args: &Value) -> Reply {
    records::strings(args, &["project", "cursor", "id", "scope"])?;
    if args["project"].as_str().is_some_and(|s| s != s.trim()) {
        return Err("invalid graph project");
    }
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
            let started = std::time::Instant::now();
            let generation = table
                .data
                .get("@job")
                .and_then(|job| job.get("generation"))
                .cloned()
                .unwrap_or_default();
            if args["force"] != true
                && table.data.get(&id).is_none_or(|snapshot| {
                    snapshot["generation"].as_str().unwrap_or_default()
                        != generation.as_str().unwrap_or_default()
                })
            {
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
                        && !index.graph_reset.contains(id.as_ref())
                        && current(&table, row).is_none()
                    {
                        repair.push(posting(row));
                    }
                }
            }
            drop(index);
            for row in repair {
                table.set(client, row).await?;
            }
            let updated = records::iso(Utc::now());
            table.set(client,json!({"id":id,"generation":generation,"projectKey":key,"stats":stats,"updatedAt":updated})).await?;
            let mut result = stats;
            result["success"] = json!(true);
            result["updatedAt"] = json!(updated);
            result["tookMs"] = json!(started.elapsed().as_millis());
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
                pending.push(id.as_ref());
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
        let pending = pending.into_iter().map(str::to_owned).collect::<Vec<_>>();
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
            if current(&table, &index.rows[id]).is_none() && !selected.iter().any(|s| s == id) {
                selected.push(id.to_owned())
            }
        }
    } else if op != "graph/index" {
        if args.get("cursor").is_some() && job.as_deref() != nonempty(args, "cursor") {
            return Err("invalid graph build cursor");
        }
        let count = page_number(args, "batchSize", 256)?.clamp(1, 256);
        selected.extend(pending.into_iter().take(count).map(str::to_owned));
    }
    // Hold only this batch across iii writes, never a lock on text search.
    let batch = selected
        .iter()
        .map(|id| std::sync::Arc::clone(&index.rows[id.as_str()]))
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
    if op == "graph/extract" {
        return Ok(
            json!({"success":true,"nodesAdded":batches,"edgesAdded":edges,"nodesRejected":{},
            "llm":false,"batches":batches,"failedBatches":0,"remaining":0}),
        );
    }
    let index = store.memories.read().await;
    let mut total = 0;
    let mut incomplete = 0;
    for (id, row) in &index.rows {
        if !index.graph_reset.contains(id.as_ref()) && visible(row, args, now) {
            total += 1;
            if current(&table, row).is_none() {
                incomplete += 1;
            }
        }
    }
    let ready = job_id.is_some() && incomplete == 0;
    let generation = table.data.get("@job").and_then(|job| job.get("generation"));
    let state = if ready {
        "ready"
    } else if job_id.is_some() {
        "building"
    } else {
        "needs-migration"
    };
    let mut result = json!({"success":true,"state":state,"ready":ready,"total":total,"generation":generation,
        "coverage":if ready{"complete"}else{"unknown"},"jobId":job_id,"buildId":job_id,
        "processed":total-incomplete,"incompleteRecords":incomplete,"truncated":incomplete>0,"cursor":if incomplete==0{None}else{job_id}});
    if op == "graph/build" {
        result["sessions"] = json!(sessions.len());
        result["batches"] = json!(batches);
        result["nodes"] = json!(batches);
        result["edges"] = json!(edges);
        result["nodesRejected"] = json!({});
        result["busySessions"] = json!(0);
        result["failedBatches"] = json!(0);
        result["llm"] = json!(false);
    } else if ready {
        let stats = Graph::stats(&index, args);
        result["nodes"] = stats["totalNodes"].clone();
        result["edges"] = stats["totalEdges"].clone();
        result["historyEdges"] = json!(0);
    }
    Ok(result)
}
