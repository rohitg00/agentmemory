use super::*;
use crate::{memory::log_audit, records, Store};
use iii_sdk::{protocol::TriggerRequest, IIIClient};

fn live<'a>(index: &'a Index, id: &str, now: i64) -> Option<&'a Value> {
    let row = index.rows.get(id)?;
    (row.get("sessionId").is_none() && visible(row, &Value::Null, now)).then_some(row)
}

fn score(a: &Value, b: &Value, kind: &str, now: i64) -> f64 {
    let shared = names(a, "sessionIds")
        .filter(|id| names(b, "sessionIds").any(|other| other == *id))
        .take(3)
        .count();
    let mut rating = 0.5 + (shared as f64) * 0.1;
    let ages = [a, b].map(|row| {
        row["updatedAt"]
            .as_str()
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .map(|t| now - t.timestamp_millis())
    });
    if ages.iter().all(|x| x.is_some_and(|age| age < 7 * 86400000)) {
        rating += 0.1
    }
    if ages
        .iter()
        .all(|x| x.is_some_and(|age| age > 90 * 86400000))
    {
        rating -= 0.1
    }
    match kind {
        "supersedes" => rating += 0.1,
        "contradicts" => rating -= 0.05,
        _ => (),
    }
    rating.clamp(0.0, 1.0)
}

async fn add(client: &IIIClient, store: &Store, args: &Value) -> Reply {
    records::fields(args, &["sourceId", "targetId", "type", "confidence"])?;
    records::strings(args, &["sourceId", "targetId", "type"])?;
    let source = nonempty(args, "sourceId").ok_or("sourceId required")?;
    let target = nonempty(args, "targetId").ok_or("targetId required")?;
    let kind = nonempty(args, "type").ok_or("type required")?;
    if source == target
        || !matches!(
            kind,
            "supersedes" | "extends" | "derives" | "contradicts" | "related"
        )
    {
        return Err("invalid relation");
    }
    let mut links = store.relations.lock(client).await?;
    let mut index = store.edit_memories(client).await?;
    let now = Utc::now();
    let a =
        live(&index, source, now.timestamp_millis()).ok_or("source or target memory not found")?;
    let b =
        live(&index, target, now.timestamp_millis()).ok_or("source or target memory not found")?;
    if project(a) != project(b) {
        return Err("source or target memory not found");
    }
    let confidence = match args.get("confidence") {
        None => score(a, b, kind, now.timestamp_millis()),
        Some(value) => value.as_f64().ok_or("invalid confidence")?.clamp(0.0, 1.0),
    };
    let found = links.data.values().find(|r| {
        r["sourceId"] == source
            && r["targetId"] == target
            && r["type"] == kind
            && r["confidence"].as_f64() == Some(confidence)
    });
    let mut relation = match found {
        Some(r) => r.clone(),
        None => {
            let r = json!({"id":records::id("rel"),"type":kind,"sourceId":source,"targetId":target,"confidence":confidence,"createdAt":records::iso(now)});
            links.set(client, r.clone()).await?;
            log_audit(client, "relation_create", r["id"].as_str().unwrap()).await;
            r
        }
    };
    // The relation is authoritative. A retry also repairs a partial backlink write.
    for (id, other) in [(source, target), (target, source)] {
        let mut updated = index.full(&index.rows[id]).into_owned();
        if names(&updated, "relatedIds").any(|n| n == other) {
            continue;
        }
        let mut ids = names(&updated, "relatedIds").collect::<Vec<_>>();
        ids.push(other);
        updated["relatedIds"] = json!(ids);
        client
            .trigger(TriggerRequest::new(
                "state::set",
                json!({"scope":"mem:native:memories","key":id,"value":updated}),
            ))
            .await
            .map_err(|_| "storage unavailable")?;
        index.insert(updated);
    }
    let id = relation.as_object_mut().unwrap().remove("id");
    Ok(json!({"success":true,"relationId":id,"relation":relation}))
}

pub(super) async fn execute(client: &IIIClient, store: &Store, op: &str, args: &Value) -> Reply {
    if op == "relations-add" {
        return add(client, store, args).await;
    }
    let list = op == "relations-list";
    records::fields(
        args,
        if list {
            &[]
        } else {
            &["memoryId", "maxHops", "minConfidence"]
        },
    )?;
    let links = store.relations.lock(client).await?;
    let index = store.memories.read().await;
    let now = Utc::now().timestamp_millis();
    let mut neighbors: BTreeMap<&str, BTreeMap<&str, f64>> = BTreeMap::new();
    let mut rows = vec![];
    for relation in links.data.values() {
        let from = nonempty(relation, "sourceId").ok_or("invalid source")?;
        let to = nonempty(relation, "targetId").ok_or("invalid target")?;
        let (Some(a), Some(b)) = (live(&index, from, now), live(&index, to, now)) else {
            continue;
        };
        if project(a) != project(b) {
            continue;
        }
        if list {
            let mut r = relation.clone();
            r.as_object_mut().unwrap().remove("id");
            rows.push(r);
        } else {
            let weight = relation["confidence"].as_f64().unwrap_or(0.5);
            for (a, b) in [(from, to), (to, from)] {
                neighbors
                    .entry(a)
                    .or_default()
                    .entry(b)
                    .and_modify(|old| *old = old.max(weight))
                    .or_insert(weight);
            }
        }
    }
    if list {
        return Ok(json!({"relations":rows}));
    }
    let start = nonempty(args, "memoryId").ok_or("memoryId required")?;
    let hops = page_number(args, "maxHops", 2)?.min(5);
    let min = super::minimum(args)?;
    let mut frontier = BTreeSet::from([start]);
    let mut seen = HashSet::from([start]);
    let mut results = Vec::new();
    for hop in 1..=hops {
        let mut next: BTreeMap<&str, f64> = BTreeMap::new();
        for id in frontier {
            for (&other, &weight) in neighbors.get(id).into_iter().flatten() {
                if seen.contains(other)
                    || (seen.len() + next.len() >= 500 && !next.contains_key(other))
                {
                    continue;
                }
                next.entry(other)
                    .and_modify(|c| *c = c.max(weight))
                    .or_insert(weight);
            }
        }
        if next.is_empty() {
            break;
        }
        frontier = next.keys().copied().collect();
        for (id, confidence) in next {
            seen.insert(id);
            if confidence >= min {
                results.push((confidence, hop, id));
            }
        }
    }
    results.sort_by(|a, b| b.0.total_cmp(&a.0));
    let results:Vec<_>=results.into_iter().map(|(confidence,hop,id)|json!({"memory":index.full(&index.rows[id]),"hop":hop,"confidence":confidence})).collect();
    Ok(json!({"results":results}))
}
