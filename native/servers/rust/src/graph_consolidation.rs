use super::*;
use crate::{memory::log_audit, records, Store};
use chrono::DateTime;
use iii_sdk::{protocol::TriggerRequest, IIIClient};

const MEMORIES: &str = "mem:native:memories";
const OBSERVATIONS: &str = "mem:native:observations";
const DAY: i64 = 86_400_000;
fn ts(row: &Value, key: &str) -> i64 {
    nonempty(row, key)
        .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
        .map_or(i64::MAX, |d| d.timestamp_millis())
}
async fn save(c: &IIIClient, index: &mut Index, row: Value) -> Result<(), &'static str> {
    c.trigger(TriggerRequest::new(
        "state::set",
        json!({"scope":MEMORIES,"key":row["id"],"value":row}),
    ))
    .await
    .map_err(|_| "storage unavailable")?;
    index.insert(row);
    Ok(())
}

async fn reflect_slots(c: &IIIClient, store: &Store, args: &Value) -> Reply {
    let slots = store.slots.as_ref().ok_or(crate::slots::DISABLED)?;
    if !store.reflect_enabled {
        return Err("Slot reflection not enabled");
    }
    records::fields(args, &["sessionId", "maxObservations"])?;
    let sid = nonempty(args, "sessionId").ok_or("sessionId required")?;
    let max = page_number(args, "maxObservations", 50)?.min(200);
    if max == 0 {
        return Err("positive maxObservations required");
    }
    let h = store.sessions.read().await;
    let mut rows = h
        .observations()
        .filter(|o| o["sessionId"] == sid)
        .collect::<Vec<_>>();
    rows.sort_unstable_by(|a, b| key(b).cmp(&key(a)));
    rows.truncate(max);
    let n = rows.len();
    if n == 0 {
        return Ok(json!({"success":true,"applied":0,"reason":"no observations for session"}));
    }
    let mut todo = vec![];
    let mut files = vec![];
    let mut patterns = vec![];
    for row in &rows {
        let Some(title) = nonempty(row, "title") else {
            continue;
        };
        if ["title", "narrative"]
            .iter()
            .filter_map(|k| nonempty(row, k))
            .any(|s| s.to_lowercase().contains("todo"))
        {
            todo.push(format!("- {}", title.replace(['\n', '\r'], " ")));
        }
        for name in names(row, "files").filter(|s| !s.contains(char::is_control)) {
            if files.len() >= 20 {
                break;
            }
            let entry = format!("- {name}");
            if !files.contains(&entry) {
                files.push(entry)
            }
        }
    }
    for (kind, label) in [("error", "errors"), ("command_run", "commands")] {
        let count = rows.iter().filter(|row| row["type"] == kind).count();
        if count > 0 {
            patterns.push(format!("- {label}: {count} in last {n} observations"))
        }
    }
    drop(h);
    let mut slots = slots.write().await;
    let mut applied = 0;
    for (label, lines) in [
        ("pending_items", todo),
        ("session_patterns", patterns),
        ("project_context", files),
    ] {
        if !lines.is_empty() && slots.reflect(c, label, &lines).await? {
            applied += 1;
        }
    }
    drop(slots);
    if applied > 0 {
        log_audit(c, "slot_reflect", sid).await;
    }
    Ok(json!({"success":true,"applied":applied,"observationsReviewed":n}))
}

fn key(row: &Value) -> (&str, &str) {
    (
        nonempty(row, "timestamp").unwrap_or_default(),
        nonempty(row, "id").unwrap_or_default(),
    )
}

#[derive(Default)]
struct Evidence<'a> {
    count: usize,
    ids: BTreeSet<&'a str>,
    sessions: BTreeSet<&'a str>,
}

fn completed(session: &Value) -> bool {
    session["status"] == "completed" && session["observationCount"].as_u64().unwrap_or(0) > 0
}

