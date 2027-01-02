use crate::{
    memory::{nonempty, string_list, visible, Index, Reply},
    records::{fields, iso},
    sessions::History,
    Store,
};
use chrono::{DateTime, Utc};
use iii_sdk::IIIClient;
use serde_json::{json, Value};
use std::collections::HashSet;

fn flags(store: &Store) -> Value {
    let cuda = store.cuda.is_some();
    let docs = "https://github.com/rohitg00/agentmemory#environment-variables";
    json!({
        "version":env!("CARGO_PKG_VERSION"), "provider":"noop",
        "providerHint":"This worker does not run a language model.",
        "embeddingProvider":if cuda {"cuda (384 dims)"} else {"none"},
        "embeddingHint":if cuda {"CUDA is configured. Search falls back to keywords when the embedding worker is unavailable."} else {"Keyword search only."},
        "supportsImportEmbeddingCheck":true, "isolatedImportAgentId":null,
        "flags":[
            {"key":"AGENTMEMORY_SLOTS","label":"Memory slots","enabled":store.slots.is_some(),
            "default":false,"affects":["Memories","Sessions"],"needsLlm":false,
            "description":"Include pinned slots in session context.",
            "enableHow":"Set AGENTMEMORY_SLOTS=true and restart.","docsHref":docs},
            {"key":"EMBEDDING_PROVIDER","label":"CUDA embeddings","enabled":cuda,
            "default":false,"affects":["Search"],"needsLlm":false,
            "description":"Combine keyword and vector results when the CUDA worker is available.",
            "enableHow":"Run the CUDA worker in this namespace, set EMBEDDING_PROVIDER=cuda and restart.","docsHref":docs}
        ]
    })
}

async fn counts(c: &IIIClient, store: &Store) -> Reply {
    let actions = store.action_rows(c).await?.data.len();
    let lessons = store
        .lessons
        .get_or_try_init(|| crate::lessons::load(c))
        .await?
        .read()
        .await
        .rows
        .len();
    let history = store.sessions.read().await;
    let active = history
        .sessions()
        .filter(|r| r["status"] == "active")
        .count();
    let index = store.memories.read().await;
    let mut memories = 0;
    let mut latest = 0;
    for row in index.rows.values().filter(|r| r.get("sessionId").is_none()) {
        memories += 1;
        if row["isLatest"] != false {
            latest += 1;
        }
    }
    let total = history.len();
    drop(history);
    let observations = index.rows.len() - memories;
    let graph = crate::graph::execute(&index, "graph-stats", &json!({}))?;
    Ok(
        json!({"counts":{"sessions":total,"activeSessions":active,"observations":observations,
        "memories":memories,"latestMemories":latest,"actions":actions,"lessons":lessons,
        "graphNodes":graph["totalNodes"],"graphEdges":graph["totalEdges"],
        "semantic":null,"procedural":null,"crystals":null,"updatedAt":iso(Utc::now())}}),
    )
}

fn project(row: &Value, keys: &[&str]) -> Value {
    let mut result = json!({});
    for &key in keys {
        if let Some(v) = row.get(key) {
            result[key] = v.clone();
        }
    }
    result
}

