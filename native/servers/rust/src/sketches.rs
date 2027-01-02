use crate::{
    memory::{log_audit, nonempty, string_list, Reply},
    records::{active, expires, fields, id, iso, strings, Rows},
    Store,
};
use chrono::{DateTime, Utc};
use iii_sdk::IIIClient;
use serde_json::{json, Value};
use std::collections::HashSet;
use tokio::sync::MutexGuard;

fn entries(row: &Value) -> Result<&Vec<Value>, &'static str> {
    row["rows"].as_array().ok_or("invalid sketch rows")
}

// The promotion commit is a single state row. Later lease and action writes
// live in the actions table and take precedence over the initial snapshot.
pub(crate) fn publish(actions: &mut Rows, row: &Value) -> Result<(), &'static str> {
    if row["sketch"]["status"] != "promoted" && row.get("run").is_none() {
        return Ok(());
    }
    for draft in entries(row)? {
        let key = nonempty(draft, "id")
            .filter(|_| crate::actions::valid_row(draft))
            .ok_or("invalid promoted action")?;
        actions
            .data
            .entry(key.to_owned())
            .or_insert_with(|| draft.clone());
    }
    Ok(())
}

impl Store {
    pub(crate) async fn action_rows(
        &self,
        c: &IIIClient,
    ) -> Result<MutexGuard<'_, Rows>, &'static str> {
        let mut actions = self.actions.lock(c).await?;
        self.promotions
            .get_or_try_init(|| async {
                if !actions.data.values().all(crate::actions::valid_row) {
                    return Err("invalid stored action");
                }
                let sketches = self.sketches.lock(c).await?;
                for row in sketches.data.values() {
                    publish(&mut actions, row)?;
                }
                drop(sketches);
                let routines = self.routines.lock(c).await?;
                for row in routines.data.values() {
                    publish(&mut actions, row)?;
                }
                Ok::<_, &'static str>(())
            })
            .await?;
        Ok(actions)
    }
}

fn create(args: &Value, now: DateTime<Utc>) -> Reply {
    let title = nonempty(args, "title").ok_or("title required")?;
    let description = args
        .get("description")
        .map_or(Some(""), Value::as_str)
        .ok_or("invalid description")?
        .trim();
    if title.len() > 65536 || description.len() > 65536 {
        return Err("sketch text too long");
    }
    let ttl = expires(now, args.get("expiresInMs").unwrap_or(&json!(3600000)))?;
    let mut sketch = json!({"id":id("sk"),"title":title,"description":description,"createdAt":iso(now),"status":"active","actionIds":[],"expiresAt":ttl});
    if let Some(p) = nonempty(args, "project") {
        sketch["project"] = json!(p);
    }
    Ok(json!({"id":sketch["id"],"sketch":sketch,"rows":[]}))
}

fn add(row: &mut Value, args: &Value, ts: &str) -> Reply {
    let mut action = json!({"id":id("act"),"status":"pending","priority":5,"createdAt":ts,"createdBy":"sketch","tags":[],"sourceObservationIds":[],"sourceMemoryIds":[],"description":"","sketchId":row["id"]});
    if let Some(project) = row["sketch"].get("project") {
        action["project"] = project.clone();
    }
    crate::actions::patch(&mut action, args, ts)?;
    let ids = string_list(row["sketch"].get("actionIds"))?;
    let known = ids.iter().copied().collect::<HashSet<_>>();
    let mut seen = HashSet::new();
    let mut edges = Vec::new();
    for dep in string_list(args.get("dependsOn"))? {
        if !known.contains(dep) {
            return Ok(json!({"success":false,"error":"dependency not found in this sketch"}));
        }
        if seen.insert(dep) {
            edges.push(json!({"id":id("ae"),"createdAt":ts,"sourceActionId":action["id"],"targetActionId":dep,"type":"requires"}));
        }
    }
    row["rows"]
        .as_array_mut()
        .ok_or("invalid sketch rows")?
        .push(json!({"id":action["id"],"action":action,"edges":edges}));
    row["sketch"]["actionIds"]
        .as_array_mut()
        .ok_or("invalid sketch action ids")?
        .push(action["id"].clone());
    Ok(json!({"success":true,"action":action,"edges":edges}))
}

fn promote(row: &mut Value, project: Option<&str>, ts: &str) -> Reply {
    let ids = row["sketch"]["actionIds"]
        .as_array()
        .ok_or("invalid sketch action ids")?;
    let entries = entries(row)?;
    if entries.len() != ids.len()
        || entries.iter().zip(ids).any(|(draft, id)| {
            !id.is_string()
                || draft["id"] != *id
                || draft["action"]["id"] != *id
                || draft["action"]["sketchId"] != row["id"]
                || !draft["edges"].is_array()
        })
    {
        return Err("invalid sketch action");
    }
    for draft in row["rows"].as_array_mut().unwrap() {
        let action = draft["action"]
            .as_object_mut()
            .ok_or("invalid sketch action")?;
        action.remove("sketchId");
        action.insert("updatedAt".to_string(), json!(ts));
        if let Some(p) = project {
            action.insert("project".to_string(), json!(p));
        }
    }
    row["sketch"]["status"] = json!("promoted");
    row["sketch"]["promotedAt"] = json!(ts);
    Ok(json!({"success":true,"promotedIds":row["sketch"]["actionIds"]}))
}

