use crate::{
    memory::{log_audit, nonempty, page_number, string_list, Reply},
    records::{active, expires, fields, id, iso, strings, Rows},
    Store,
};
use chrono::{DateTime, Utc};
use iii_sdk::IIIClient;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};

fn edges(row: &Value) -> impl Iterator<Item = &Value> {
    row["edges"].as_array().into_iter().flatten()
}

fn linked(check: &Value) -> impl Iterator<Item = &str> {
    check["linkedActionIds"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
}

fn lease(row: &Value, now: i64) -> Option<&Value> {
    row.get("lease")
        .filter(|l| l["status"] == "active" && active(l, now))
}

pub(crate) fn valid_row(row: &Value) -> bool {
    let Some(key) = nonempty(row, "id") else {
        return false;
    };
    row["action"]["id"] == key
        && row["edges"].is_array()
        && row.get("lease").is_none_or(|lease| {
            lease["actionId"] == key
                && nonempty(lease, "agentId").is_some()
                && nonempty(lease, "id").is_some()
                && nonempty(lease, "expiresAt")
                    .is_some_and(|v| DateTime::parse_from_rfc3339(v).is_ok())
        })
}

fn terminal(action: &Value) -> bool {
    matches!(action["status"].as_str(), Some("done" | "cancelled"))
}

fn ready(row: &Value, actions: &BTreeMap<String, Value>, gates: &HashSet<&str>) -> bool {
    !gates.contains(row["id"].as_str().unwrap_or_default())
        && edges(row)
            .filter(|e| matches!(e["type"].as_str(), Some("requires" | "gated_by")))
            .all(|e| {
                e["targetActionId"]
                    .as_str()
                    .and_then(|id| actions.get(id))
                    .is_some_and(|target| target["action"]["status"] == "done")
            })
}

pub(crate) fn view(
    row: &Value,
    actions: &BTreeMap<String, Value>,
    gates: &HashSet<&str>,
    now: i64,
) -> Value {
    let mut action = row["action"].clone();
    if !terminal(&action) {
        if let Some(held) = lease(row, now) {
            action["status"] = json!("active");
            action["assignedTo"] = held["agentId"].clone();
        } else if !ready(row, actions, gates) {
            action["status"] = json!("blocked");
        }
    }
    action
}

fn make_edge(source: &str, args: &Value, actions: &Rows, ts: &str) -> Reply {
    let target = nonempty(args, "targetActionId").ok_or("targetActionId required")?;
    if source == target || !actions.data.contains_key(target) {
        return Err("invalid edge target");
    }
    let kind = nonempty(args, "type")
        .filter(|k| {
            matches!(
                *k,
                "requires" | "unlocks" | "spawned_by" | "gated_by" | "conflicts_with"
            )
        })
        .ok_or("invalid edge type")?;
    let mut edge = json!({"id":id("ae"),"createdAt":ts,"sourceActionId":source,"targetActionId":target,"type":kind});
    if let Some(meta) = args.get("metadata") {
        if !meta.is_object() {
            return Err("metadata must be an object");
        }
        edge["metadata"] = meta.clone();
    }
    Ok(edge)
}

pub(crate) fn patch(action: &mut Value, args: &Value, ts: &str) -> Result<(), &'static str> {
    if let Some(priority) = args.get("priority") {
        action["priority"] = json!(priority
            .as_i64()
            .ok_or("integer priority required")?
            .clamp(1, 10));
    }
    if let Some(status) = args.get("status") {
        if !matches!(
            status.as_str(),
            Some("pending" | "active" | "blocked" | "done" | "cancelled")
        ) {
            return Err("invalid action status");
        }
        action["status"] = status.clone();
    }
    for k in [
        "title",
        "description",
        "result",
        "assignedTo",
        "project",
        "parentId",
    ] {
        if let Some(v) = args.get(k) {
            let s = v.as_str().ok_or("string required")?.trim();
            if s.len() > 65536 || (s.is_empty() && !matches!(k, "description" | "result")) {
                return Err("invalid action text");
            }
            action[k] = json!(s);
        }
    }
    for k in ["tags", "sourceObservationIds", "sourceMemoryIds"] {
        if args.get(k).is_some() {
            action[k] = json!(string_list(args.get(k))?);
        }
    }
    action["updatedAt"] = json!(ts);
    Ok(())
}

