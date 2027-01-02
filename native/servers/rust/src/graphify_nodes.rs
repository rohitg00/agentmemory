use super::*;

pub(super) fn add<'a>(graph: &mut Graph<'a>, index: &'a Index, args: &Value) {
    if nonempty(args, "agentId").is_some() {
        return;
    }
    for data in index.graphify.values() {
        let project = project(data);
        if nonempty(args, "project").is_some_and(|p| p != project) {
            continue;
        }
        let created = nonempty(data, "createdAt").unwrap_or_default();
        for row in data["nodes"].as_array().into_iter().flatten() {
            let Some(id) = nonempty(row, "id") else {
                continue;
            };
            if !id.starts_with("gf_") || index.graph_reset.contains(id) {
                continue;
            }
            let kind = match nonempty(row, "type") {
                Some("file") => "file",
                Some("concept") => "concept",
                Some("decision") => "decision",
                Some("function") => "function",
                _ => continue,
            };
            let Some(name) = nonempty(row, "name") else {
                continue;
            };
            graph.nodes.insert(
                id.to_owned(),
                Node {
                    kind,
                    name,
                    project,
                    created,
                    sources: BTreeSet::new(),
                    degree: 0,
                },
            );
        }
        for edge in data["edges"].as_array().into_iter().flatten() {
            let (Some(from), Some(to)) = (
                nonempty(edge, "sourceNodeId"),
                nonempty(edge, "targetNodeId"),
            ) else {
                continue;
            };
            if ![from, to].iter().all(|id| {
                id.starts_with("gf_") && graph.nodes.get(*id).is_some_and(|n| n.project == project)
            }) {
                continue;
            }
            let kind = match nonempty(edge, "type") {
                Some("imports") => "imports",
                Some("uses") => "uses",
                Some("depends_on") => "depends_on",
                _ => "related_to",
            };
            if graph.edges.insert((from, to.to_owned()), kind).is_none() {
                for id in [from, to] {
                    if let Some(node) = graph.nodes.get_mut(id) {
                        node.degree += 1;
                    }
                }
            }
        }
    }
}