// Extract only recorded facts. Keep at most eight citations per topic and
// never combine observations across projects or agent identities.
async fn publish(
    c: &IIIClient,
    store: &Store,
    tier: &str,
    project_name: &str,
    min: usize,
) -> Reply {
    let history = store.sessions.read().await;
    let mut summaries = 0;
    let mut total = 0;
    let mut groups = BTreeMap::<_, Evidence>::new();
    for row in history.observations() {
        let Some(owner) = history.get(nonempty(row, "sessionId").unwrap_or_default()) else {
            continue;
        };
        if (!project_name.is_empty() && project(row) != project_name)
            || row["importance"].as_i64().unwrap_or(5) < 5
            || nonempty(row, "title").is_none()
        {
            continue;
        }
        if tier != "episodic" && !completed(owner) {
            continue;
        }
        total += 1;
        let Some(id) = nonempty(row, "id") else {
            continue;
        };
        let Some(sid) = nonempty(row, "sessionId") else {
            continue;
        };
        for topic in names(row, "concepts")
            .chain(names(row, "files"))
            .filter(|v| v.len() <= 512 && !v.contains(char::is_control))
            .collect::<BTreeSet<_>>()
        {
            let group = groups
                .entry((
                    project(row),
                    nonempty(row, "agentId").unwrap_or_default(),
                    topic,
                ))
                .or_default();
            group.count += 1;
            group.ids.insert(id);
            if group.ids.len() > 8 {
                group.ids.pop_last();
            }
            group.sessions.insert(sid);
        }
    }
    if total < min {
        return Ok(json!({"consolidated":0,"reason":"insufficient_observations"}));
    }
    let mut candidates = vec![];
    for ((p, agent, topic), group) in groups {
        if group.count < 3 || (tier != "episodic" && group.sessions.len() < 2) {
            continue;
        }
        let count = group.sessions.len();
        let scope = format!("{}:{p}:{}:{agent}:{topic}", p.len(), agent.len());
        let pattern = format!(
            "{} observations about {topic} across {count} session(s).",
            group.count
        );
        let id = format!(
            "mem_cons_{}",
            maintenance::fingerprint(&format!(
                "{tier}:{scope}:{}",
                group.ids.iter().copied().collect::<Vec<_>>().join(",")
            ))
        );
        candidates.push((group.count, scope, id, p, agent, topic, pattern, group));
    }
    candidates.sort_unstable_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    let mut added = 0;
    let kind = match tier {
        "semantic" => "fact",
        "procedural" => "workflow",
        _ => "pattern",
    };
    let mut counts = BTreeMap::new();
    if tier == "semantic" {
        for s in history
            .sessions()
            .filter(|s| completed(s) && (project_name.is_empty() || project(s) == project_name))
        {
            *counts
                .entry((project(s), nonempty(s, "agentId").unwrap_or_default()))
                .or_insert(0) += 1;
            summaries += 1;
        }
    } else if tier == "procedural" {
        for (_, _, _, p, a, ..) in &candidates {
            *counts.entry((*p, *a)).or_insert(0) += 1
        }
    }
    let patterns = candidates.len();
    for (_, _, id, p, agent, topic, content, group) in candidates {
        if added >= 10 {
            break;
        }
        let threshold = match tier {
            "semantic" => 5,
            "procedural" => 2,
            _ => 0,
        };
        if counts.get(&(p, agent)).copied().unwrap_or(0) < threshold {
            continue;
        }
        let mut index = store.edit_memories(c).await?;
        if index.rows.contains_key(id.as_str()) {
            continue;
        }
        let now = records::iso(Utc::now());
        let mut row = json!({"id":id,"createdAt":now,"updatedAt":now,"type":kind,"content":content,"title":topic,"project":p,
            "sourceObservationIds":group.ids,"sessionIds":group.sessions.iter().take(8).collect::<Vec<_>>(),"concepts":[topic],"files":[],
            "strength":5,"isLatest":true,"version":1,"supersedes":[],"origin":{"channel":"consolidation","capturedAt":now},"tier":tier});
        if !agent.is_empty() {
            row["agentId"] = json!(agent)
        }
        save(c, &mut index, row).await?;
        drop(index);
        log_audit(c, "consolidate", &id).await;
        added += 1;
    }
    Ok(match tier {
        "semantic" => json!({"newFacts":added,"summariesAnalyzed":summaries,"skipped":summaries<5}),
        "procedural" => {
            json!({"newProcedures":added,"patternsAnalyzed":patterns,"skipped":patterns<2})
        }
        _ => json!({"consolidated":added,"totalObservations":total}),
    })
}

fn derived(row: &Value, layer: &str) -> bool {
    row["origin"]["channel"] == "consolidation" && row["tier"] == layer && row["isLatest"] == true
}
fn recurring(row: &Value) -> bool {
    row["type"] == "pattern"
        && row["isLatest"] == true
        && (names(row, "sessionIds").take(2).count() >= 2
            || row["recurrence"].as_u64().unwrap_or_default() >= 2)
}
pub(super) async fn status(c: &IIIClient, store: &Store) -> Reply {
    let enabled = store.consolidation_enabled;
    let last = store
        .consolidation
        .lock(c)
        .await?
        .data
        .get("last")
        .cloned()
        .unwrap_or(Value::Null);
    let summaries = store
        .sessions
        .read()
        .await
        .sessions()
        .filter(|s| completed(s))
        .count();
    let relations = store.relations.lock(c).await?;
    let index = store.memories.read().await;
    let now = Utc::now().timestamp_millis();
    let links = relations
        .data
        .values()
        .filter(|r| {
            ["sourceId", "targetId"].iter().all(|k| {
                nonempty(r, k)
                    .and_then(|id| index.rows.get(id))
                    .is_some_and(|row| visible(row, &Value::Null, now))
            })
        })
        .count();
    let count = |kind: &str| index.rows.values().filter(|r| derived(r, kind)).count();
    let patterns = index
        .rows
        .values()
        .filter(|r| recurring(r) && visible(r, &Value::Null, now))
        .count();
    let tiers=[("semantic","Semantic facts",count("semantic"),summaries>=5),("procedural","Procedures",count("procedural"),patterns>=2),("relations","Relations",links,false)]
        .map(|(id,label,n,ready)|{
            let state=if !enabled && id!="relations"{"off"}else if n>0{"ran"}else if ready{"ready"}else{"waiting"};
            json!({"id":id,"label":label,"from":"Recorded session evidence","count":n,"state":state,"detail":"Derived locally without a language model."})
        });
    Ok(
        json!({"enabled":enabled,"llmConfigured":false,"lastRunAt":last["at"],"lastRun":last,"summaries":summaries,"recurringPatterns":patterns,"schedule":null,
       "thresholds":{"semanticMinSummaries":5,"proceduralMinPatterns":2,"proceduralMinSessionsPerPattern":2},"tiers":tiers}),
    )
}
fn decayed_strength(row: &Value, now: i64, period: i64) -> Option<f64> {
    let mut anchor = ts(
        row,
        if row.get("lastAccessedAt").is_some() {
            "lastAccessedAt"
        } else {
            "updatedAt"
        },
    );
    if row.get("lastDecayedAt").is_some() {
        anchor = anchor.max(ts(row, "lastDecayedAt"));
    }
    let elapsed = now.saturating_sub(anchor);
    if period <= 0 || elapsed <= period {
        return None;
    }
    let before = row["strength"].as_f64()?;
    let after = (before * 0.9_f64.powf((elapsed / period) as f64)).max(0.1);
    ((before - after).abs() > 1e-9).then_some(after)
}