fn create(args: &Value, actions: &Rows, ts: &str) -> Reply {
    fields(
        args,
        &[
            "title",
            "description",
            "priority",
            "project",
            "tags",
            "createdBy",
            "agentId",
            "parentId",
            "edges",
            "requires",
            "sourceMemoryIds",
            "sourceObservationIds",
        ],
    )?;
    nonempty(args, "title").ok_or("title required")?;
    strings(args, &["createdBy", "agentId", "parentId"])?;
    if nonempty(args, "parentId").is_some_and(|id| !actions.data.contains_key(id)) {
        return Err("parent action not found");
    }
    let key = id("act");
    let creator = nonempty(args, "createdBy")
        .or_else(|| nonempty(args, "agentId"))
        .unwrap_or("unknown");
    if creator.encode_utf16().count() > 128 {
        return Err("agentId too long");
    }
    let mut action = json!({"id":key,"createdAt":ts,"status":"pending","priority":5,"createdBy":creator,
        "description":"","tags":[],"sourceObservationIds":[],"sourceMemoryIds":[]});
    patch(&mut action, args, ts)?;
    let mut links = Vec::new();
    if let Some(list) = args.get("edges") {
        for edge in list.as_array().ok_or("edges array required")? {
            fields(edge, &["targetActionId", "type", "metadata"])?;
            links.push(make_edge(&key, edge, actions, ts)?);
        }
    }
    for target in string_list(args.get("requires"))? {
        links.push(make_edge(
            &key,
            &json!({"type":"requires","targetActionId":target}),
            actions,
            ts,
        )?);
    }
    Ok(json!({"id":key,"action":action,"edges":links}))
}

fn frontier(actions: &Rows, gates: &HashSet<&str>, args: &Value, next: bool, now: i64) -> Reply {
    fields(
        args,
        &["project", "agentId", "limit", "includeLeasedByOthers"],
    )?;
    let limit = if next {
        1
    } else {
        page_number(args, "limit", 20)?.min(500)
    };
    if limit == 0 {
        return Err("limit must be positive");
    }
    let mut conflicts = HashSet::new();
    for (key, row) in &actions.data {
        for edge in edges(row).filter(|e| e["type"] == "conflicts_with") {
            let Some(target) = edge["targetActionId"].as_str() else {
                continue;
            };
            let busy = |r: &Value| r["action"]["status"] == "active" || lease(r, now).is_some();
            if busy(row) {
                conflicts.insert(target);
            }
            if actions.data.get(target).is_some_and(busy) {
                conflicts.insert(key.as_str());
            }
        }
    }
    let mut candidates = Vec::new();
    for (key, row) in &actions.data {
        if conflicts.contains(key.as_str())
            || args
                .get("project")
                .is_some_and(|p| row["action"]["project"] != *p)
        {
            continue;
        }
        let action = view(row, &actions.data, gates, now);
        if terminal(&action) || action["status"] == "blocked" {
            continue;
        }
        let held = lease(row, now);
        if held.is_some_and(|l| args.get("agentId").is_some_and(|a| l["agentId"] != *a))
            && args["includeLeasedByOthers"] != true
        {
            continue;
        }
        let created = nonempty(&action, "createdAt")
            .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
            .map_or(now, |t| t.timestamp_millis());
        let mut score = action["priority"].as_f64().unwrap_or(5.) * 10.
            + ((now - created) as f64 / 7200000.).min(20.);
        score += edges(row).filter(|e| e["type"] == "unlocks").count() as f64 * 5.;
        if edges(row).any(|e| e["type"] == "spawned_by") {
            score += 3.;
        }
        if action["status"] == "active" {
            score += 15.;
        }
        candidates.push(((score * 100.).round() / 100., key, held.is_some(), action));
    }
    candidates.sort_unstable_by(|a, b| b.0.total_cmp(&a.0).then_with(|| a.1.cmp(b.1)));
    let total = actions.data.len();
    let count = candidates.len();
    if next {
        let Some((score, _, _, a)) = candidates.first() else {
            return Ok(
                json!({"success":true,"suggestion":null,"message":"No actionable work found","totalActions":total}),
            );
        };
        let message = format!(
            "Suggested: {} (priority {}, score {score:.2})",
            a["title"].as_str().unwrap_or_default(),
            a["priority"]
        );
        return Ok(
            json!({"success":true,"suggestion":{"actionId":a["id"],"title":a["title"],"description":a["description"],
            "priority":a["priority"],"score":score,"tags":a["tags"]},"message":message,"totalActions":total,"totalUnblocked":count}),
        );
    }
    let results=candidates.into_iter().take(limit).map(|(score,_,leased,action)|json!({"action":action,"score":score,"blockers":[],"leased":leased})).collect::<Vec<_>>();
    Ok(json!({"success":true,"frontier":results,"totalActions":total,"totalUnblocked":count}))
}

