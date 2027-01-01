use super::*;
use std::env;

const SCOPE_GRAPH: &str = "mem:native:graphify";
const INVALID: &str = "invalid or oversized Graphify input";

fn identifier(v: &Value) -> Option<String> {
    if let Some(id) = v.as_str().map(str::trim).filter(|s| !s.is_empty()) {
        return Some(id.to_owned());
    }
    v.as_i64().map(|n| n.to_string())
}
fn node_kind(raw: &Value, label: &str) -> &'static str {
    let file = label.rsplit_once('.').is_some_and(|(_, ext)| {
        (1..=10).contains(&ext.len()) && ext.bytes().all(|b| b.is_ascii_alphanumeric())
    });
    match raw["file_type"].as_str() {
        Some("rationale") => "decision",
        Some("document" | "paper" | "image" | "concept") => "concept",
        _ if file => "file",
        Some("code") => "function",
        _ => "concept",
    }
}

pub(super) async fn execute(
    c: &IIIClient,
    store: &Store,
    root: &str,
    project: &str,
    args: &Value,
) -> Reply {
    fields(args, &["path", "cwd", "project"])?;
    let path = format!("{root}/graph.json");
    if args.get("path").is_some_and(|v| v != &path)
        || args.get("cwd").is_some_and(|v| v != root)
        || args.get("project").is_some_and(|v| v != project)
    {
        return Err("only the configured graph and project are allowed");
    }
    let pin = env::var("AGENTMEMORY_NATIVE_GRAPH_SHA256").map_err(|_| INVALID)?;
    let text = files::read(&path)
        .filter(|s| hash(s) == pin)
        .ok_or("graph source unavailable or changed")?;
    let data: Value = serde_json::from_str(&text).map_err(|_| INVALID)?;
    let raw = data["nodes"].as_array().ok_or(INVALID)?;
    let links = data["links"]
        .as_array()
        .or_else(|| data["edges"].as_array())
        .ok_or(INVALID)?;
    if raw.is_empty() || raw.len() > 1024 || links.len() > 2048 {
        return Err(INVALID);
    }
    let mut ids = BTreeMap::new();
    let mut nodes = BTreeMap::new();
    let mut edges = BTreeMap::new();
    for node in raw {
        let key = identifier(&node["id"]).ok_or(INVALID)?;
        let name = nonempty(node, "label").unwrap_or(&key);
        if key.len() > 512
            || name.len() > 512
            || name.contains(char::is_control)
            || crate::workspace::redact(name) != name
        {
            return Err(INVALID);
        }
        let id = format!(
            "gf_{}",
            &hash(&format!("{}:{project}:{key}", project.len()))[..32]
        );
        nodes.insert(
            id.clone(),
            json!({"id":id,"type":node_kind(node,name),"name":name}),
        );
        if ids.insert(key, id).is_some() {
            return Err(INVALID);
        }
    }
    for link in links {
        let endpoint = |k: &str| identifier(&link[k]).and_then(|s| ids.get(&s));
        let (Some(from), Some(to)) = (endpoint("source"), endpoint("target")) else {
            continue;
        };
        let kind = match nonempty(link, "relation").or_else(|| nonempty(link, "type")) {
            Some("imports" | "source") => "imports",
            Some("calls" | "uses") => "uses",
            Some("requires" | "inherits" | "depends_on") => "depends_on",
            _ => "related_to",
        };
        let weight = match nonempty(link, "confidence") {
            Some("EXTRACTED") => 0.9,
            Some("INFERRED") => 0.6,
            Some("AMBIGUOUS") => 0.3,
            _ => 0.5,
        };
        edges.insert(
            format!("{from}:{to}"),
            json!({"sourceNodeId":from,"targetNodeId":to,"type":kind,"weight":weight}),
        );
    }
    let imported = edges.len();
    let mut index = store.memories.write().await;
    let mut merged_nodes = 0;
    let mut merged_edges = 0;
    let mut stamp = iso(Utc::now());
    if let Some(old) = index.graphify.get(project) {
        if let Some(created) = nonempty(old, "createdAt") {
            stamp = created.to_owned();
        }
        for node in old["nodes"].as_array().ok_or(INVALID)? {
            let id = nonempty(node, "id").ok_or(INVALID)?;
            if index.graph_reset.contains(id) {
                continue;
            }
            if nodes.contains_key(id) {
                merged_nodes += 1;
            } else {
                nodes.insert(id.to_owned(), node.clone());
            }
        }
        for edge in old["edges"].as_array().ok_or(INVALID)? {
            if ["sourceNodeId", "targetNodeId"].iter().any(|k| {
                index
                    .graph_reset
                    .contains(nonempty(edge, k).unwrap_or_default())
            }) {
                continue;
            }
            let id = format!(
                "{}:{}",
                nonempty(edge, "sourceNodeId").ok_or(INVALID)?,
                nonempty(edge, "targetNodeId").ok_or(INVALID)?
            );
            if let std::collections::btree_map::Entry::Vacant(e) = edges.entry(id) {
                e.insert(edge.clone());
            } else {
                merged_edges += 1;
            }
        }
    }
    if nodes.len() > 1024 || edges.len() > 2048 {
        return Err(INVALID);
    }
    let row = json!({"id":project,"project":project,"createdAt":stamp,"nodes":nodes.into_values().collect::<Vec<_>>(),"edges":edges.into_values().collect::<Vec<_>>()});
    if row.to_string().len() > MAX_BYTES {
        return Err(INVALID);
    }
    state(
        c,
        "set",
        json!({"scope":SCOPE_GRAPH,"key":project,"value":row}),
    )
    .await?;
    index.graphify.insert(project.to_owned(), row);
    if ids.values().any(|id| index.graph_reset.contains(id)) {
        let mut hidden = index.graph_reset.clone();
        for id in ids.values() {
            hidden.remove(id);
        }
        state(c,"set",json!({"scope":"mem:native:graph-reset","key":"origins","value":{"id":"origins","hidden":hidden}})).await?;
        index.graph_reset = hidden;
    }
    Ok(
        json!({"success":true,"path":path,"nodesRead":raw.len(),"edgesRead":links.len(),"nodesImported":raw.len(),"edgesImported":imported,
        "newNodes":raw.len()-merged_nodes,"newEdges":imported-merged_edges,"mergedNodes":merged_nodes,"mergedEdges":merged_edges,
        "skippedEdges":links.len()-imported,"truncated":false,"limits":{"maxNodes":1024,"maxEdges":2048},"droppedNodes":0,"droppedEdges":0}),
    )
}
