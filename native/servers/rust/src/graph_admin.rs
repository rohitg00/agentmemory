use super::*;
use std::sync::{LazyLock, Mutex};

#[derive(Default)]
struct Followups {
    hits: u64,
    followups: u64,
    recent: BTreeMap<String, (i64, String, BTreeSet<String>)>,
}
static FOLLOWUPS: LazyLock<Mutex<Followups>> = LazyLock::new(Mutex::default);
static WINDOW: LazyLock<i64> = LazyLock::new(|| {
    std::env::var("AGENTMEMORY_FOLLOWUP_WINDOW_SECONDS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(30i64)
        .clamp(1, 86400)
});

pub fn followup(args: &Value, reply: &Value) {
    let Some(session) = nonempty(args, "sessionId") else {
        return;
    };
    let Some(query) = nonempty(args, "query") else {
        return;
    };
    if args["source"] == "viewer" || reply["mode"] != "compact" {
        return;
    }
    let ids = reply["results"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|hit| nonempty(hit, "obsId").map(str::to_owned))
        .collect::<BTreeSet<_>>();
    if ids.is_empty() {
        return;
    }
    let key = maintenance::fingerprint(session);
    let digest = maintenance::fingerprint(query);
    let mut stats = FOLLOWUPS.lock().unwrap_or_else(|err| err.into_inner());
    let now = Utc::now().timestamp_millis();
    stats.hits += 1;
    if let Some((at, last, old)) = stats.recent.get(&key) {
        if (0..=*WINDOW * 1000).contains(&(now - at)) && *last != digest && old.is_disjoint(&ids) {
            stats.followups += 1;
        }
    }
    if stats.recent.len() >= 256 && !stats.recent.contains_key(&key) {
        stats
            .recent
            .retain(|_, (at, _, _)| now - *at <= *WINDOW * 1000);
        if stats.recent.len() >= 256 {
            stats.recent.clear()
        }
    }
    stats.recent.insert(key, (now, digest, ids));
}

pub fn document(op: &str, body: Value) -> Value {
    let mime = if op == "viewer" {
        "text/html; charset=utf-8"
    } else {
        "text/event-stream"
    };
    json!({"status_code":200,"body":body,"headers":{"Content-Type":mime,"Cache-Control":"no-store","Content-Security-Policy":"default-src 'none'; frame-ancestors 'none'; base-uri 'none'"}})
}

use crate::{
    memory::{log_audit, string_list},
    records, Store,
};
use iii_sdk::IIIClient;

fn counters() -> Value {
    let stats = FOLLOWUPS.lock().unwrap_or_else(|err| err.into_inner());
    json!({"success":true,"windowSeconds":*WINDOW,"agentInitiatedSearches":stats.hits,"followupWithinWindow":stats.followups,
    "rate":stats.followups as f64/stats.hits.max(1) as f64,
    "caveat":"Directional signal: overcounts on legitimate query refinement. Tracks up to 256 recent sessions."})
}

async fn reset(c: &IIIClient, args: &Value) -> Reply {
    records::fields(args, &["functionId"])?;
    records::strings(args, &["functionId"])?;
    let id = nonempty(args, "functionId").unwrap_or("mem::smart-search");
    if id.len() > 256 {
        return Err("invalid functionId");
    }
    let mut reset = vec![];
    if id == "mem::smart-search" {
        *FOLLOWUPS.lock().unwrap_or_else(|err| err.into_inner()) = Followups::default();
        log_audit(c, "metrics_reset", id).await;
        reset.push(id);
    }
    Ok(json!({"success":true,"reset":reset}))
}

// A remote worker has no authority to inspect a caller's Git directory. Derive
// the last known branch and related roots only from linked session records.
async fn branches(store: &Store, op: &str, args: &Value) -> Reply {
    records::fields(args, &["cwd"])?;
    records::strings(args, &["cwd"])?;
    let cwd = nonempty(args, "cwd").ok_or("cwd required")?;
    let history = store.sessions.read().await;
    let mut sessions: Vec<_> = history.sessions().collect();
    let order = |s: &&Value| {
        (
            nonempty(s, "startedAt").unwrap_or_default().to_owned(),
            nonempty(s, "id").unwrap_or_default().to_owned(),
        )
    };
    sessions.sort_unstable_by_key(|s| std::cmp::Reverse(order(s)));
    let repo = sessions
        .iter()
        .find(|s| s["cwd"] == cwd)
        .and_then(|s| nonempty(s, "repositoryId"));
    let prefix = format!("{cwd}/");
    sessions.retain(|s| {
        let path = nonempty(s, "cwd").unwrap_or_default();
        match (repo, nonempty(s, "repositoryId")) {
            (Some(a), Some(b)) => a == b,
            _ => s["project"] == cwd || path == cwd || path.starts_with(&prefix),
        }
    });
    let main = sessions
        .iter()
        .rev()
        .filter(|s| repo.is_some() && nonempty(s, "repositoryId") == repo)
        .find_map(|s| nonempty(s, "cwd"))
        .unwrap_or(cwd);
    let mut heads: BTreeMap<&str, (&str, &str, Option<&str>)> = BTreeMap::new();
    for session in &sessions {
        let path = nonempty(session, "cwd").unwrap_or_default();
        if path != cwd && (repo.is_none() || nonempty(session, "repositoryId") != repo) {
            continue;
        }
        let head = heads.entry(path).or_insert(("", "", None));
        for sha in names(session, "commitShas") {
            let Some(link) = history.commits.get(sha) else {
                continue;
            };
            let time = nonempty(link, "linkedAt").unwrap_or_default();
            if (time, sha) > (head.0, head.1) {
                *head = (time, sha, nonempty(link, "branch"));
            }
        }
    }
    let branch = heads.get(cwd).and_then(|h| h.2);
    let worktree = main != cwd && heads.contains_key(cwd);
    let source = "session-history";
    if op == "branch/worktrees" {
        let trees:Vec<_>=heads.into_iter().map(|(path,(_,head,b))|json!({"path":path,"head":head,"branch":b.unwrap_or_default(),"bare":false})).collect();
        return Ok(json!({"success":true,"source":source,"worktrees":trees}));
    }
    if op == "branch/sessions" {
        return Ok(
            json!({"success":true,"source":source,"sessions":sessions,"projectRoot":main,"isWorktree":worktree,"branch":branch}),
        );
    }
    Ok(
        json!({"success":true,"source":source,"isWorktree":worktree,"branch":branch,"topLevel":cwd,"mainRepoRoot":main,"gitDir":null,"commonDir":null}),
    )
}

async fn heal(c: &IIIClient, store: &Store, args: &Value) -> Reply {
    records::fields(args, &["categories", "dryRun"])?;
    let dry = match args.get("dryRun") {
        None => false,
        Some(Value::Bool(v)) => *v,
        Some(Value::String(s)) if matches!(s.as_str(), "true" | "false") => s == "true",
        _ => return Err("invalid dryRun"),
    };
    let categories = string_list(args.get("categories"))?;
    if categories
        .iter()
        .any(|s| !matches!(*s, "leases" | "facets"))
    {
        return Err("unsupported healing category");
    }
    let enabled = |s: &str| categories.is_empty() || categories.contains(&s);
    let mut details = vec![];
    let now = Utc::now().timestamp_millis();
    if enabled("leases") {
        let mut actions = store.action_rows(c).await?;
        let expired: Vec<_> = actions
            .data
            .values()
            .filter(|row| {
                row["lease"]["status"] == "active" && !records::active(&row["lease"], now)
            })
            .cloned()
            .collect();
        for mut action in expired {
            let id = nonempty(&action["lease"], "id")
                .ok_or("invalid lease")?
                .to_owned();
            if !dry {
                action["lease"]["status"] = json!("expired");
                actions.set(c, action).await?;
                log_audit(c, "heal", &id).await;
            }
            details.push(format!(
                "{} lease {id}",
                if dry {
                    "[dry-run] Would expire"
                } else {
                    "Expired"
                }
            ))
        }
    }
    if enabled("facets") {
        let mut facets = store.facets.lock(c).await?;
        if !facets.data.is_empty() {
            let actions = store.action_rows(c).await?;
            let index = store.memories.read().await;
            let mut orphan = vec![];
            for (id, tag) in &facets.data {
                let target = nonempty(tag, "targetId").ok_or("invalid stored facet")?;
                let live = match nonempty(tag, "targetType") {
                    Some("action") => actions.data.contains_key(target),
                    Some(kind @ ("memory" | "observation")) => {
                        index.rows.get(target).is_some_and(|row| {
                            (kind == "observation") == row.get("sessionId").is_some()
                                && crate::memory::in_scope(row, &Value::Null, now)
                        })
                    }
                    _ => return Err("invalid facet target"),
                };
                if !live {
                    orphan.push(id.to_string())
                }
            }
            drop(index);
            drop(actions);
            for id in orphan {
                if !dry {
                    facets.remove(c, &id).await?;
                    log_audit(c, "heal", &id).await;
                }
                details.push(format!(
                    "{} orphan facet {id}",
                    if dry {
                        "[dry-run] Would remove"
                    } else {
                        "Removed"
                    }
                ));
            }
        }
    }
    Ok(
        json!({"success":true,"fixed":details.len(),"skipped":0,"details":details,"categories":["leases","facets"]}),
    )
}

pub(super) async fn execute(c: &IIIClient, store: &Store, op: &str, args: &Value) -> Reply {
    match op {
        "branch/detect" | "branch/worktrees" | "branch/sessions" => {
            return branches(store, op, args).await
        }
        "diagnostics/heal" => return heal(c, store, args).await,
        "metrics/reset" => return reset(c, args).await,
        _ => records::fields(args, &[])?,
    }
    if op == "diagnostics/followup" {
        return Ok(counters());
    }
    let counts = crate::diagnostics::execute(c, store, "counts", args).await?;
    let rows = &counts["counts"];
    if op == "viewer" {
        return Ok(json!(format!("<!doctype html><html lang=\"en\"><meta charset=\"utf-8\"><title>AgentMemory</title><h1>AgentMemory</h1><dl><dt>Sessions</dt><dd>{}</dd><dt>Memories</dt><dd>{}</dd><dt>Observations</dt><dd>{}</dd><dt>Graph nodes</dt><dd>{}</dd></dl><a href=\"viewer/snapshot\">View snapshot</a></html>",rows["sessions"],rows["memories"],rows["observations"],rows["graphNodes"])));
    }
    if op == "viewer/events" {
        return Ok(json!(format!(
            ": connected\nretry: 5000\nevent: counts\ndata: {rows}\n\n"
        )));
    }
    let flags = crate::diagnostics::execute(c, store, "config-flags", args).await?;
    let status = consolidation::status(c, store).await?;
    Ok(
        json!({"version":flags["version"],"service":"agentmemory","viewerPort":null,"viewerSkipped":true,"restPort":null,
        "provider":flags["provider"],"embeddingProvider":if store.cuda.is_some() {"cuda"} else {"none"},
        "flags":flags["flags"],"counts":rows,"graph":{"totalNodes":rows["graphNodes"],"totalEdges":rows["graphEdges"]},
        "health":null,"consolidation":{"lastRun":status["lastRun"],"status":status}}),
    )
}
