use crate::archive::state;
use crate::memory::{nonempty, page_number, visible, Index, Reply};
use chrono::Utc;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashSet};

#[path = "graphify_nodes.rs"]
mod graphify_nodes;
#[path = "graph_sources.rs"]
mod sources;

fn target_id(kind: &str, project: &str, name: &str) -> String {
    format!("{kind}:{}:{project}:{name}", project.len())
}

fn edge_id(from: &str, to: &str) -> String {
    format!("link:{}:{from}:{to}", from.len())
}

const LINKS: [(&str, &str, &str); 2] = [
    ("files", "file", "uses"),
    ("concepts", "concept", "related_to"),
];

fn project(row: &Value) -> &str {
    row[if row.get("sessionId").is_some() {
        "captureProject"
    } else {
        "project"
    }]
    .as_str()
    .unwrap_or_default()
}

fn names<'a>(row: &'a Value, field: &str) -> impl Iterator<Item = &'a str> {
    row[field]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

struct Node<'a> {
    kind: &'static str,
    name: &'a str,
    project: &'a str,
    created: &'a str,
    sources: BTreeSet<&'a str>,
    degree: usize,
}

impl Node<'_> {
    fn source_sample(&self) -> Vec<&str> {
        self.sources.iter().rev().take(32).rev().copied().collect()
    }
}

#[derive(Default)]
struct Graph<'a> {
    nodes: BTreeMap<String, Node<'a>>,
    edges: BTreeMap<(&'a str, String), &'static str>,
}

impl<'a> Graph<'a> {
    fn from_rows(index: &'a Index, args: &Value) -> Self {
        Self::from_filter(index, args, |_| true)
    }

    fn from_filter(index: &'a Index, args: &Value, include: impl Fn(&Value) -> bool) -> Self {
        let mut graph = Graph::default();
        let now = Utc::now().timestamp_millis();
        for row in index.rows.values().filter(|r| {
            include(r)
                && visible(r, args, now)
                && !index
                    .graph_reset
                    .contains(r["id"].as_str().unwrap_or_default())
        }) {
            let id = row["id"].as_str().unwrap();
            let observation = row.get("sessionId").is_some();
            let project = project(row);
            let created = row[if observation {
                "timestamp"
            } else {
                "createdAt"
            }]
            .as_str()
            .unwrap_or_default();
            let mut origin = Node {
                kind: if observation { "event" } else { "decision" },
                name: row["title"].as_str().unwrap_or_default(),
                project,
                created,
                sources: BTreeSet::from([id]),
                degree: 0,
            };
            for (field, kind, edge) in LINKS {
                for name in names(row, field) {
                    let target = target_id(kind, project, name);
                    if graph.edges.insert((id, target.clone()), edge).is_some() {
                        continue;
                    }
                    let node = graph.nodes.entry(target).or_insert_with(|| Node {
                        kind,
                        name,
                        project,
                        created,
                        sources: BTreeSet::new(),
                        degree: 0,
                    });
                    node.sources.insert(id);
                    node.created = node.created.min(created);
                    node.degree += 1;
                    origin.degree += 1;
                }
            }
            graph.nodes.insert(id.to_string(), origin);
        }
        graphify_nodes::add(&mut graph, index, args);
        graph
    }

