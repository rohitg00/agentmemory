use super::*;
use std::{cmp::Reverse, collections::BinaryHeap, sync::Arc};

// Only a complete, older assertion can be superseded. Token overlap alone
// loses identifiers, operators, negations and word order.
fn comparable(row: &Value) -> String {
    nonempty(row, "content")
        .unwrap_or_default()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .replace("然后再", "然后")
        .replace("然後再", "然後")
}

fn preceding(content: &str) -> Option<&str> {
    let (prefix, suffix) = content.rsplit_once(' ')?;
    let suffix = suffix.strip_suffix('.').unwrap_or(suffix);
    if matches!(
        suffix,
        "always" | "now" | "ok" | "again" | "service" | "library" | "package" | "module"
    ) {
        return Some(prefix);
    }
    None
}

fn comparable_row(row: &Value) -> bool {
    row["isLatest"] != false
        && row.get("forgetAfter").is_none()
        && names(row, "relatedIds").next().is_none()
        && names(row, "concepts").next().is_some()
}

fn similar(newer: &Value, older: &Value) -> Option<f64> {
    if ts(older, "createdAt") >= ts(newer, "createdAt")
        || !comparable_row(newer)
        || !comparable_row(older)
        || ["project", "agentId", "type", "tier", "metadata"]
            .iter()
            .any(|k| newer[*k] != older[*k])
        || ["files", "sourceObservationIds", "sessionIds"]
            .iter()
            .any(|k| !names(newer, k).eq(names(older, k)))
        || !names(newer, "concepts")
            .any(|a| names(older, "concepts").any(|b| a.to_lowercase() == b.to_lowercase()))
    {
        return None;
    }
    let before = comparable(older);
    let after = comparable(newer);
    if before != after && preceding(&after) != Some(before.as_str()) {
        return None;
    }
    let words = |row: &Value| {
        nonempty(row, "content")
            .unwrap_or_default()
            .to_lowercase()
            .split_whitespace()
            .filter(|word| word.encode_utf16().count() > 2)
            .map(str::to_owned)
            .collect::<BTreeSet<_>>()
    };
    let left = words(newer);
    let right = words(older);
    let shared = left.intersection(&right).count();
    if shared == 0 {
        return None;
    }
    let score = shared as f64 / (left.len() + right.len() - shared) as f64;
    (score > 0.9).then_some(score)
}

struct Policy {
    evict: bool,
    stale_before: i64,
    old_before: i64,
    threshold: f64,
    limit: usize,
}

impl Policy {
    async fn load(c: &IIIClient, evict: bool, now: i64) -> Result<Self, &'static str> {
        let config = if evict {
            crate::archive::state(
                c,
                "get",
                json!({"scope":"mem:native:config","key":"eviction"}),
            )
            .await?
        } else {
            Value::Null
        };
        let option = |key: &str, default: i64| -> Result<i64, &'static str> {
            let max = if key.ends_with("Days") {
                100000
            } else {
                1_000_000_000
            };
            match config.get(key) {
                None => Ok(default),
                Some(v) => v
                    .as_i64()
                    .filter(|n| (0..=max).contains(n))
                    .ok_or("invalid eviction policy"),
            }
        };
        Ok(Self {
            evict,
            stale_before: now - option("staleSessionDays", 30)? * DAY,
            old_before: now - option("lowImportanceMaxDays", if evict { 90 } else { 180 })? * DAY,
            threshold: option("lowImportanceThreshold", 3)? as f64,
            limit: option("maxObservationsPerProject", 10000)? as usize,
        })
    }

    fn low(&self, rank: f64, at: i64) -> bool {
        at < self.old_before
            && if self.evict {
                rank < self.threshold
            } else {
                rank <= 2.
            }
    }
}