fn verify(history: &History, index: &Index, id: &str, now: i64) -> Value {
    let Some(row) = index.rows.get(id).filter(|r| visible(r, &Value::Null, now)) else {
        return json!({"success":false,"error":"not found"});
    };
    if let Some(sid) = nonempty(row, "sessionId") {
        let observation = project(
            row,
            &[
                "id",
                "title",
                "type",
                "confidence",
                "importance",
                "timestamp",
                "sessionId",
            ],
        );
        let session = history
            .get(sid)
            .map(|s| project(s, &["id", "project", "status", "startedAt"]));
        return json!({"success":true,"type":"observation","observation":observation,"session":session,"citationCount":0,"citations":[]});
    }
    let memory = project(
        &index.full(row),
        &[
            "id",
            "title",
            "type",
            "version",
            "strength",
            "isLatest",
            "createdAt",
            "updatedAt",
            "supersedes",
            "parentId",
        ],
    );
    let mut citations = Vec::new();
    for key in row["sourceObservationIds"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        let Some(obs) = index.rows.get(key).filter(|r| visible(r, row, now)) else {
            continue;
        };
        let Some(owner) = nonempty(obs, "sessionId").and_then(|sid| history.get(sid)) else {
            continue;
        };
        let mut entry = project(
            obs,
            &["title", "type", "confidence", "timestamp", "sessionId"],
        );
        entry["observationId"] = json!(key);
        entry["sessionProject"] = owner["project"].clone();
        entry["sessionStatus"] = owner["status"].clone();
        citations.push(entry);
    }
    json!({"success":true,"type":"memory","memory":memory,"citations":citations,"citationCount":citations.len()})
}

fn check(name: &str, category: &str, status: &str, message: &str) -> Value {
    json!({"name":name,"category":category,"status":status,"message":message,"fixable":false})
}

fn memory_checks(index: &Index, checks: &mut Vec<Value>) -> usize {
    let mut total = 0;
    let mut latest = 0;
    let mut unscoped = 0;
    let mut missing = 0;
    let mut stale = HashSet::new();
    for memory in index.rows.values().filter(|r| r.get("sessionId").is_none()) {
        total += 1;
        if memory["isLatest"] != false {
            latest += 1;
            if nonempty(memory, "project").is_none() {
                unscoped += 1;
            }
        }
        for prior in memory["supersedes"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            match index
                .rows
                .get(prior)
                .filter(|r| r.get("sessionId").is_none())
            {
                None => missing += 1,
                Some(row) if row["isLatest"] == true => {
                    stale.insert(prior);
                }
                _ => (),
            }
        }
    }
    let status = match unscoped {
        0 => "pass",
        1..=10 => "warn",
        _ => "fail",
    };
    checks.push(check(
        "memory-project-coverage",
        "memories",
        status,
        &format!("{unscoped} of {latest} latest memories have no project scope"),
    ));
    if missing > 0 {
        checks.push(check(
            "memory-missing-supersedes",
            "memories",
            "warn",
            &format!("{missing} missing superseded memory references"),
        ));
    }
    if !stale.is_empty() {
        checks.push(check(
            "memory-stale-latest",
            "memories",
            "fail",
            &format!("{} superseded memories are marked latest", stale.len()),
        ));
    }
    if missing == 0 && stale.is_empty() {
        checks.push(check(
            "memories-ok",
            "memories",
            "pass",
            &format!("All {total} memories are structurally consistent"),
        ));
    }
    total
}

async fn diagnose(c: &IIIClient, store: &Store, args: &Value) -> Reply {
    let requested = string_list(args.get("categories"))?;
    let all = requested.is_empty();
    let supported = ["facets", "sessions", "memories"];
    if requested.iter().any(|k| !supported.contains(k)) {
        return Err("unsupported diagnostic category");
    }
    let selected = |key: &str| all || requested.contains(&key);
    let mut checks = Vec::new();
    let mut has_data = false;
    let now = Utc::now().timestamp_millis();
    if selected("sessions") {
        let history = store.sessions.read().await;
        has_data = history.len() > 0;
        for row in history.sessions().filter(|r| r["status"] == "active") {
            let start = nonempty(row, "startedAt")
                .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                .ok_or("invalid session timestamp")?;
            if now - start.timestamp_millis() > 86400000 {
                checks.push(check(
                    "abandoned-session",
                    "sessions",
                    "warn",
                    "A session has been active for over 24 hours",
                ));
            }
        }
        if checks.is_empty() {
            checks.push(check(
                "sessions-ok",
                "sessions",
                "pass",
                &format!("No abandoned sessions among {} sessions", history.len()),
            ));
        }
    }
    if selected("memories") {
        has_data |= memory_checks(&*store.memories.read().await, &mut checks) > 0;
    }
    if selected("facets") {
        let missing = crate::facets::execute(c, store, "facet-orphans", &json!({})).await?;
        checks.push(if missing == 0 {
            check(
                "facets-ok",
                "facets",
                "pass",
                "Every facet points at a live target",
            )
        } else {
            check(
                "orphan-facets",
                "facets",
                "warn",
                &format!("{missing} facets point at missing targets"),
            )
        });
    }
    if all && !has_data {
        checks.push(check(
            "store-empty",
            "store",
            "warn",
            "No memories or sessions were found. These checks cannot verify persisted data.",
        ));
    }
    let count = |status: &str| checks.iter().filter(|r| r["status"] == status).count();
    Ok(
        json!({"success":true,"checks":checks,"summary":{"pass":count("pass"),"warn":count("warn"),"fail":count("fail"),"fixable":0}}),
    )
}

