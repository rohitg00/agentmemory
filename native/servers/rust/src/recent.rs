use crate::sessions::History;
use serde_json::{json, Value};
use std::{
    cmp::Reverse,
    collections::{BTreeSet, HashMap},
};

pub fn summaries(history: &History, project: &str) -> Value {
    selected(history, project, None)
}

pub fn selected(history: &History, project: &str, only: Option<&str>) -> Value {
    let mut rows = history
        .sessions()
        .filter(|s| {
            s["project"] == project
                && only.map_or_else(|| s["status"] == "completed", |id| s["id"] == id)
        })
        .collect::<Vec<_>>();
    rows.sort_unstable_by_key(|s| Reverse((s["endedAt"].as_str(), s["id"].as_str())));
    rows.truncate(5);
    let mut groups = rows
        .iter()
        .map(|s| (s["id"].as_str().unwrap(), Vec::new()))
        .collect::<HashMap<_, _>>();
    for row in history.observations() {
        if let Some(items) = groups.get_mut(row["sessionId"].as_str().unwrap_or_default()) {
            items.push(row);
        }
    }
    Value::Array(rows.into_iter().map(|session| {
        let id = session["id"].as_str().unwrap();
        let entries = groups.get_mut(id).unwrap();
        entries.sort_unstable_by_key(|o| (o["timestamp"].as_str(),o["id"].as_str()));
        let files = entries.iter().filter(|r| matches!(r["type"].as_str(), Some("file_edit"|"file_write")))
            .flat_map(|r| r["files"].as_array().into_iter().flatten()).filter_map(Value::as_str).collect::<BTreeSet<_>>();
        let titles = entries.iter().filter_map(|r|r["title"].as_str()).take(10).collect::<Vec<_>>();
        json!({"sessionId":id,"project":project,"createdAt":session.get("endedAt").unwrap_or(&session["startedAt"]),
            "title":titles.first().copied().unwrap_or(id),"narrative":titles.join("\n"),"observationCount":entries.len(),
            "keyDecisions":[],"concepts":[],"filesModified":files})
    }).collect())
}