fn read(
    actions: &Rows,
    checks: &Rows,
    sentinels: &Rows,
    gates: &HashSet<&str>,
    args: &Value,
    now: i64,
    single: bool,
) -> Reply {
    if single {
        fields(args, &["actionId"])?;
        let key = nonempty(args, "actionId").ok_or("actionId required")?;
        let Some(row) = actions.data.get(key) else {
            return Ok(json!({"success":false,"error":"action not found"}));
        };
        let action = view(row, &actions.data, gates, now);
        let children = actions
            .data
            .values()
            .filter(|r| r["action"]["parentId"] == key)
            .map(|r| view(r, &actions.data, gates, now))
            .collect::<Vec<_>>();
        let mut links = actions
            .data
            .values()
            .flat_map(edges)
            .filter(|e| e["sourceActionId"] == key || e["targetActionId"] == key)
            .cloned()
            .collect::<Vec<_>>();
        for (cid, cp) in checks.data.iter().chain(sentinels.data.iter()) {
            if linked(cp).any(|k| k == key) {
                links.push(json!({"id":format!("ae_{cid}_{key}"),"type":"gated_by","sourceActionId":key,"targetActionId":cid,"createdAt":cp["createdAt"]}));
            }
        }
        return Ok(json!({"success":true,"action":action,"edges":links,"children":children}));
    }
    fields(
        args,
        &["status", "project", "parentId", "tags", "cursor", "limit"],
    )?;
    strings(args, &["status", "parentId", "cursor"])?;
    let tags = string_list(args.get("tags"))?;
    let projected = actions
        .data
        .values()
        .map(|r| view(r, &actions.data, gates, now))
        .filter(|a| {
            ["status", "project", "parentId"]
                .iter()
                .all(|k| args.get(*k).is_none_or(|v| a[*k] == *v))
                && (tags.is_empty()
                    || a["tags"]
                        .as_array()
                        .is_some_and(|items| items.iter().any(|v| tags.iter().any(|t| v == t))))
        })
        .collect::<Vec<_>>();
    let mut page = projected.iter().collect::<Vec<_>>();
    let mut paging = args.clone();
    paging["limit"] = json!(page_number(args, "limit", 50)?.max(1));
    let cursor = crate::sessions::paginate(&mut page, &paging, "updatedAt", 500)?;
    Ok(json!({"success":true,"actions":page,"nextCursor":cursor}))
}

pub(crate) fn gates<'a>(
    checks: &'a Rows,
    sentinels: &'a Rows,
    skip: Option<&str>,
) -> HashSet<&'a str> {
    checks
        .data
        .values()
        .filter(|cp| cp["status"] != "passed")
        .chain(
            sentinels
                .data
                .values()
                .filter(|s| s["status"] != "triggered"),
        )
        .filter(|gate| skip.is_none_or(|key| gate["id"] != key))
        .flat_map(linked)
        .collect()
}

pub(crate) fn unblocked(
    gate: &Value,
    actions: &Rows,
    checks: &Rows,
    sentinels: &Rows,
    now: i64,
) -> usize {
    let others = gates(checks, sentinels, gate["id"].as_str());
    linked(gate)
        .filter_map(|k| actions.data.get(k))
        .filter(|r| view(r, &actions.data, &others, now)["status"] == "pending")
        .count()
}

pub(crate) fn linked_ids<'a>(
    actions: &Rows,
    args: &'a Value,
) -> Result<Vec<&'a str>, &'static str> {
    let links = string_list(args.get("linkedActionIds"))?;
    let mut seen = HashSet::new();
    for key in &links {
        if !seen.insert(*key) || !actions.data.contains_key(*key) {
            return Err("invalid linked action");
        }
    }
    Ok(links)
}

