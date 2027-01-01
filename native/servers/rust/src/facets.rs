use crate::{
    memory::{in_scope, log_audit, nonempty, page_number, string_list, Reply},
    records::{fields, id, iso, strings, Rows},
    Store,
};
use chrono::Utc;
use iii_sdk::IIIClient;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

async fn remove(
    c: &IIIClient,
    rows: &mut Rows,
    target: &str,
    dimension: Option<&str>,
    value: Option<&str>,
) -> Reply {
    let ids = rows
        .data
        .iter()
        .filter(|(_, r)| {
            r["targetId"] == target
                && dimension.is_none_or(|d| r["dimension"] == d)
                && value.is_none_or(|v| r["value"] == v)
        })
        .map(|(id, _)| id.clone())
        .collect::<Vec<_>>();
    for id in &ids {
        rows.remove(c, id).await?;
    }
    Ok(json!({"success":true,"removed":ids.len()}))
}

pub async fn cleanup(c: &IIIClient, store: &Store, id: &str) -> Result<(), &'static str> {
    let mut rows = store.facets.lock(c).await?;
    remove(c, &mut rows, id, None, None).await?;
    Ok(())
}

fn query(rows: &[&Value], args: &Value) -> Reply {
    let all = string_list(args.get("matchAll"))?;
    let any = string_list(args.get("matchAny"))?;
    let limit = page_number(args, "limit", 50)?.min(500);
    if all.is_empty() && any.is_empty()
        || limit == 0
        || all.iter().chain(&any).any(|s| s.is_empty())
    {
        return Err("at least one facet and a positive limit are required");
    }
    let mut targets = BTreeMap::<_, BTreeSet<_>>::new();
    for row in rows {
        let target = nonempty(row, "targetId").ok_or("invalid stored facet")?;
        let kind = nonempty(row, "targetType").ok_or("invalid stored facet")?;
        let dim = nonempty(row, "dimension").ok_or("invalid stored facet")?;
        let val = nonempty(row, "value").ok_or("invalid stored facet")?;
        targets
            .entry((target, kind))
            .or_default()
            .insert(format!("{dim}:{val}"));
    }
    let results = targets
        .into_iter()
        .filter_map(|((target, kind), keys)| {
            if !all.iter().all(|s| keys.contains(*s))
                || !any.is_empty() && !any.iter().any(|s| keys.contains(*s))
            {
                return None;
            }
            let mut seen = BTreeSet::new();
            let matched = all
                .iter()
                .chain(&any)
                .filter(|s| keys.contains(**s) && seen.insert(**s))
                .collect::<Vec<_>>();
            Some(json!({"targetId":target,"targetType":kind,"matchedFacets":matched}))
        })
        .take(limit)
        .collect::<Vec<_>>();
    Ok(json!({"success":true,"results":results}))
}