#[derive(Default)]
struct Sweep {
    expired: Vec<String>,
    older: Vec<String>,
    duplicates: Vec<(String, String, f64)>,
    low: Vec<String>,
    cap: Vec<Arc<Value>>,
    stale: Vec<String>,
}
fn plan(history: &crate::sessions::History, index: &Index, policy: &Policy, now: i64) -> Sweep {
    let evict = policy.evict;
    let mut plan = Sweep::default();
    let mut stale = BTreeSet::new();
    if evict {
        for s in history
            .sessions()
            .filter(|s| s["status"] == "active" && ts(s, "startedAt") < policy.stale_before)
        {
            if let Some(id) = nonempty(s, "id") {
                stale.insert(id);
            }
        }
    }
    let mut groups = BTreeMap::new();
    let mut recent = BinaryHeap::new();
    for (id, row) in &index.rows {
        let id = id.as_ref();
        if let Some(sid) = nonempty(row, "sessionId") {
            let at = ts(row, "timestamp");
            if at >= policy.stale_before || nonempty(row, "title").is_none() {
                stale.remove(sid);
            }
            if evict && nonempty(row, "title").is_none() {
                continue;
            }
            let importance = row["importance"].as_f64().unwrap_or(5.);
            if policy.low(importance, at) {
                plan.low.push(id.to_owned());
            } else if evict {
                groups
                    .entry(project(row))
                    .or_insert_with(Vec::new)
                    .push((importance, at, id));
            }
        } else if ts(row, "forgetAfter") <= now {
            plan.expired.push(id.to_owned());
        } else if row["isLatest"] == false {
            if evict && ts(row, "createdAt") < policy.old_before {
                plan.older.push(id.to_owned())
            }
        } else if !evict {
            recent.push((Reverse(ts(row, "createdAt")), id));
            if recent.len() > 1000 {
                recent.pop();
            }
        }
    }
    plan.stale.extend(stale.into_iter().map(str::to_owned));
    for mut rows in groups
        .into_values()
        .filter(|rows| rows.len() > policy.limit)
    {
        rows.sort_unstable_by(|a, b| a.0.total_cmp(&b.0).then(a.1.cmp(&b.1)).then(a.2.cmp(b.2)));
        plan.cap.extend(
            rows.iter()
                .take(rows.len() - policy.limit)
                .map(|(_, _, id)| Arc::clone(&index.rows[*id])),
        );
    }
    let mut replacements = BTreeMap::<String, Vec<&str>>::new();
    for (_, id) in recent.into_sorted_vec() {
        let row = &index.rows[id];
        if !comparable_row(row) {
            continue;
        }
        let text = comparable(row);
        let sig = maintenance::fingerprint(&text);
        if let Some((newer, score)) = replacements.get(&sig).and_then(|candidates| {
            candidates
                .iter()
                .find_map(|&key| similar(&index.rows[key], row).map(|score| (key, score)))
        }) {
            plan.duplicates
                .push((newer.to_owned(), id.to_owned(), score));
            continue;
        }
        replacements.entry(sig).or_default().push(id);
        if let Some(prefix) = preceding(&text) {
            replacements
                .entry(maintenance::fingerprint(prefix))
                .or_default()
                .push(id);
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
    let policy = Policy::load(c, evict, now.timestamp_millis()).await?;
    let mut plan = {
        let h = store.sessions.read().await;
        let index = store.memories.read().await;
        plan(&h, &index, &policy, now.timestamp_millis())
    };
    if !dry {
        // Locks are released between writes. A concurrent edit may invalidate a
        // candidate, so only report the operations that actually took place.
        let mut skipped = HashSet::new();
        for id in &plan.stale {
            let mut h = store.sessions.write().await;
            if h.observations().any(|r| {
                r["sessionId"] == *id
                    && (ts(r, "timestamp") >= policy.stale_before || nonempty(r, "title").is_none())
            }) {
                skipped.insert(id.clone());
                continue;
            }
            let Some(s) = h
                .sessions
                .get_mut(id)
                .filter(|s| s["status"] == "active" && ts(s, "startedAt") < policy.stale_before)
            else {
                skipped.insert(id.clone());
                continue;
            };
            if s["observationCount"].as_u64().unwrap_or_default() == 0
                && names(s, "commitShas").next().is_none()
            {
                crate::archive::state(c, "delete", json!({"scope":"mem:native:sessions","key":id}))
                    .await?;
                h.sessions.remove(id);
                drop(h);
                log_audit(c, "evict", id).await;
                continue;
            }
            let mut updated = s.clone();
            updated.as_object_mut().unwrap().remove("commitShas");
            updated["status"] = json!("completed");
            updated["endedAt"] = json!(records::iso(now));
            c.trigger(TriggerRequest::new(
                "state::set",
                json!({"scope":"mem:native:sessions","key":id,"value":updated}),
            ))
            .await
            .map_err(|_| "storage unavailable")?;
            if let Some(links) = s.get("commitShas") {
                updated["commitShas"] = links.clone();
            }
            *s = updated;
            drop(h);
            log_audit(c, "evict", id).await;
        }
        plan.stale.retain(|id| !skipped.contains(id));
        skipped.clear();
        for (id, selected) in plan.low.iter().map(|id| (id.as_str(), None)).chain(
            plan.cap
                .iter()
                .map(|r| (r["id"].as_str().unwrap(), Some(r))),
        ) {
            let mut h = store.sessions.write().await;
            let Some(row) = h.observations.get(id) else {
                skipped.insert(id.to_owned());
                continue;
            };
            let at = ts(row, "timestamp");
            let rank = row["importance"].as_f64().unwrap_or(5.);
            if let Some(original) = selected {
                if !Arc::ptr_eq(original, row) {
                    skipped.insert(id.to_owned());
                    continue;
                }
            } else if !policy.low(rank, at) || evict && nonempty(row, "title").is_none() {
                skipped.insert(id.to_owned());
                continue;
            }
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
        plan.low.retain(|id| !skipped.contains(id));
        plan.cap
            .retain(|r| !skipped.contains(r["id"].as_str().unwrap()));
        skipped.clear();
        for id in plan.expired.iter().chain(&plan.older) {
            let mut index = store.edit_memories(c).await?;
            let Some(row) = index.rows.get(id.as_str()) else {
                skipped.insert(id.clone());
                continue;
            };
            if ts(row, "forgetAfter") > now.timestamp_millis()
                && !(evict && row["isLatest"] == false && ts(row, "createdAt") < policy.old_before)
            {
                skipped.insert(id.clone());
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
        plan.expired.retain(|id| !skipped.contains(id));
        plan.older.retain(|id| !skipped.contains(id));
        skipped.clear();
        for (new, old, score) in &mut plan.duplicates {
            let mut index = store.edit_memories(c).await?;
            let (Some(a), Some(b)) = (index.rows.get(new.as_str()), index.rows.get(old.as_str()))
            else {
                skipped.insert(old.clone());
                continue;
            };
            let Some(current) = similar(a, b) else {
                skipped.insert(old.clone());
                continue;
            };
            *score = current;
            let mut row = index.full(b).into_owned();
            row["isLatest"] = json!(false);
            let prior = ts(&row, "updatedAt");
            let stamp = if prior != i64::MAX && prior >= now.timestamp_millis() {
                DateTime::from_timestamp_millis(prior + 1).unwrap_or(now)
            } else {
                now
            };
            row["updatedAt"] = json!(records::iso(stamp));
            save(c, &mut index, row).await?;
            drop(index);
            log_audit(c, op, old).await;
        }
        plan.duplicates.retain(|(_, old, _)| !skipped.contains(old));
    }
    Ok(if evict {
        json!({"dryRun":dry,"expiredMemories":plan.expired.len(),"nonLatestMemories":plan.older.len(),"staleSessions":plan.stale.len(),"lowImportanceObs":plan.low.len(),"capEvictions":plan.cap.len()})
    } else {
        let pairs = plan
            .duplicates
            .iter()
            .map(|(a, b, score)| json!({"memoryA":a,"memoryB":b,"similarity":score}))
            .collect::<Vec<_>>();
        json!({"dryRun":dry,"ttlExpired":plan.expired,"contradictions":pairs,"lowValueObs":plan.low})
    })
}