async fn checkpoint(
    c: &IIIClient,
    actions: &Rows,
    checks: &mut Rows,
    sentinels: &Rows,
    op: &str,
    args: &Value,
    now: DateTime<Utc>,
) -> Reply {
    strings(
        args,
        &["name", "type", "status", "resolvedBy", "checkpointId"],
    )?;
    let ts = iso(now);
    if op == "checkpoint-list" {
        fields(args, &["type", "status"])?;
        let mut rows = checks.data.values().cloned().collect::<Vec<_>>();
        for cp in &mut rows {
            if cp["status"] == "pending" && !active(cp, now.timestamp_millis()) {
                cp["status"] = json!("expired");
            }
        }
        rows.retain(|r| {
            ["status", "type"]
                .iter()
                .all(|k| args.get(*k).is_none_or(|v| r[*k] == *v))
        });
        rows.sort_unstable_by(|a, b| {
            b["createdAt"]
                .as_str()
                .cmp(&a["createdAt"].as_str())
                .then_with(|| b["id"].as_str().cmp(&a["id"].as_str()))
        });
        return Ok(json!({"success":true,"checkpoints":rows}));
    }
    let mut count = 0;
    let row = if op == "checkpoint-create" {
        fields(
            args,
            &[
                "name",
                "type",
                "description",
                "linkedActionIds",
                "expiresInMs",
            ],
        )?;
        let name = nonempty(args, "name").ok_or("name required")?;
        let kind = nonempty(args, "type").unwrap_or("external");
        if !matches!(kind, "ci" | "approval" | "deploy" | "external" | "timer") {
            return Err("invalid checkpoint type");
        }
        let description = args
            .get("description")
            .map_or(Some(""), Value::as_str)
            .ok_or("invalid description")?;
        let links = linked_ids(actions, args)?;
        let mut row = json!({"id":id("ckpt"),"name":name,"type":kind,"description":description.trim(),"linkedActionIds":links,"createdAt":ts,"status":"pending"});
        if let Some(ms) = args.get("expiresInMs") {
            row["expiresAt"] = expires(now, ms)?;
        }
        row
    } else {
        fields(args, &["checkpointId", "status", "resolvedBy", "result"])?;
        let key = nonempty(args, "checkpointId").ok_or("checkpointId required")?;
        let status = nonempty(args, "status")
            .filter(|s| matches!(*s, "passed" | "failed"))
            .ok_or("invalid status")?;
        let Some(mut cp) = checks.data.get(key).cloned() else {
            return Ok(json!({"success":false,"error":"checkpoint not found"}));
        };
        if cp["status"] != "pending" {
            return Ok(json!({"success":false,"error":"checkpoint already resolved"}));
        }
        if !active(&cp, now.timestamp_millis()) {
            return Ok(json!({"success":false,"error":"checkpoint already expired"}));
        }
        cp["status"] = json!(status);
        cp["resolvedAt"] = json!(ts);
        for k in ["result", "resolvedBy"] {
            if let Some(v) = args.get(k) {
                cp[k] = v.clone();
            }
        }
        if status == "passed" {
            count = unblocked(&cp, actions, checks, sentinels, now.timestamp_millis());
        }
        cp
    };
    checks.set(c, row.clone()).await?;
    log_audit(c, "checkpoint_resolve", row["id"].as_str().unwrap()).await;
    let mut reply = json!({"success":true,"checkpoint":row});
    if op == "checkpoint-resolve" {
        reply["unblockedCount"] = json!(count);
    }
    Ok(reply)
}

