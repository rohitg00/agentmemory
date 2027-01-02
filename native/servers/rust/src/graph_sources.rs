use super::*;
use std::fmt::Write;

const PAGE: usize = 64;

fn targets(row: &Value) -> impl Iterator<Item = String> + '_ {
    let project = project(row);
    LINKS.into_iter().flat_map(move |(key, kind, _)| {
        names(row, key).map(move |name| target_id(kind, project, name))
    })
}

// Only visible document origins carry evidence. Imported structural nodes have none.
fn keys(index: &Index, args: &Value, kind: &str, id: &str) -> Vec<String> {
    let now = Utc::now().timestamp_millis();
    let eligible =
        |origin: &str, row: &Value| !index.graph_reset.contains(origin) && visible(row, args, now);
    if kind == "observation" {
        let Some(row) = index.rows.get(id).filter(|row| eligible(id, row)) else {
            return Vec::new();
        };
        let mut owners = BTreeSet::from([format!("0{id}")]);
        for target in targets(row) {
            owners.insert(format!("0{target}"));
            owners.insert(format!("1{}", edge_id(id, &target)));
        }
        return owners.into_iter().collect();
    }
    let mut ids = Vec::new();
    for (origin, row) in &index.rows {
        if !eligible(origin, row) {
            continue;
        }
        let target = if kind == "edge" {
            let Some(target) = id.strip_prefix(&edge_id(origin, "")) else {
                continue;
            };
            target
        } else {
            if origin.as_ref() == id {
                ids.push(origin.to_string());
                continue;
            }
            id
        };
        if LINKS.iter().any(|(key, category, _)| {
            target
                .strip_prefix(&target_id(category, project(row), ""))
                .is_some_and(|wanted| names(row, key).any(|name| name == wanted))
        }) {
            ids.push(origin.to_string());
        }
    }
    ids.sort_unstable();
    ids
}

pub(super) fn query(index: &Index, args: &Value) -> Reply {
    let kind = args["sourceKind"].as_str().unwrap_or_default();
    if !matches!(kind, "node" | "edge" | "observation") {
        return Err("sourceKind must be node, edge or observation");
    }
    let id = args["sourceId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("sourceId is required")?;
    let project = nonempty(args, "project").unwrap_or_default();
    let agent = nonempty(args, "agentId").unwrap_or_default();
    let cursor = args["sourceCursor"].as_str().unwrap_or_default();
    if cursor.len() > 53 {
        return Err("Invalid graph source cursor");
    }
    let keys = keys(index, args, kind, id);
    let mut result = json!({"nodes":[],"edges":[],"depth":0});
    let mut offset = 0;
    if keys.len() > PAGE || !cursor.is_empty() {
        // Length prefixes keep separators inside file names unambiguous across workers.
        let mut revision = String::new();
        for key in [kind, id, project, agent]
            .into_iter()
            .chain(keys.iter().map(String::as_str))
        {
            write!(revision, "{}:{key}", key.len()).unwrap();
        }
        let stamp = maintenance::fingerprint(&revision);
        if !cursor.is_empty() {
            offset = cursor
                .split_once('.')
                .and_then(|(_, n)| n.parse::<usize>().ok())
                .filter(|n| {
                    *n > 0 && *n < keys.len() && n % PAGE == 0 && format!("{stamp}.{n}") == cursor
                })
                .ok_or("Invalid graph source cursor")?;
        }
        if offset + PAGE < keys.len() {
            result["sourceCursor"] = json!(format!("{stamp}.{}", offset + PAGE));
        }
    }
    let page = &keys[offset..keys.len().min(offset + PAGE)];
    if kind == "observation" {
        result["sourceOwners"] = Value::Array(page.iter().map(|key| {
            json!({"kind":if key.starts_with('0') { "node" } else { "edge" }, "id":&key[1..]})
        }).collect());
    } else {
        result["sourceIds"] = json!(page);
    }
    Ok(result)
}
