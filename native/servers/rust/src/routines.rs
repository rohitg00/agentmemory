use crate::{
    memory::{log_audit, nonempty, page_number, string_list, visible, Reply},
    records::{fields, id, iso, strings, Rows},
    workspace::redact,
    Store,
};
use chrono::{DateTime, Utc};
use iii_sdk::IIIClient;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};

#[path = "routines_crystals.rs"]
mod crystals;
#[path = "lesson_review.rs"]
mod review;

fn attr<'a>(row: &'a Value, name: &str) -> &'a str {
    row[name].as_str().unwrap_or("")
}

fn values<'a>(v: &'a Value, k: &str) -> Result<Vec<&'a str>, &'static str> {
    if v.get(k).is_some_and(|a| !a.is_array()) {
        return Err("array required");
    }
    string_list(v.get(k))
}

fn template(v: &Value) -> Result<(), &'static str> {
    fields(v, &["title", "description", "tags", "priority", "project"])?;
    values(v, "tags")?;
    crate::actions::patch(&mut json!({}), v, "")?;
    Ok(())
}

fn definition(args: &Value, ts: &str) -> Reply {
    fields(
        args,
        &[
            "name",
            "description",
            "tags",
            "steps",
            "frozen",
            "sourceProceduralIds",
        ],
    )?;
    let name = nonempty(args, "name").ok_or("name required")?;
    let description = args
        .get("description")
        .map_or(Some(""), Value::as_str)
        .ok_or("invalid description")?;
    let frozen = args
        .get("frozen")
        .map_or(Some(true), Value::as_bool)
        .ok_or("invalid frozen")?;
    let steps = args["steps"]
        .as_array()
        .filter(|a| (1..=128).contains(&a.len()))
        .ok_or("expected 1 to 128 steps")?;
    let mut normalized = Vec::new();
    let mut order_map = BTreeMap::new();
    for (i, v) in steps.iter().enumerate() {
        fields(
            v,
            &[
                "order",
                "title",
                "description",
                "actionTemplate",
                "dependsOn",
            ],
        )?;
        let order = v
            .get("order")
            .map_or(Some(i as u64), Value::as_u64)
            .filter(|n| *n <= 9_007_199_254_740_991)
            .ok_or("invalid step order")?;
        let title = nonempty(v, "title").ok_or("step title required")?;
        let desc = v
            .get("description")
            .map_or(Some(""), Value::as_str)
            .ok_or("invalid step description")?;
        let tpl = v
            .get("actionTemplate")
            .cloned()
            .unwrap_or_else(|| json!({}));
        template(&tpl)?;
        let deps = v.get("dependsOn").cloned().unwrap_or_else(|| json!([]));
        let links = deps
            .as_array()
            .filter(|v| v.len() <= 128)
            .ok_or("invalid dependencies")?
            .iter()
            .map(|d| d.as_u64().ok_or("invalid order"))
            .collect::<Result<HashSet<_>, _>>()?;
        if links.len() != deps.as_array().unwrap().len() || order_map.insert(order, links).is_some()
        {
            return Err("duplicate step order or dependency");
        }
        normalized.push(json!({"order":order,"title":title,"description":desc,"actionTemplate":tpl,"dependsOn":deps}));
    }
    let mut done = HashSet::new();
    while !order_map.is_empty() {
        let n = order_map.len();
        order_map.retain(|order, deps| {
            if deps.is_subset(&done) {
                done.insert(*order);
                false
            } else {
                true
            }
        });
        if n == order_map.len() {
            return Err("cyclic or unknown dependency");
        }
    }
    Ok(
        json!({"id":id("rtn"),"name":name,"description":description.trim(),"steps":normalized,"createdAt":ts,"updatedAt":ts,"frozen":frozen,"tags":values(args,"tags")?,"sourceProceduralIds":values(args,"sourceProceduralIds")?}),
    )
}