fn lease_op(row: &mut Value, op: &str, args: &Value, now: DateTime<Utc>, blocked: bool) -> Reply {
    let agent = nonempty(args, "agentId").ok_or("agentId required")?;
    let ttl = args
        .get("ttlMs")
        .map_or(Some(600000), Value::as_i64)
        .filter(|n| *n > 0)
        .ok_or("invalid ttlMs")?
        .min(3600000);
    let ts = iso(now);
    let current = lease(row, now.timestamp_millis());
    if op == "lease-acquire" {
        fields(args, &["actionId", "agentId", "ttlMs"])?;
        if terminal(&row["action"]) {
            return Ok(json!({"success":false,"error":"action already completed"}));
        }
        if let Some(lease) = current {
            if lease["agentId"] == agent {
                return Ok(
                    json!({"success":true,"lease":lease,"renewed":false,"message":"Already holding this lease"}),
                );
            }
            return Ok(
                json!({"success":false,"error":"action already leased","heldBy":lease["agentId"],"expiresAt":lease["expiresAt"]}),
            );
        }
        if blocked {
            return Ok(json!({"success":false,"error":"action is blocked"}));
        }
        row["lease"] = json!({"id":id("lse"),"agentId":agent,"actionId":row["id"],"status":"active","acquiredAt":ts,"expiresAt":expires(now,&json!(ttl))?});
        row["action"]["updatedAt"] = json!(ts);
        return Ok(json!({"success":true,"lease":row["lease"],"renewed":false}));
    }
    if op == "lease-renew" {
        fields(args, &["actionId", "agentId", "ttlMs"])?;
        let Some(held) = current.filter(|l| l["agentId"] == agent) else {
            return Ok(json!({"success":false,"error":"no active (non-expired) lease to renew"}));
        };
        let expiry = DateTime::parse_from_rfc3339(
            nonempty(held, "expiresAt").ok_or("invalid lease expiry")?,
        )
        .map_err(|_| "invalid lease expiry")?
        .with_timezone(&Utc);
        row["lease"]["expiresAt"] = expires(expiry, &json!(ttl))?;
        row["lease"]["renewedAt"] = json!(ts);
        return Ok(json!({"success":true,"lease":row["lease"]}));
    }
    fields(args, &["actionId", "agentId", "leaseId", "result"])?;
    strings(args, &["leaseId"])?;
    if args.get("result").is_some_and(|v| !v.is_string()) {
        return Err("result must be a string");
    }
    if current.is_none_or(|l| {
        l["agentId"] != agent || args.get("leaseId").is_some_and(|id| l["id"] != *id)
    }) {
        return Ok(json!({"success":false,"error":"no active lease found for this agent"}));
    }
    row.as_object_mut().unwrap().remove("lease");
    let action = &mut row["action"];
    action["updatedAt"] = json!(ts);
    action.as_object_mut().unwrap().remove("assignedTo");
    if let Some(result) = args["result"].as_str().filter(|s| !s.is_empty()) {
        action["result"] = json!(result);
        action["status"] = json!("done");
    } else {
        action["status"] = json!("pending");
    }
    Ok(json!({"success":true,"released":true}))
}

