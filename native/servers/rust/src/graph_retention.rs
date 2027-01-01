use super::*;

#[derive(Default)]
struct Sweep {
    expired: Vec<String>,
    older: Vec<String>,
    duplicates: Vec<(String, String)>,
    low: Vec<String>,
    cap: Vec<String>,
    stale: Vec<String>,
}
fn plan(history: &crate::sessions::History, index: &Index, evict: bool, now: i64) -> Sweep {
    let mut plan = Sweep::default();
    let mut stale = BTreeSet::new();
    if evict {
        for s in history
            .sessions()
            .filter(|s| s["status"] == "active" && ts(s, "startedAt") < now - 30 * DAY)
        {
            if let Some(id) = nonempty(s, "id") {
                stale.insert(id);
            }
        }
    }
    let mut groups = BTreeMap::new();
    let mut recent = Vec::new();
    for (id, row) in &index.rows {
        if let Some(sid) = nonempty(row, "sessionId") {
            let at = ts(row, "timestamp");
            if at >= now - 30 * DAY {
                stale.remove(sid);
            }
            let importance = row["importance"].as_i64().unwrap_or(5);
            if importance < 3 && at < now - if evict { 90 * DAY } else { 180 * DAY } {
                plan.low.push(id.clone());
            } else if evict {
                groups
                    .entry(project(row))
                    .or_insert_with(Vec::new)
                    .push((importance, at, id));
            }
        } else if ts(row, "forgetAfter") <= now {
            plan.expired.push(id.clone());
        } else if row["isLatest"] == false {
            if evict && ts(row, "createdAt") < now - 90 * DAY {
                plan.older.push(id.clone())
            }
        } else if !evict
            && row.get("forgetAfter").is_none()
            && names(row, "relatedIds").next().is_none()
            && names(row, "concepts").next().is_some()
        {
            recent.push((ts(row, "createdAt"), id));
        }
    }
    plan.stale.extend(stale.into_iter().map(str::to_owned));
    for mut rows in groups.into_values().filter(|rows| rows.len() > 10000) {
        rows.sort_unstable();
        plan.cap.extend(
            rows.iter()
                .take(rows.len() - 10000)
                .map(|(_, _, id)| (*id).clone()),
        );
    }
    // Only supersede exact duplicates. A changed number, negation, file or
    // linked source can change meaning, even with a high similarity score.
    recent.sort_unstable_by(|a, b| b.cmp(a));
    let mut unique = BTreeMap::new();
    for (_, id) in recent.into_iter().take(1000) {
        let row = &index.rows[id];
        let key = [
            "project",
            "agentId",
            "type",
            "content",
            "concepts",
            "files",
            "sourceObservationIds",
        ]
        .map(|k| row[k].to_string());
        if let Some(other) = unique.get(&key) {
            plan.duplicates.push((String::clone(other), id.clone()))
        } else {
            unique.insert(key, id.clone());
        }
    }
    plan
}

pub(super) async fn run(c: &IIIClient, store: &Store, op: &str, args: &Value) -> Reply {
    records::fields(args, &["dryRun"])?;
    let dry = args
        .get("dryRun")
        .map_or(Some(false), Value::as_bool)
        .ok_or("invalid dryRun")?;
    let evict = op == "evict";
    let now = Utc::now();
    let plan = {
        let h = store.sessions.read().await;
        let index = store.memories.read().await;
        plan(&h, &index, evict, now.timestamp_millis())
    };
    if !dry {
        for id in &plan.stale {
            let mut h = store.sessions.write().await;
            if h.observations().any(|r| {
                r["sessionId"] == *id && ts(r, "timestamp") >= now.timestamp_millis() - 30 * DAY
            }) {
                continue;
            }
            let Some(s) = h.sessions.get_mut(id).filter(|s| {
                s["status"] == "active" && ts(s, "startedAt") < now.timestamp_millis() - 30 * DAY
            }) else {
                continue;
            };
            let mut updated = s.clone();
            updated["status"] = json!("completed");
            updated["endedAt"] = json!(records::iso(now));
            c.trigger(TriggerRequest::new(
                "state::set",
                json!({"scope":"mem:native:sessions","key":id,"value":updated}),
            ))
            .await
            .map_err(|_| "storage unavailable")?;
            *s = updated;
            drop(h);
            log_audit(c, "evict", id).await;
        }
        for id in plan.low.iter().chain(&plan.cap) {
            let mut h = store.sessions.write().await;
            let Some(row) = h.observations.get(id) else {
                continue;
            };
            let sid = nonempty(row, "sessionId")
                .ok_or("invalid observation")?
                .to_owned();
            let mut index = store.edit_memories(c).await?;
            c.trigger(TriggerRequest::new(
                "state::delete",
                json!({"scope":OBSERVATIONS,"key":id}),
            ))
            .await
            .map_err(|_| "storage unavailable")?;
            index.remove(id);
            h.observations.remove(id);
            h.file_cwds.remove(id);
            if let Some(session) = h.sessions.get_mut(&sid) {
                session["observationCount"] = json!(session["observationCount"]
                    .as_u64()
                    .unwrap_or_default()
                    .saturating_sub(1));
            }
            drop(index);
            drop(h);
            crate::facets::cleanup(c, store, id).await?;
            log_audit(c, op, id).await;
        }
        for id in plan.expired.iter().chain(&plan.older) {
            let mut index = store.edit_memories(c).await?;
            let Some(row) = index.rows.get(id) else {
                continue;
            };
            if ts(row, "forgetAfter") > now.timestamp_millis()
                && !(evict
                    && row["isLatest"] == false
                    && ts(row, "createdAt") < now.timestamp_millis() - 90 * DAY)
            {
                continue;
            }
            crate::mesh::suppress(c, row).await?;
            c.trigger(TriggerRequest::new(
                "state::delete",
                json!({"scope":MEMORIES,"key":id}),
            ))
            .await
            .map_err(|_| "storage unavailable")?;
            index.remove(id);
            drop(index);
            crate::facets::cleanup(c, store, id).await?;
            log_audit(c, op, id).await;
        }
        for (new, old) in &plan.duplicates {
            let mut index = store.edit_memories(c).await?;
            let (Some(a), Some(b)) = (index.rows.get(new), index.rows.get(old)) else {
                continue;
            };
            if a["isLatest"] == false
                || b["isLatest"] == false
                || names(a, "relatedIds").next().is_some()
                || names(b, "relatedIds").next().is_some()
                || a["content"] != b["content"]
                || a["agentId"] != b["agentId"]
                || project(a) != project(b)
            {
                continue;
            }
            let mut row = index.full(b).into_owned();
            row["isLatest"] = json!(false);
            row["updatedAt"] = json!(records::iso(now));
            save(c, &mut index, row).await?;
            drop(index);
            log_audit(c, op, old).await;
        }
    }
    Ok(if evict {
        json!({"dryRun":dry,"expiredMemories":plan.expired.len(),"nonLatestMemories":plan.older.len(),"staleSessions":plan.stale.len(),"lowImportanceObs":plan.low.len(),"capEvictions":plan.cap.len()})
    } else {
        let pairs = plan
            .duplicates
            .iter()
            .map(|(a, b)| json!({"memoryA":a,"memoryB":b,"similarity":1.0}))
            .collect::<Vec<_>>();
        json!({"dryRun":dry,"ttlExpired":plan.expired,"contradictions":pairs,"lowValueObs":plan.low})
    })
}