pub async fn execute(c: &IIIClient, store: &Store, op: &str, args: &Value) -> Reply {
    fields(
        args,
        match op {
            "verify" => &["id"],
            "diagnose" => &["categories"],
            "maintenance-status" => &["offset"],
            "maintenance-control" => &["action", "id"],
            _ => &[],
        },
    )?;
    match op {
        "counts" => counts(c, store).await,
        "config-flags" => Ok(flags(store)),
        "diagnose" => diagnose(c, store, args).await,
        "verify" => {
            let id = nonempty(args, "id").ok_or("id required")?;
            let history = store.sessions.read().await;
            let index = store.memories.read().await;
            Ok(verify(&history, &index, id, Utc::now().timestamp_millis()))
        }
        "maintenance-status" => {
            if let Some(raw) = args.get("offset") {
                let valid = raw.as_str().is_some_and(|s| {
                    !s.is_empty()
                        && s.bytes().all(|b| b.is_ascii_digit())
                        && s.parse::<u64>().is_ok_and(|n| n <= 9_007_199_254_740_991)
                });
                if !valid {
                    return Err("offset must be a non-negative integer");
                }
            }
            Ok(json!({"enabled": false}))
        }
        "maintenance-control" => {
            let valid = match args.get("action").and_then(Value::as_str) {
                Some("retry_failed") => args.get("id").is_none(),
                Some("retry" | "run") => args.get("id").and_then(Value::as_str).is_some_and(|id| {
                    id.strip_prefix("maint_").is_some_and(|hex| {
                        hex.len() == 16
                            && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
                    })
                }),
                _ => false,
            };
            if !valid {
                return Err("Use retry or run with one job id, or retry_failed without an id");
            }
            Err("Background maintenance controls are off")
        }
        _ => Err("unsupported discovery operation"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn verify_limits_metadata_and_hides_expired_memories() {
        let history = History::default();
        let mut index = Index::default();
        index.insert(json!({"id":"mem_a","content":"private","sourceObservationIds":["missing"],"forgetAfter":"1970-01-01T00:00:00.001Z"}));
        let result = verify(&history, &index, "mem_a", 0);
        assert_eq!(result["citationCount"], 0);
        assert!(result["memory"].get("content").is_none());
        assert_eq!(verify(&history, &index, "mem_a", 1)["success"], false);
    }
    #[test]
    fn coverage_distinguishes_observations_and_stale_links() {
        let mut index = Index::default();
        index.insert(json!({"id":"obs","sessionId":"s"}));
        index.insert(json!({"id":"mem_a","isLatest":true}));
        index.insert(json!({"id":"mem_b","isLatest":true,"project":"project","supersedes":["mem_a","missing"]}));
        let mut checks = Vec::new();
        assert_eq!(memory_checks(&index, &mut checks), 2);
        assert_eq!(checks[0]["status"], "warn");
        assert_eq!(checks[1]["name"], "memory-missing-supersedes");
        assert_eq!(checks[2]["name"], "memory-stale-latest");
    }
}