fn start(routine: &Value, args: &Value, ts: &str) -> Reply {
    fields(args, &["routineId", "project", "initiatedBy", "overrides"])?;
    let steps = routine["steps"].as_array().ok_or("invalid routine")?;
    let keys: BTreeMap<_, _> = steps
        .iter()
        .map(|s| (s["order"].to_string(), id("act")))
        .collect();
    if let Some(overrides) = args.get("overrides") {
        for (key, value) in overrides.as_object().ok_or("overrides must be an object")? {
            if !keys.contains_key(key) || value.get("project").is_some() {
                return Err("invalid override");
            }
            template(value)?;
        }
    }
    let routine_id = attr(routine, "id");
    let mut rows = Vec::new();
    let mut action_ids = Vec::new();
    let mut statuses = json!({});
    for s in steps {
        let order = s["order"].to_string();
        let key = &keys[&order];
        let mut action = json!({"id":key,"title":s["title"],"description":s["description"],"createdAt":ts,"status":"pending","priority":5,"createdBy":nonempty(args,"initiatedBy").unwrap_or("routine"),"metadata":{"routineId":routine_id,"stepOrder":s["order"]},"sourceObservationIds":[],"sourceMemoryIds":[]});
        let mut tags = Vec::new();
        for part in [&s["actionTemplate"], &args["overrides"][&order]] {
            if !part.is_null() {
                crate::actions::patch(&mut action, part, ts)?;
                tags.extend(values(part, "tags")?);
            }
        }
        let tag = format!("routine:{routine_id}");
        tags.push(&tag);
        action["tags"] = json!(tags);
        if let Some(p) = args.get("project") {
            action["project"] = p.clone();
        }
        let mut edges = Vec::new();
        for dep in s["dependsOn"].as_array().ok_or("invalid dependencies")? {
            let target = keys.get(&dep.to_string()).ok_or("unknown dependency")?;
            edges.push(json!({"id":id("ae"),"type":"requires","sourceActionId":key,"targetActionId":target,"createdAt":ts}));
        }
        statuses[order] = json!("pending");
        rows.push(json!({"id":key,"action":action,"edges":edges}));
        action_ids.push(key);
    }
    let key = id("run");
    let run = json!({"id":key,"routineId":routine_id,"startedAt":ts,"status":"running","actionIds":action_ids,"stepStatus":statuses,"initiatedBy":nonempty(args,"initiatedBy").unwrap_or("unknown")});
    Ok(json!({"id":key,"run":run,"rows":rows}))
}

fn status(run: &mut Value, actions: &Rows, gates: &HashSet<&str>, now: i64, ts: &str) -> Reply {
    let mut list = Vec::new();
    let mut counts = json!({"done":0,"active":0,"pending":0,"blocked":0,"cancelled":0});
    for key in string_list(run.get("actionIds"))?
        .into_iter()
        .map(str::to_string)
        .collect::<Vec<_>>()
    {
        let row = actions.data.get(&key).ok_or("missing action")?;
        let action = crate::actions::view(row, &actions.data, gates, now);
        let state = attr(&action, "status");
        let count = counts[state].as_u64().ok_or("invalid state")?;
        counts[state] = json!(count + 1);
        let order = action["metadata"]["stepOrder"].to_string();
        run["stepStatus"][order] = json!(match state {
            "cancelled" => "failed",
            "blocked" => "pending",
            _ => state,
        });
        list.push(json!({"actionId":key,"title":action["title"],"status":state}));
    }
    counts["total"] = json!(list.len());
    if run["status"] == "running" {
        if counts["done"] == counts["total"] {
            run["status"] = json!("completed");
            run["completedAt"] = json!(ts);
        } else if counts["cancelled"] != 0 {
            run["status"] = json!("failed");
        }
    }
    Ok(json!({"success":true,"run":run,"actions":list,"progress":counts}))
}