    // Counts need only unique names per project and unique links per document.
    // Avoid allocating graph nodes, IDs and source lists on dashboard refreshes.
    fn stats(index: &Index, args: &Value) -> Value {
        let mut nodes = BTreeMap::new();
        let mut edges = BTreeMap::new();
        let mut targets = HashSet::new();
        let mut seen = HashSet::new();
        let now = Utc::now().timestamp_millis();
        for row in index.rows.values().filter(|r| {
            visible(r, args, now)
                && !index
                    .graph_reset
                    .contains(r["id"].as_str().unwrap_or_default())
        }) {
            let source = if row.get("sessionId").is_some() {
                "event"
            } else {
                "decision"
            };
            *nodes.entry(source).or_insert(0usize) += 1;
            let project = project(row);
            for (field, kind, edge) in LINKS {
                seen.clear();
                for name in names(row, field).filter(|s| seen.insert(*s)) {
                    if targets.insert((project, kind, name)) {
                        *nodes.entry(kind).or_insert(0usize) += 1;
                    }
                    *edges.entry(edge).or_insert(0usize) += 1;
                }
            }
        }
        if !index.graphify.is_empty() {
            let mut graph = Graph::default();
            graphify_nodes::add(&mut graph, index, args);
            for node in graph.nodes.values() {
                *nodes.entry(node.kind).or_insert(0) += 1
            }
            for edge in graph.edges.values() {
                *edges.entry(*edge).or_insert(0) += 1
            }
        }
        json!({"totalNodes":nodes.values().sum::<usize>(),"totalEdges":edges.values().sum::<usize>(),
            "nodesByType":nodes,"edgesByType":edges,"fromSnapshot":false,"fromIndex":false,
            "available":true,"coverage":"partial","warning":"Derived from visible documents, files and concepts."})
    }

    fn neighbors(&self, start: &'a str, depth: usize) -> HashSet<&str> {
        let mut reachable = HashSet::from([start]);
        for _ in 0..depth {
            let mut next = HashSet::new();
            for (from, to) in self.edges.keys() {
                if reachable.contains(from) {
                    next.insert(to.as_str());
                }
                if reachable.contains(to.as_str()) {
                    next.insert(*from);
                }
            }
            let old = reachable.len();
            reachable.extend(next);
            if reachable.len() == old {
                break;
            }
        }
        reachable
    }

    fn query(&self, args: &'a Value) -> Reply {
        let limit = page_number(args, "limit", 500)?.clamp(1, 500);
        let offset = page_number(args, "offset", 0)?;
        let max_depth = page_number(args, "maxDepth", 3)?.min(5);
        let query = nonempty(args, "query").map(str::to_lowercase);
        let kind = nonempty(args, "nodeType");
        let start = nonempty(args, "startNodeId").filter(|_| query.is_none());
        let reachable = start.map(|id| self.neighbors(id, max_depth));
        let mut ids = HashSet::new();
        let mut nodes = Vec::new();
        let mut degrees = BTreeMap::new();
        let mut total = 0;
        for (id, node) in &self.nodes {
            if kind.is_some_and(|k| k != node.kind)
                || query
                    .as_ref()
                    .is_some_and(|q| !node.name.to_lowercase().contains(q))
                || reachable
                    .as_ref()
                    .is_some_and(|set| !set.contains(id.as_str()))
            {
                continue;
            }
            total += 1;
            if total <= offset || nodes.len() == limit {
                continue;
            }
            ids.insert(id.as_str());
            degrees.insert(id, node.degree);
            nodes.push(
                json!({"id":id,"type":node.kind,"name":node.name,"project":node.project,
                "properties":{},"sourceObservationIds":node.source_sample(),"createdAt":node.created}),
            );
        }
        let mut edges = Vec::new();
        for ((from, to), kind) in &self.edges {
            if ids.contains(from) && ids.contains(to.as_str()) {
                let origin = &self.nodes[*from];
                edges.push(json!({"id":edge_id(from, to),"sourceNodeId":from,"targetNodeId":to,
                    "project":origin.project,"type":kind,"sourceObservationIds":origin.sources,"createdAt":origin.created,"weight":1}));
            }
        }
        let unfiltered = query.is_none() && kind.is_none() && start.is_none();
        Ok(
            json!({"nodes":nodes,"edges":edges,"depth":if start.is_some(){max_depth}else{0},
            "totalNodes":total,"totalEdges":if unfiltered {self.edges.len()} else {edges.len()},
            "truncated":total>nodes.len(),"limit":limit,"offset":offset,"fromSnapshot":false,"degrees":degrees}),
        )
    }
}

