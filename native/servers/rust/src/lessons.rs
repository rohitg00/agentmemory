use crate::{
    memory::{log_audit, nonempty, page_number, Index, Reply},
    Store,
};
use chrono::{DateTime, SecondsFormat, Utc};
use iii_sdk::{protocol::TriggerRequest, IIIClient};
use ring::digest::{digest, SHA256};
use serde_json::{json, Value};
use std::sync::Arc;
use tokio::sync::RwLock;

const SCOPE: &str = "mem:native:lessons";
const SOURCE_CAP: usize = 50;

fn timestamp() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub(crate) fn lesson_id(args: &Value) -> Result<String, &'static str> {
    let text = nonempty(args, "content")
        .filter(|s| s.len() <= 65536)
        .ok_or("content is required (maximum 65536 bytes)")?;
    let input = json!([nonempty(args, "project"), text.to_lowercase()]);
    Ok(fingerprint("lsn_v1", &input))
}

pub(crate) fn fingerprint(prefix: &str, input: &Value) -> String {
    let hash = digest(&SHA256, input.to_string().as_bytes());
    format!(
        "{prefix}_{:016x}",
        u64::from_be_bytes(hash.as_ref()[..8].try_into().unwrap())
    )
}

pub(crate) async fn stored(c: &IIIClient, id: &str) -> Reply {
    c.trigger(TriggerRequest::new(
        "state::get",
        json!({"scope":SCOPE,"key":id}),
    ))
    .await
    .map_err(|_| "storage unavailable")
}

fn sources(args: &Value) -> Result<Vec<Value>, &'static str> {
    if args["sourceIds"].is_null() {
        return Ok(Vec::new());
    }
    let ids = args["sourceIds"]
        .as_array()
        .filter(|v| v.len() <= SOURCE_CAP)
        .ok_or("invalid sourceIds")?;
    let mut result = Vec::new();
    for v in ids {
        let id = v
            .as_str()
            .map(str::trim)
            .filter(|s| {
                !s.is_empty() && s.encode_utf16().count() <= 200 && !s.contains(char::is_whitespace)
            })
            .ok_or("invalid source ID")?;
        if !result.iter().any(|v: &Value| v == id) {
            result.push(json!(id))
        }
    }
    Ok(result)
}

fn confidence(row: &Value) -> f64 {
    row["confidence"].as_f64().unwrap_or_default()
}

fn reinforce(row: &mut Value) {
    let before = confidence(row);
    row["reinforcements"] = json!(row["reinforcements"]
        .as_u64()
        .unwrap_or(0)
        .saturating_add(1));
    row["confidence"] = json!((before + 0.1 * (1. - before)).min(1.));
    row["lastReinforcedAt"] = json!(timestamp());
    row["updatedAt"] = row["lastReinforcedAt"].clone()
}

fn save(id: &str, args: &Value, mut old: Value) -> Reply {
    let incoming = sources(args)?;
    let context = match args.get("context") {
        None => "",
        Some(value) => value
            .as_str()
            .map(str::trim)
            .filter(|s| s.len() <= 65536)
            .ok_or("invalid context")?,
    };
    let tags: Vec<&str> = match args.get("tags") {
        None => Vec::new(),
        Some(Value::String(s)) => s
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect(),
        Some(Value::Array(a)) => a
            .iter()
            .map(|x| x.as_str().ok_or("invalid tag"))
            .collect::<Result<_, _>>()?,
        _ => return Err("invalid tags"),
    };
    if tags.len() > 100 || tags.iter().any(|t| t.len() > 256) {
        return Err("too many or oversized tags");
    }
    let initial = match args.get("confidence") {
        None => 0.5,
        Some(v) => v
            .as_f64()
            .filter(|f| (0.0..=1.0).contains(f))
            .ok_or("invalid confidence")?,
    };
    if !old.is_null() {
        if old["id"] != id
            || lesson_id(&old)? != id
            || nonempty(args, "project") != nonempty(&old, "project")
            || nonempty(args, "content").map(str::to_lowercase)
                != nonempty(&old, "content").map(str::to_lowercase)
        {
            return Err("invalid stored lesson identity");
        }
        let mut known = sources(&old)?;
        let replay = !incoming.is_empty() && incoming.iter().all(|s| known.contains(s));
        if old["deleted"] == true {
            if replay || old.get("supersededBy").is_some() {
                return Ok(json!({"success":true,"action":"unchanged","deleted":true}));
            }
        } else {
            let fill = !context.is_empty() && nonempty(&old, "context").is_none();
            if fill {
                old["context"] = json!(context)
            }
            let action = if replay {
                if fill {
                    old["updatedAt"] = json!(timestamp());
                    "updated"
                } else {
                    "unchanged"
                }
            } else {
                reinforce(&mut old);
                known.retain(|s| !incoming.contains(s));
                known.extend(incoming);
                known.drain(..known.len().saturating_sub(SOURCE_CAP));
                old["sourceIds"] = Value::Array(known);
                "strengthened"
            };
            return Ok(json!({"success":true,"action":action,"lesson":old}));
        }
    }
    let created = timestamp();
    let mut row = json!({"id":id,"content":nonempty(args,"content"),"context":context,"source":"manual","tags":tags,
        "confidence":initial,"reinforcements":0,"sourceIds":incoming,"createdAt":created,"updatedAt":created,"decayRate":0.05});
    if let Some(p) = nonempty(args, "project") {
        row["project"] = json!(p)
    }
    Ok(json!({"success":true,"action":"created","lesson":row}))
}