async fn decay(c: &IIIClient, store: &Store, p: &str, tier: &str) -> Reply {
    let now = Utc::now();
    let period = std::env::var("CONSOLIDATION_DECAY_DAYS")
        .ok()
        .and_then(|v| v.trim().parse::<i64>().ok())
        .unwrap_or(30)
        .saturating_mul(DAY);
    let scoped = |row: &Value| derived(row, tier) && (p.is_empty() || project(row) == p);
    let mut scanned = 0;
    let mut pending = vec![];
    for (id, row) in &store.memories.read().await.rows {
        if !scoped(row) {
            continue;
        }
        scanned += 1;
        if decayed_strength(row, now.timestamp_millis(), period).is_some() {
            pending.push(id.to_owned())
        }
    }
    let mut written = 0;
    for id in pending {
        let mut index = store.edit_memories(c).await?;
        let Some(row) = index.rows.get(&id).filter(|r| scoped(r)) else {
            continue;
        };
        let Some(strength) = decayed_strength(row, now.timestamp_millis(), period) else {
            continue;
        };
        let mut row = index.full(row).into_owned();
        row["strength"] = json!(strength);
        row["lastDecayedAt"] = json!(records::iso(now));
        save(c, &mut index, row).await?;
        written += 1;
    }
    Ok(json!({"scanned":scanned,"written":written}))
}

pub(super) async fn execute(c: &IIIClient, store: &Store, op: &str, args: &Value) -> Reply {
    if op == "slot/reflect" {
        return reflect_slots(c, store, args).await;
    }
    if op == "evict" || op == "auto-forget" {
        return retention::run(c, store, op, args).await;
    }
    if op == "consolidation/status" {
        records::fields(args, &[])?;
        return status(c, store).await;
    }
    records::strings(args, &["project", "tier"])?;
    let p = nonempty(args, "project").unwrap_or_default();
    if op == "consolidate" {
        records::fields(args, &["project", "minObservations"])?;
        let min = page_number(args, "minObservations", 10)?;
        if min == 0 {
            return Err("positive minObservations required");
        }
        return publish(c, store, "episodic", p, min).await;
    }
    records::fields(args, &["project", "tier", "force"])?;
    let tier = nonempty(args, "tier").unwrap_or("all");
    if !matches!(
        tier,
        "all" | "episodic" | "semantic" | "procedural" | "reflect" | "decay"
    ) {
        return Err("invalid tier");
    }
    if args.get("force").is_some_and(|v| !v.is_boolean()) {
        return Err("invalid force");
    }
    if !store.consolidation_enabled && args["force"] != true {
        return Err("Consolidation not enabled");
    }
    let mut table = store.consolidation.lock(c).await?;
    let mut results = json!({});
    for stage in ["episodic", "semantic", "procedural", "reflect", "decay"] {
        if tier != "all" && tier != stage {
            continue;
        }
        results[stage] = match stage {
            "reflect" => {
                insights::execute(
                    c,
                    store,
                    "reflect",
                    &if p.is_empty() {
                        json!({})
                    } else {
                        json!({"project":p})
                    },
                )
                .await?
            }
            "decay" => {
                json!({"semantic":decay(c,store,p,"semantic").await?,"procedural":decay(c,store,p,"procedural").await?})
            }
            _ => publish(c, store, stage, p, if stage == "episodic" { 10 } else { 0 }).await?,
        };
    }
    table
        .set(
            c,
            json!({"id":"last","at":records::iso(Utc::now()),"tier":tier,"results":results}),
        )
        .await?;
    log_audit(c, "consolidate", tier).await;
    Ok(json!({"success":true,"results":results}))
}

#[path = "graph_retention.rs"]
mod retention;