pub fn execute(index: &Index, op: &str, args: &Value) -> Reply {
    for (k, v) in args.as_object().unwrap() {
        let valid = match k.as_str() {
            "project" if op == "graph-query" => {
                v.as_str().is_some_and(|s| !s.is_empty() && s == s.trim())
            }
            "project" | "agentId" => true,
            _ if op == "graph-stats" => false,
            "query" | "nodeType" | "startNodeId" => nonempty(args, k).is_some(),
            "limit" | "offset" | "maxDepth" => v.is_u64(),
            "overview" => v.is_boolean(),
            "sourceKind" | "sourceId" | "sourceCursor" => v.is_string(),
            _ => false,
        };
        if !valid {
            return Err("unsupported or invalid graph argument");
        }
    }
    if op == "graph-stats" {
        Ok(Graph::stats(index, args))
    } else if ["sourceKind", "sourceId", "sourceCursor"]
        .iter()
        .any(|k| args.get(k).is_some())
    {
        sources::query(index, args)
    } else {
        Graph::from_rows(index, args).query(args)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn project_partition_and_bidirectional_paths() {
        let mut index = Index::default();
        for (id, project) in [("a", "p"), ("b", "p"), ("c", "other")] {
            index.insert(json!({"id":id,"project":project,"title":id,"concepts":["tree","tree"]}));
        }
        let stats = execute(&index, "graph-stats", &json!({})).unwrap();
        assert_eq!(stats["totalNodes"], 5);
        assert_eq!(stats["totalEdges"], 3);
        let full = execute(&index, "graph-query", &json!({})).unwrap();
        assert_eq!(stats["totalNodes"], full["totalNodes"]);
        assert_eq!(stats["totalEdges"], full["totalEdges"]);
        let args = json!({"startNodeId":"a","maxDepth":2});
        let result = execute(&index, "graph-query", &args).unwrap();
        assert_eq!(result["totalNodes"], 3);
        assert_eq!(result["totalEdges"], 2);
        assert!(result["degrees"].get("c").is_none());
        index.remove("b");
        let filtered = execute(
            &index,
            "graph-query",
            &json!({"query":"TREE","project":"p"}),
        )
        .unwrap();
        assert_eq!(filtered["nodes"][0]["sourceObservationIds"], json!(["a"]));
    }
}

#[path = "graph_admin.rs"]
mod admin;
#[path = "graph_consolidation.rs"]
mod consolidation;
pub use admin::{document, followup};

#[path = "graph_maintenance.rs"]
mod maintenance;

#[path = "graph_insights.rs"]
mod insights;
#[path = "graph_relations.rs"]
mod relations;
#[path = "graph_vision.rs"]
mod vision;

fn minimum(args: &Value) -> Result<f64, &'static str> {
    match args.get("minConfidence") {
        None => Ok(0.0),
        Some(v) => v
            .as_f64()
            .or_else(|| v.as_str()?.parse().ok())
            .filter(|n| n.is_finite())
            .map(|n| n.clamp(0.0, 1.0))
            .ok_or("invalid minConfidence"),
    }
}
pub async fn extended(
    client: &iii_sdk::IIIClient,
    store: &crate::Store,
    op: &str,
    args: &Value,
) -> Reply {
    if matches!(op, "vision-search" | "vision-embed") {
        return vision::execute(client, store, op, args).await;
    }
    if op.starts_with("relations-") {
        return relations::execute(client, store, op, args).await;
    }
    if matches!(op, "reflect" | "insights" | "insights/search") {
        return insights::execute(client, store, op, args).await;
    }
    if matches!(
        op,
        "consolidate"
            | "consolidate-pipeline"
            | "consolidation/status"
            | "slot/reflect"
            | "evict"
            | "auto-forget"
    ) {
        return consolidation::execute(client, store, op, args).await;
    }
    if !op.starts_with("graph/") {
        return admin::execute(client, store, op, args).await;
    }
    maintenance::execute(client, store, op, args).await
}