fn select(index: &Index, args: &Value, recall: bool) -> Reply {
    let limit = page_number(args, "limit", if recall { 10 } else { 50 })?.min(500);
    if limit == 0 {
        return Err("limit must be positive");
    }
    let minimum = match args.get("minConfidence") {
        None => {
            if recall {
                0.1
            } else {
                0.0
            }
        }
        Some(v) => v
            .as_f64()
            .or_else(|| v.as_str()?.parse().ok())
            .filter(|n| (0.0..=1.0).contains(n))
            .ok_or("invalid minConfidence")?,
    };
    let eligible = |row: &Value| {
        confidence(row) >= minimum
            && ["project", "source"]
                .iter()
                .all(|k| nonempty(args, k).is_none_or(|s| row[k] == s))
    };
    let mut ranked = Vec::new();
    let mut best: f64 = 0.;
    if recall {
        let now = Utc::now().timestamp_millis();
        for (id, weight) in index.relevance(nonempty(args, "query").ok_or("query required")?)? {
            let row = index.rows[id].as_ref();
            if !eligible(row) {
                continue;
            }
            let at = nonempty(row, "lastReinforcedAt")
                .or_else(|| nonempty(row, "createdAt"))
                .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                .ok_or("invalid lesson timestamp")?;
            let age = (now - at.timestamp_millis()).max(0) as f64 / 86400000.;
            best = best.max(weight);
            ranked.push((id, row, weight * confidence(row) / (1. + age * 0.01)))
        }
    } else {
        for (id, row) in &index.rows {
            if eligible(row) {
                ranked.push((id.as_str(), row.as_ref(), confidence(row)))
            }
        }
    }
    let order = |a: &(&str, &Value, f64), b: &(&str, &Value, f64)| {
        b.2.total_cmp(&a.2).then_with(|| a.0.cmp(b.0))
    };
    if ranked.len() > limit {
        ranked.select_nth_unstable_by(limit, order);
        ranked.truncate(limit)
    }
    ranked.sort_unstable_by(order);
    let lessons = ranked
        .into_iter()
        .map(|(_, row, score)| {
            let mut row = row.clone();
            if recall {
                row["score"] = json!((score / best * 1000.).round() / 1000.)
            }
            row
        })
        .collect::<Vec<_>>();
    Ok(json!({"success":true,"lessons":lessons}))
}

pub(crate) async fn load(c: &IIIClient) -> Result<RwLock<Index>, &'static str> {
    let mut index = Index::default();
    for row in crate::stored_rows(c, SCOPE, "id")
        .await
        .map_err(|_| "storage unavailable")?
    {
        if row["deleted"] == true {
            continue;
        }
        if lesson_id(&row)? != row["id"] || !row["confidence"].is_number() {
            return Err("invalid stored lesson");
        }
        index.insert(row);
    }
    Ok(RwLock::new(index))
}