pub async fn execute(c: &IIIClient, store: &Store, op: &str, args: &Value) -> Reply {
    let allowed: &[&str] = match op {
        "facet-tag" => &["targetId", "targetType", "dimension", "value"],
        "facet-untag" => &["targetId", "dimension", "value"],
        "facet-get" => &["targetId"],
        "facet-orphans" => &[],
        "facet-stats" => &["targetType"],
        "facet-query" => &["targetType", "matchAll", "matchAny", "limit"],
        _ => return Err("invalid facet operation"),
    };
    fields(args, allowed)?;
    strings(args, &["targetId", "targetType", "dimension", "value"])?;
    let target = nonempty(args, "targetId");
    let kind = nonempty(args, "targetType");
    if allowed.contains(&"targetId") && target.is_none() {
        return Err("targetId required");
    }
    if kind.is_some_and(|s| !matches!(s, "memory" | "observation" | "action")) {
        return Err("invalid targetType");
    }
    let mut rows = store.facets.lock(c).await?;
    if op == "facet-untag" {
        let dim = nonempty(args, "dimension").ok_or("dimension required")?;
        return remove(
            c,
            &mut rows,
            target.unwrap(),
            Some(dim),
            nonempty(args, "value"),
        )
        .await;
    }
    let actions = if kind == Some("action")
        || (kind.is_none() && rows.data.values().any(|r| r["targetType"] == "action"))
    {
        Some(store.action_rows(c).await?)
    } else {
        None
    };
    let index = store.memories.read().await;
    let now = Utc::now();
    let live = |id: &str, kind: &str| {
        if kind == "action" {
            return actions.as_ref().is_some_and(|a| a.data.contains_key(id));
        }
        index.rows.get(id).is_some_and(|r| {
            (if r.get("sessionId").is_some() {
                "observation"
            } else {
                "memory"
            }) == kind
                && in_scope(r, args, now.timestamp_millis())
        })
    };
    let live_row = |r: &Value| {
        live(
            nonempty(r, "targetId").unwrap_or_default(),
            nonempty(r, "targetType").unwrap_or_default(),
        )
    };
    if op == "facet-orphans" {
        return Ok(json!(rows.data.values().filter(|r| !live_row(r)).count()));
    }
    if op == "facet-tag" {
        let target = target.unwrap();
        let kind = kind.ok_or("targetType required")?;
        if !live(target, kind) {
            return Err("facet target not found");
        }
        let dimension = nonempty(args, "dimension").ok_or("dimension required")?;
        let value = nonempty(args, "value").ok_or("value required")?;
        if let Some(prior) = rows
            .data
            .values()
            .find(|r| r["targetId"] == target && r["dimension"] == dimension && r["value"] == value)
        {
            return Ok(json!({"success":true,"skipped":true,"facet":prior}));
        }
        let facet = json!({"id":id("fct"),"createdAt":iso(now),"dimension":dimension,"value":value,"targetType":kind,"targetId":target});
        drop(index);
        drop(actions);
        rows.set(c, facet.clone()).await?;
        drop(rows);
        log_audit(c, "facet_tag", target).await;
        return Ok(json!({"success":true,"facet":facet}));
    }
    let filtered = rows
        .data
        .values()
        .filter(|r| {
            target.is_none_or(|t| r["targetId"] == t)
                && kind.is_none_or(|k| r["targetType"] == k)
                && live_row(r)
        })
        .collect::<Vec<_>>();
    drop(index);
    drop(actions);
    if op == "facet-query" {
        return query(&filtered, args);
    }
    let mut counts = BTreeMap::<_, BTreeMap<_, usize>>::new();
    for row in &filtered {
        let key = nonempty(row, "dimension").ok_or("invalid stored facet")?;
        let value = nonempty(row, "value").ok_or("invalid stored facet")?;
        *counts.entry(key).or_default().entry(value).or_default() += 1;
    }
    let dimensions = counts
        .into_iter()
        .map(|(dimension, values)| {
            let values = values
                .into_iter()
                .map(|(value, count)| {
                    if op == "facet-get" {
                        json!(value)
                    } else {
                        json!({"value":value,"count":count})
                    }
                })
                .collect::<Vec<_>>();
            json!({"dimension":dimension,"values":values})
        })
        .collect::<Vec<_>>();
    let mut reply = json!({"success":true,"dimensions":dimensions});
    if op == "facet-stats" {
        reply["totalFacets"] = json!(filtered.len());
    }
    Ok(reply)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn require_all_then_any_and_deduplicate() {
        let a = json!({"targetId":"1","targetType":"memory","dimension":"team","value":"red"});
        let b = json!({"targetId":"1","targetType":"memory","dimension":"tier","value":"one"});
        let args = json!({"matchAll":["team:red"],"matchAny":["tier:one","tier:one"]});
        assert_eq!(query(&[&a], &args).unwrap()["results"], json!([]));
        assert_eq!(
            query(&[&a, &b], &args).unwrap()["results"][0]["matchedFacets"],
            json!(["team:red", "tier:one"])
        );
    }
}