pub async fn execute(c: &IIIClient, store: &Store, op: &str, args: &Value) -> Reply {
    // A single persisted row owns both the action's outgoing edges and its
    // lease. A restart cannot replay only one side of a successful claim.
    let mut actions = store.action_rows(c).await?;
    let mut checks = store.checkpoints.lock(c).await?;
    let mut sentinels = store.sentinels.lock(c).await?;
    let now = Utc::now();
    if op == "sentinel-check" {
        fields(args, &[])?;
        return crate::sentinels::check(c, store, &mut sentinels, now).await;
    }
    if op.starts_with("sentinel-") {
        let result =
            crate::sentinels::execute(c, &actions, &checks, &mut sentinels, op, args, now).await?;
        if result["sentinel"]["type"] == "timer" {
            store.sentinel_changed.notify_one();
        }
        return Ok(result);
    }
    if !sentinels.data.is_empty() {
        crate::sentinels::refresh(c, &mut sentinels, now).await?;
    }
    if op.starts_with("checkpoint-") {
        return checkpoint(c, &actions, &mut checks, &sentinels, op, args, now).await;
    }
    let blockers = gates(&checks, &sentinels, None);
    let millis = now.timestamp_millis();
    if matches!(op, "frontier" | "next") {
        return frontier(&actions, &blockers, args, op == "next", millis);
    }
    if matches!(op, "action-list" | "action-get") {
        return read(
            &actions,
            &checks,
            &sentinels,
            &blockers,
            args,
            millis,
            op == "action-get",
        );
    }
    let ts = iso(now);
    let (row, reply, audit) = if op == "action-create" {
        let row = create(args, &actions, &ts)?;
        let action = view(&row, &actions.data, &blockers, millis);
        let reply = json!({"success":true,"action":action,"edges":row["edges"]});
        (row, reply, "action_create")
    } else {
        let key = nonempty(
            args,
            if op == "action-edge-create" {
                "sourceActionId"
            } else {
                "actionId"
            },
        )
        .ok_or("actionId required")?;
        let Some(mut row) = actions.data.get(key).cloned() else {
            if op == "action-edge-create" {
                return Err("source action not found");
            }
            return Ok(json!({"success":false,"error":"action not found"}));
        };
        if op == "action-update" {
            fields(
                args,
                &[
                    "actionId",
                    "status",
                    "title",
                    "description",
                    "priority",
                    "assignedTo",
                    "result",
                    "tags",
                ],
            )?;
            if lease(&row, millis).is_some() {
                return Ok(json!({"success":false,"error":"action already leased"}));
            }
            patch(&mut row["action"], args, &ts)?;
            let action = view(&row, &actions.data, &blockers, millis);
            (
                row,
                json!({"success":true,"action":action}),
                "action_update",
            )
        } else if op == "action-edge-create" {
            fields(
                args,
                &["sourceActionId", "targetActionId", "type", "metadata"],
            )?;
            let edge = make_edge(key, args, &actions, &ts)?;
            row["edges"]
                .as_array_mut()
                .ok_or("invalid stored edges")?
                .push(edge.clone());
            (row, json!({"success":true,"edge":edge}), "action_create")
        } else {
            let blocked =
                row["action"]["status"] == "blocked" || !ready(&row, &actions.data, &blockers);
            let result = lease_op(&mut row, op, args, now, blocked)?;
            if result["success"] != true || result.get("message").is_some() {
                return Ok(result);
            }
            (
                row,
                result,
                match op {
                    "lease-acquire" => "lease_acquire",
                    "lease-renew" => "lease_renew",
                    _ => "lease_release",
                },
            )
        }
    };
    let key = row["id"].as_str().unwrap().to_owned();
    actions.set(c, row).await?;
    drop(sentinels);
    drop(checks);
    drop(actions);
    log_audit(c, audit, &key).await;
    Ok(reply)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reject_malformed_state_before_claiming() {
        let mut row = json!({"id":"a","action":{"id":"a"},"edges":[]});
        assert!(valid_row(&row));
        row["lease"] = json!({"id":"l","actionId":"a","agentId":"ada","status":"active"});
        assert!(!valid_row(&row));
        row["lease"]["expiresAt"] = json!("2027-02-01T00:00:00Z");
        assert!(valid_row(&row));
        row["lease"]["actionId"] = json!("other");
        assert!(!valid_row(&row));
    }

    #[test]
    fn expiry_and_identity_are_authoritative() {
        let now = Utc::now();
        let mut row = json!({"id":"a","action":{"id":"a","status":"pending"},"edges":[]});
        let args = json!({"actionId":"a","agentId":"ben","ttlMs":20});
        let first = lease_op(&mut row, "lease-acquire", &args, now, false).unwrap();
        assert_eq!(first["success"], true);
        let other = json!({"actionId":"a","agentId":"ada"});
        assert_eq!(
            lease_op(&mut row, "lease-acquire", &other, now, false).unwrap()["success"],
            false
        );
        let after = now + chrono::Duration::milliseconds(20);
        assert_eq!(
            lease_op(&mut row, "lease-acquire", &other, after, false).unwrap()["success"],
            true
        );
        let stale = json!({"actionId":"a","agentId":"ada","leaseId":first["lease"]["id"]});
        assert_eq!(
            lease_op(&mut row, "lease-release", &stale, after, false).unwrap()["success"],
            false
        );
        let good = json!({"actionId":"a","agentId":"ada","result":"all done"});
        assert_eq!(
            lease_op(&mut row, "lease-release", &good, after, false).unwrap()["success"],
            true
        );
        assert_eq!(row["action"]["status"], "done");
    }
    #[test]
    fn all_gates_and_dependencies_must_clear() {
        let row = json!({"id":"a","action":{"id":"a","status":"pending"},"edges":[{"type":"requires","targetActionId":"b"}]});
        let mut actions = BTreeMap::new();
        let gates = HashSet::from(["a"]);
        assert!(!ready(&row, &actions, &HashSet::new()));
        actions.insert("b".to_string(), json!({"action":{"status":"done"}}));
        assert!(!ready(&row, &actions, &gates));
        assert!(ready(&row, &actions, &HashSet::new()));
    }
}