pub async fn execute(c: &IIIClient, store: &Store, op: &str, args: &Value) -> Reply {
    let allowed: &[&str] = match op {
        "lesson-save" => &["content", "context", "tags", "confidence", "sourceIds"],
        "lesson-recall" => &["query", "minConfidence", "limit"],
        "lesson-list" => &["source", "minConfidence", "limit"],
        "lesson-get" | "lesson-delete" | "lesson-strengthen" => &["lessonId"],
        _ => return Err("unsupported lesson operation"),
    };
    if args
        .as_object()
        .unwrap()
        .keys()
        .any(|k| k != "project" && !allowed.contains(&k.as_str()))
    {
        return Err("unsupported lesson argument");
    }
    if args.get("source").is_some() && nonempty(args, "source").is_none() {
        return Err("source must be a string");
    }
    let cache = store.lessons.get_or_try_init(|| load(c)).await?;
    if matches!(op, "lesson-list" | "lesson-recall") {
        let recall = op == "lesson-recall";
        let reply = select(&*cache.read().await, args, recall)?;
        if recall {
            log_audit(c, "lesson_recall", "").await
        }
        return Ok(reply);
    }
    let mut index = cache.write().await;
    let id = if op == "lesson-save" {
        lesson_id(args)?
    } else {
        nonempty(args, "lessonId")
            .ok_or("lessonId is required")?
            .to_owned()
    };
    let current = index.rows.get(&id).map(Arc::as_ref);
    let reply = if op == "lesson-save" {
        // Tombstones are persisted but never indexed. Consult only this ID
        // on a cache miss to prevent a retry from reviving deleted evidence.
        let prior = if let Some(row) = current {
            row.clone()
        } else {
            stored(c, &id).await?
        };
        let result = save(&id, args, prior)?;
        if result["action"] == "unchanged" {
            return Ok(result);
        }
        result
    } else {
        let Some(active) = current.filter(|row| {
            let project = nonempty(args, "project");
            (project.is_none() && op != "lesson-get")
                || (op == "lesson-get" && row.get("project").is_none())
                || nonempty(row, "project") == project
        }) else {
            return Ok(json!({"success":false,"error":"lesson not found"}));
        };
        let mut row = active.clone();
        match op {
            "lesson-get" => return Ok(json!({"success":true,"lesson":row})),
            "lesson-strengthen" => reinforce(&mut row),
            _ => {
                row["updatedAt"] = json!(timestamp());
                row["deleted"] = json!(true)
            }
        }
        json!({"success":true,"lesson":row})
    };
    let row = &reply["lesson"];
    c.trigger(TriggerRequest::new(
        "state::set",
        json!({"scope":SCOPE,"key":id,"value":row}),
    ))
    .await
    .map_err(|_| "storage unavailable")?;
    if current.is_some_and(|old| old["context"] == row["context"]) && row["deleted"] != true {
        index.rows.insert(id.clone(), Arc::new(row.clone()));
    } else {
        index.remove(&id);
        if row["deleted"] != true {
            index.insert(row.clone())
        }
    }
    drop(index);
    let action = if op == "lesson-delete" {
        "lesson_delete"
    } else if op == "lesson-strengthen" || reply["action"] == "strengthened" {
        "lesson_strengthen"
    } else {
        "lesson_save"
    };
    log_audit(c, action, &id).await;
    Ok(reply)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn create(args: &Value) -> Value {
        save(&lesson_id(args).unwrap(), args, Value::Null).unwrap()["lesson"].take()
    }

    #[test]
    fn project_identity_matches_the_shared_json_fingerprint() {
        let mut args = json!({"content":"  Check QUARTZ  ","project":"alpha"});
        let id = lesson_id(&args).unwrap();
        assert_eq!(id, "lsn_v1_0efd7d10c7e92038");
        args["project"] = json!("beta");
        assert_ne!(lesson_id(&args).unwrap(), id);
    }

    #[test]
    fn retry_at_capacity_does_not_reinforce_or_revive_deleted_evidence() {
        let mut args = json!({"content":"test","sourceIds":(0..SOURCE_CAP).map(|n|n.to_string()).collect::<Vec<_>>()});
        let old = create(&args);
        let id = lesson_id(&args).unwrap();
        args["sourceIds"] = json!(["0", "1", "more", "more"]);
        let changed = save(&id, &args, old).unwrap();
        let mut row = changed["lesson"].clone();
        assert_eq!(row["sourceIds"].as_array().unwrap().len(), SOURCE_CAP);
        assert_eq!(row["confidence"], 0.55);
        assert_eq!(
            save(&id, &args, row.clone()).unwrap()["action"],
            "unchanged"
        );
        args["context"] = json!("after rollout");
        let update = save(&id, &args, row.clone()).unwrap();
        assert_eq!(update["action"], "updated");
        assert_eq!(update["lesson"]["reinforcements"], 1);
        row["deleted"] = json!(true);
        assert_eq!(save(&id, &args, row.clone()).unwrap()["deleted"], true);
        args["sourceIds"] = json!([]);
        assert_eq!(
            save(&id, &args, row).unwrap()["lesson"]["reinforcements"],
            0
        );
    }

    #[test]
    fn recall_filters_before_ranking_and_caps_rows() {
        let mut index = Index::default();
        for (project, confidence) in [("beta", 1.0), ("alpha", 0.1), ("alpha", 0.7)] {
            index.insert(create(&json!({"project":project,"content":format!("rule {confidence}"),"confidence":confidence,"tags":"deploy, linux"})));
        }
        let req = json!({"query":"deploy","project":"alpha","minConfidence":0.2,"limit":1});
        let selected = select(&index, &req, true).unwrap();
        assert_eq!(selected["lessons"].as_array().unwrap().len(), 1);
        assert_eq!(selected["lessons"][0]["score"], 0.7);
        assert_eq!(selected["lessons"][0]["project"], "alpha");
    }

    #[test]
    fn reject_ill_formed_evidence() {
        for v in [
            json!("abc"),
            json!(["space here"]),
            json!([""]),
            json!(["abc", 1]),
            json!(vec!["a"; 51]),
        ] {
            assert!(sources(&json!({"sourceIds":v})).is_err())
        }
    }
}