const RESET: &str = "mem:native:graph-reset";
pub async fn load_reset(
    client: &iii_sdk::IIIClient,
    index: &mut Index,
) -> Result<(), iii_sdk::Error> {
    for row in crate::stored_rows(client, "mem:native:graphify", "id").await? {
        let id = nonempty(&row, "id").ok_or("invalid graph import id")?;
        if row["project"] != id || !row["nodes"].is_array() || !row["edges"].is_array() {
            return Err("invalid structural graph".into());
        }
        index.graphify.insert(id.to_owned(), row);
    }
    let keys = reset_keys(client).await?;
    if keys.contains("origins") {
        let row = state(client, "get", json!({"scope":RESET,"key":"origins"})).await?;
        let mut remaining = keys;
        if row["id"] != "origins" {
            return Err("invalid graph reset manifest".into());
        }
        if let Some(pages) = row.get("pages") {
            for page in pages
                .as_array()
                .filter(|p| !p.is_empty())
                .ok_or("invalid reset pages")?
            {
                let key = page
                    .as_str()
                    .filter(|id| id.starts_with("page:"))
                    .ok_or("invalid reset page")?;
                if !remaining.remove(key) {
                    return Err("missing graph reset page".into());
                }
                let part = state(client, "get", json!({"scope":RESET,"key":key})).await?;
                if part["id"] != key {
                    return Err("invalid graph reset page".into());
                }
                load_origins(index, &part)?;
            }
        } else {
            load_origins(index, &row)?;
        }
        prune_reset(client, remaining).await;
    } else {
        prune_reset(client, keys).await;
    }
    Ok(())
}

fn load_origins(index: &mut Index, row: &Value) -> Result<(), &'static str> {
    for key in row["hidden"]
        .as_array()
        .ok_or("invalid graph reset record")?
    {
        let id = key.as_str().ok_or("invalid graph source id")?;
        if index.rows.contains_key(id) || id.starts_with("gf_") {
            index.graph_reset.insert(id.to_owned());
        }
    }
    Ok(())
}

async fn reset_keys(client: &iii_sdk::IIIClient) -> Result<HashSet<String>, &'static str> {
    let listing = state(client, "list_keys", json!({"scope":RESET})).await?;
    listing
        .as_array()
        .or_else(|| listing["keys"].as_array())
        .ok_or("invalid graph reset keys")?
        .iter()
        .map(|key| {
            key.as_str()
                .map(str::to_owned)
                .ok_or("invalid graph reset key")
        })
        .collect()
}

async fn prune_reset(client: &iii_sdk::IIIClient, keys: HashSet<String>) {
    // A crash before or after publication leaves only unreferenced pages.
    // Cleanup is retryable at startup and must never roll back a published reset.
    for key in keys.into_iter().filter(|k| k.starts_with("page:")) {
        let _ = state(client, "delete", json!({"scope":RESET,"key":key})).await;
    }
}

pub(crate) async fn save_reset(
    client: &iii_sdk::IIIClient,
    hidden: &HashSet<String>,
) -> Result<(), &'static str> {
    let old = reset_keys(client).await?;
    let mut ids = hidden.iter();
    let record = if ids.len() <= 64 {
        json!({"id":"origins","hidden":hidden})
    } else {
        let mut pages = Vec::new();
        while ids.len() != 0 {
            let page = ids.by_ref().take(64).collect::<Vec<_>>();
            let key = format!("page:{}", uuid::Uuid::new_v4());
            state(
                client,
                "set",
                json!({"scope":RESET,"key":key,"value":{"id":key,"hidden":page}}),
            )
            .await?;
            pages.push(key);
        }
        json!({"id":"origins","pages":pages})
    };
    state(
        client,
        "set",
        json!({"scope":RESET,"key":"origins","value":record}),
    )
    .await?;
    prune_reset(client, old).await;
    Ok(())
}
