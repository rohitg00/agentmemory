use super::attr;
use crate::{
    lessons, memory::Reply, records::fields, sessions::History, team::unsafe_to_share, Store,
};
use iii_sdk::IIIClient;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

const MAX_SESSIONS: usize = 20;
const PER_SESSION: usize = 50;
const MAX_PROPOSALS: usize = 10;

struct Candidate {
    title: String,
    evidence: Vec<(String, String)>,
}

// Keep only the newest rows. Raw prompts never enter native state, so the
// available evidence is captured failure titles, never synthesized corrections.
fn collect(
    history: &History,
    project: &str,
    agent: Option<&str>,
    limit: usize,
) -> Result<(Value, Vec<Candidate>), &'static str> {
    let mut found_project = false;
    let mut sessions = BTreeSet::new();
    let mut total = 0;
    for session in history
        .sessions
        .values()
        .filter(|s| s["project"] == project)
    {
        found_project = true;
        if session["agentId"].as_str() != agent {
            continue;
        }
        total += 1;
        sessions.insert((attr(session, "startedAt"), attr(session, "id")));
        if sessions.len() > limit {
            sessions.pop_first();
        }
    }
    if !found_project {
        return Err("No session index for this project. Review needs indexed sessions.");
    }
    let mut truncated = total > limit;
    let mut pages = sessions
        .iter()
        .map(|(_, id)| (*id, BTreeSet::new()))
        .collect::<BTreeMap<_, _>>();
    for row in history.observations() {
        let Some(page) = pages.get_mut(attr(row, "sessionId")) else {
            continue;
        };
        page.insert((attr(row, "timestamp"), attr(row, "id")));
        if page.len() > PER_SESSION {
            page.pop_first();
            truncated = true;
        }
    }
    let mut errors: BTreeMap<&str, Vec<(&str, &str)>> = BTreeMap::new();
    let mut scanned = 0;
    for (_, sid) in sessions.iter().rev() {
        for (_, id) in pages[sid].iter().rev() {
            scanned += 1;
            let row = &history.observations[*id];
            if row["type"] != "error"
                || id.trim().is_empty()
                || id.encode_utf16().count() > 200
                || row["agentId"].as_str() != agent
                || row.get("captureProject").is_some_and(|v| v != project)
            {
                continue;
            }
            let title = attr(row, "title");
            if title.trim().is_empty()
                || title.encode_utf16().count() > 220
                || title.contains(['<', '>'])
                || title.contains(char::is_control)
                || title.to_ascii_lowercase().contains("[redacted")
                || unsafe_to_share(&row["title"])
            {
                continue;
            }
            let evidence = errors.entry(title).or_default();
            if evidence.last().is_none_or(|(s, _)| s != sid) {
                evidence.push((sid, id));
            }
        }
    }
    let mut errors = errors
        .into_iter()
        .filter(|(_, e)| e.len() > 1)
        .collect::<Vec<_>>();
    errors.sort_by_key(|(_, e)| std::cmp::Reverse(e.len()));
    let mut result = json!({"preview":true,"project":project,"sessionsInScope":total,"sessionsProcessed":sessions.len(),
        "observationsScanned":scanned,"truncated":truncated});
    if let Some(id) = agent {
        result["agentId"] = json!(id);
    }
    let candidates = errors
        .into_iter()
        .map(|(title, evidence)| Candidate {
            title: title.to_owned(),
            evidence: evidence
                .into_iter()
                .map(|(session, source)| (session.to_owned(), source.to_owned()))
                .collect(),
        })
        .collect();
    Ok((result, candidates))
}

pub(super) async fn preview(client: &IIIClient, store: &Store, args: &Value) -> Reply {
    fields(args, &["project", "agentId", "review", "limit"])?;
    let project = attr(args, "project");
    if project.is_empty() || project == "*" || project.trim() != project {
        return Err("Review requires an exact project");
    }
    let fallback = std::env::var("AGENT_ID").unwrap_or_default();
    let agent = args["agentId"].as_str().unwrap_or(fallback.trim());
    if agent == "*" || agent != agent.trim() {
        return Err("Review requires a matching agent scope");
    }
    let limit = args
        .get("limit")
        .map_or(MAX_SESSIONS, |v| v.as_u64().unwrap_or(0) as usize);
    if !(1..=MAX_SESSIONS).contains(&limit) {
        return Err("Review limit must be an integer from 1 to 20");
    }
    let agent = (!agent.is_empty()).then_some(agent);
    let (mut result, candidates) = collect(&*store.sessions.read().await, project, agent, limit)?;
    let mut kept = Vec::new();
    for Candidate { title, evidence } in candidates {
        if kept.len() == MAX_PROPOSALS {
            result["truncated"] = json!(true);
            break;
        }
        // Tombstones are persisted outside the active lesson index.
        let key = lessons::lesson_id(&json!({"project":project,"content":title}))?;
        let lesson = lessons::stored(client, &key).await?;
        if !lesson.is_null()
            && (lesson["deleted"] == true
                || lesson["id"] != key
                || lessons::lesson_id(&lesson)? != key)
        {
            continue;
        }
        let (ids, sources): (Vec<_>, Vec<_>) = evidence.into_iter().unzip();
        let id = lessons::fingerprint("review", &json!([project, agent, "error_repeat", title]));
        let mut row = json!({"id":id,"type":"error_repeat","description":title,"proposal":"test",
            "check":"Reproduce the failure in a focused test. Verify the fix and a nearby case that must still fail.",
            "sessions":ids,"sourceIds":sources,"frequency":ids.len()});
        if !lesson.is_null() {
            row["lessonId"] = json!(key);
        }
        kept.push(row);
    }
    result["patterns"] = Value::Array(kept);
    Ok(result)
}