fn discard(row: &mut Value, ts: &str) -> Reply {
    let count = entries(row)?.len();
    row["rows"] = json!([]);
    row["sketch"]["status"] = json!("discarded");
    row["sketch"]["discardedAt"] = json!(ts);
    Ok(json!({"success":true,"discardedCount":count}))
}

pub async fn execute(c: &IIIClient, store: &Store, op: &str, args: &Value) -> Reply {
    fields(
        args,
        match op {
            "sketch-create" => &["title", "description", "expiresInMs", "project"],
            "sketch-add" => &["sketchId", "title", "description", "priority", "dependsOn"],
            "sketch-discard" => &["sketchId"],
            "sketch-promote" => &["sketchId", "project"],
            "sketch-list" => &["status", "project"],
            "sketch-gc" => &[],
            _ => return Err("unknown sketch operation"),
        },
    )?;
    strings(args, &["sketchId", "project", "status"])?;
    if matches!(op, "sketch-add" | "sketch-create") && nonempty(args, "title").is_none() {
        return Err("title required");
    }
    let actions = if op == "sketch-promote" {
        Some(store.action_rows(c).await?)
    } else {
        None
    };
    let mut table = store.sketches.lock(c).await?;
    let now = Utc::now();
    let ts = iso(now);
    if op == "sketch-list" {
        let mut sketches = Vec::new();
        for row in table.data.values() {
            let mut sketch = row["sketch"].clone();
            if ["project", "status"]
                .iter()
                .all(|k| args.get(*k).is_none_or(|v| sketch[*k] == *v))
            {
                sketch["actionCount"] = json!(sketch["actionIds"]
                    .as_array()
                    .ok_or("invalid sketch ids")?
                    .len());
                sketches.push(sketch);
            }
        }
        sketches.sort_unstable_by(|a, b| {
            (b["createdAt"].as_str(), b["id"].as_str())
                .cmp(&(a["createdAt"].as_str(), a["id"].as_str()))
        });
        return Ok(json!({"success":true,"sketches":sketches}));
    }
    if op == "sketch-gc" {
        let keys = table
            .data
            .iter()
            .filter(|(_, r)| {
                r["sketch"]["status"] == "active" && !active(&r["sketch"], now.timestamp_millis())
            })
            .map(|(k, _)| k.clone())
            .collect::<Vec<_>>();
        for key in &keys {
            let mut row = table.data[key].clone();
            discard(&mut row, &ts)?;
            table.set(c, row).await?;
            log_audit(c, "sketch_discard", key).await;
        }
        return Ok(json!({"success":true,"collected":keys.len()}));
    }
    if op == "sketch-create" {
        let row = create(args, now)?;
        let reply = json!({"success":true,"sketch":row["sketch"]});
        table.set(c, row).await?;
        drop(table);
        log_audit(c, "sketch_create", reply["sketch"]["id"].as_str().unwrap()).await;
        return Ok(reply);
    }
    let key = nonempty(args, "sketchId").ok_or("sketchId required")?;
    let Some(mut row) = table.data.get(key).cloned() else {
        return Ok(json!({"success":false,"error":"sketch not found"}));
    };
    if row["sketch"]["status"] != "active" {
        return Ok(json!({"success":false,"error":"sketch is not active"}));
    }
    if op != "sketch-discard" && !active(&row["sketch"], now.timestamp_millis()) {
        return Ok(json!({"success":false,"error":"sketch has expired"}));
    }
    let (reply, audit) = match op {
        "sketch-add" => (add(&mut row, args, &ts)?, "sketch_create"),
        "sketch-promote" => (
            promote(&mut row, nonempty(args, "project"), &ts)?,
            "sketch_promote",
        ),
        _ => (discard(&mut row, &ts)?, "sketch_discard"),
    };
    if reply["success"] != true {
        return Ok(reply);
    }
    table.set(c, row).await?;
    if let Some(mut actions) = actions {
        publish(&mut actions, &table.data[key])?;
    }
    drop(table);
    log_audit(c, audit, key).await;
    Ok(reply)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sketches_are_private_and_dependencies_must_be_local() {
        let now = Utc::now();
        let ts = iso(now);
        let mut row = create(&json!({"title":"test","project":"original"}), now).unwrap();
        let bad = add(
            &mut row,
            &json!({"title":"test","dependsOn":["other"]}),
            &ts,
        )
        .unwrap();
        assert_eq!(bad["success"], false);
        assert!(entries(&row).unwrap().is_empty());
        let build = add(&mut row, &json!({"title":"build"}), &ts).unwrap();
        let check = add(
            &mut row,
            &json!({"title":"verify","dependsOn":[build["action"]["id"]]}),
            &ts,
        )
        .unwrap();
        assert_eq!(check["edges"][0]["targetActionId"], build["action"]["id"]);
        assert_eq!(check["action"]["project"], "original");
        let mut discarded = row.clone();
        assert_eq!(discard(&mut discarded, &ts).unwrap()["discardedCount"], 2);
        assert!(entries(&discarded).unwrap().is_empty());
        let promoted = promote(&mut row, Some("release"), &ts).unwrap();
        assert_eq!(promoted["promotedIds"].as_array().unwrap().len(), 2);
        for draft in entries(&row).unwrap() {
            assert!(draft["action"].get("sketchId").is_none());
            assert_eq!(draft["action"]["project"], "release");
        }
    }
}