async fn derived(store: &Store, op: &str, args: &Value) -> Reply {
    let limit = page_number(args, "limit", 50)?;
    if !(1..=500).contains(&limit) {
        return Err("invalid limit");
    }
    if op == "generate-rules" {
        fields(args, &["project", "limit", "review"])?;
        if args.get("review").is_some_and(|v| v != false) {
            return Err("review must be a boolean");
        }
        let patterns = crate::prompts::patterns(store, attr(args, "project"), limit).await?;
        let mut rules = Vec::new();
        for p in patterns["patterns"].as_array().ok_or("invalid patterns")? {
            let n = p["frequency"].as_u64().unwrap_or(0);
            match attr(p, "type") {
                "co_change" if n >= 4 => rules.push(format!(
                    "When modifying {}, also check {} (co-changed {n} times).",
                    p["files"][0].as_str().unwrap_or(""),
                    p["files"][1].as_str().unwrap_or("")
                )),
                "error_repeat" if n >= 3 => rules.push(format!(
                    "Watch for: {} (occurred {n} times across {} sessions).",
                    attr(p, "description"),
                    p["sessions"].as_array().map_or(0, Vec::len)
                )),
                _ => (),
            }
        }
        return Ok(json!({"rules":rules}));
    }
    fields(args, &["project", "limit", "agentId"])?;
    let memories = store.memories.read().await;
    let now = Utc::now().timestamp_millis();
    let mut rows = memories
        .rows
        .values()
        .filter(|row| {
            row.get("sessionId").is_none()
                && visible(row, args, now)
                && (if op == "procedural" {
                    row["type"] == "workflow"
                } else {
                    row["type"] == "fact"
                })
        })
        .collect::<Vec<_>>();
    rows.sort_unstable_by_key(|r| std::cmp::Reverse((attr(r, "createdAt"), attr(r, "id"))));
    let mut result = Vec::new();
    for r in rows.into_iter().take(limit) {
        let mut out = json!({"id":r["id"],"createdAt":r["createdAt"],"updatedAt":r["updatedAt"],"strength":r["strength"],"sourceSessionIds":r["sessionIds"].as_array().cloned().unwrap_or_default(),"sourceMemoryIds":[r["id"]]});
        if op == "semantic" {
            out["fact"] = r["content"].clone();
            out["confidence"] = json!(r["strength"].as_f64().unwrap_or(0.0) / 10.0);
            out["accessCount"] = json!(0);
            out["lastAccessedAt"] = r["updatedAt"].clone();
        } else {
            out["name"] = r["title"].clone();
            out["steps"] = json!(attr(r, "content")
                .lines()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>());
            out["triggerCondition"] = r["title"].clone();
            out["frequency"] = json!(1);
            for k in ["project", "agentId"] {
                if let Some(v) = r.get(k) {
                    out[k] = v.clone();
                }
            }
        }
        result.push(out);
    }
    Ok(json!({(op):result}))
}
pub async fn execute(c: &IIIClient, store: &Store, op: &str, args: &Value) -> Reply {
    strings(
        args,
        &[
            "project",
            "agentId",
            "routineId",
            "runId",
            "initiatedBy",
            "sessionId",
            "crystalId",
        ],
    )?;
    if op == "generate-rules" && args["review"] == true {
        return Box::pin(review::preview(c, store, args)).await;
    }
    if matches!(op, "semantic" | "procedural" | "generate-rules") {
        return derived(store, op, args).await;
    }
    if op.starts_with("crystals") {
        return Box::pin(crystals::execute(c, store, op, args)).await;
    }
    let mut actions = if matches!(op, "routines/run" | "routines/status") {
        Some(store.action_rows(c).await?)
    } else {
        None
    };
    let mut table = store.routines.lock(c).await?;
    let ts = iso(Utc::now());
    match op {
        "routines-list" => {
            fields(args, &["frozen"])?;
            let frozen = match args.get("frozen") {
                None => None,
                Some(v) if v == "true" => Some(true),
                Some(v) if v == "false" => Some(false),
                _ => return Err("invalid frozen"),
            };
            let mut routines = table
                .data
                .values()
                .filter(|v| v.get("steps").is_some() && frozen.is_none_or(|f| v["frozen"] == f))
                .collect::<Vec<_>>();
            routines
                .sort_unstable_by_key(|r| std::cmp::Reverse((attr(r, "updatedAt"), attr(r, "id"))));
            Ok(json!({"success":true,"routines":routines}))
        }
        "routines-create" => {
            let row = definition(args, &ts)?;
            let result = json!({"success":true,"routine":row});
            table.set(c, row).await?;
            log_audit(c, "routine_create", attr(&result["routine"], "id")).await;
            Ok(result)
        }
        "routines/run" => {
            let routine = table
                .data
                .get(attr(args, "routineId"))
                .filter(|r| r.get("steps").is_some())
                .ok_or("routine not found")?;
            let row = start(routine, args, &ts)?;
            let key = attr(&row, "id").to_string();
            let result = json!({"success":true,"run":row["run"],"actionsCreated":row["rows"].as_array().unwrap().len()});
            table.set(c, row).await?;
            crate::sketches::publish(&mut actions.unwrap(), &table.data[&key])?;
            log_audit(c, "routine_run", &key).await;
            Ok(result)
        }
        "routines/status" => {
            fields(args, &["runId"])?;
            nonempty(args, "runId").ok_or("runId required")?;
            let Some(mut row) = table
                .data
                .get(attr(args, "runId"))
                .filter(|r| r.get("run").is_some())
                .cloned()
            else {
                return Ok(json!({"success":false,"error":"run not found"}));
            };
            let checks = store.checkpoints.lock(c).await?;
            let mut sentinels = store.sentinels.lock(c).await?;
            let now = Utc::now();
            if !sentinels.data.is_empty() {
                crate::sentinels::refresh(c, &mut sentinels, now).await?;
            }
            let gates = crate::actions::gates(&checks, &sentinels, None);
            let reply = status(
                &mut row["run"],
                &actions.take().unwrap(),
                &gates,
                now.timestamp_millis(),
                &ts,
            )?;
            if table.data[attr(args, "runId")] != row {
                table.set(c, row).await?;
            }
            Ok(reply)
        }
        _ => Err("unknown routine operation"),
    }
}
