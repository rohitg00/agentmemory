use super::*;
use crate::{records, Store};
use iii_sdk::IIIClient;

// Native reflection is deterministic. Count independent sources per concept
// and never retain memory contents, including after a source is forgotten.
pub(super) async fn execute(c: &IIIClient, store: &Store, op: &str, args: &Value) -> Reply {
    records::strings(args, &["project", "query"])?;
    let mut insights = store.insights.lock(c).await?;
    let index = store.memories.read().await;
    let now = Utc::now();
    if op == "reflect" {
        records::fields(args, &["project", "maxClusters"])?;
        let limit = page_number(args, "maxClusters", 10)?.min(20);
        if limit == 0 {
            return Err("positive maxClusters required");
        }
        let graph = Graph::from_rows(&index, args);
        let mut created = 0;
        let mut unchanged = 0;
        let mut reinforced = 0;
        let mut deferred = 0;
        for (key, node) in &graph.nodes {
            if node.kind != "concept" {
                continue;
            }
            let sources = node
                .sources
                .iter()
                .filter(|id| index.rows[**id].get("sessionId").is_none())
                .copied()
                .take(50)
                .collect::<Vec<_>>();
            if sources.len() < 2 {
                continue;
            }
            let id = format!("ins_{}", maintenance::fingerprint(key));
            let previous = insights.data.get(&id);
            if previous.is_some_and(|r| r["sourceMemoryIds"] == json!(sources)) {
                unchanged += 1;
                continue;
            }
            if created + reinforced >= limit {
                deferred += 1;
                continue;
            }
            let ts = records::iso(now);
            let (first, count) = if let Some(old) = previous
                .filter(|row| names(row, "sourceMemoryIds").all(|source| sources.contains(&source)))
            {
                reinforced += 1;
                (
                    old["createdAt"].clone(),
                    old["reinforcements"].as_u64().unwrap_or_default() + 1,
                )
            } else {
                created += 1;
                (json!(ts), 0)
            };
            let row = json!({"id":id,"sourceMemoryIds":sources,"reinforcements":count,"createdAt":first,"updatedAt":ts});
            insights.set(c, row).await?;
        }
        return Ok(
            json!({"success":true,"newInsights":created,"reinforced":reinforced,"clustersProcessed":created+reinforced,
        "clustersSkipped":unchanged,"clustersUnchanged":unchanged,"clustersDeferred":deferred,"clustersBusy":0,"outOfTime":false,
        "clusterStrategy":"graph","usedFallback":false,"llm":false,"failedClusters":0,"rejectedInsights":0}),
        );
    }
    let search = op == "insights/search";
    records::fields(
        args,
        if search {
            &["project", "limit", "query", "minConfidence"]
        } else {
            &["project", "limit", "minConfidence"]
        },
    )?;
    let query = if search {
        nonempty(args, "query")
            .ok_or("query required")?
            .to_lowercase()
    } else {
        String::new()
    };
    let terms = query.split_whitespace().collect::<Vec<_>>();
    let min = minimum(args)?;
    let limit = page_number(args, "limit", if search { 10 } else { 50 })?.min(100);
    if limit == 0 {
        return Err("positive limit required");
    }
    let mut hits = vec![];
    for (id, row) in &insights.data {
        let ids = names(row, "sourceMemoryIds").collect::<Vec<_>>();
        if ids.len() < 2
            || !ids.iter().all(|key| {
                index.rows.get(*key).is_some_and(|r| {
                    !index.graph_reset.contains(*key) && visible(r, args, now.timestamp_millis())
                })
            })
        {
            continue;
        }
        let first = &index.rows[ids[0]];
        let project = project(first);
        let Some(name) = names(first, "concepts").find(|name| {
            format!(
                "ins_{}",
                maintenance::fingerprint(&format!("concept:{}:{project}:{name}", project.len()))
            ) == *id
        }) else {
            continue;
        };
        if !ids.iter().all(|k| {
            super::project(&index.rows[*k]) == project
                && names(&index.rows[*k], "concepts").any(|s| s == name)
        }) {
            continue;
        }
        let confidence = (5 + ids.len().min(4)) as f64 / 10.0;
        if confidence < min {
            continue;
        }
        let title = format!("Recurring concept: {name}");
        let content = format!("{} distinct memories reference {name}.", ids.len());
        let text = format!("{title} {content}").to_lowercase();
        let mut score = confidence;
        if search {
            let matches = terms.iter().filter(|term| text.contains(**term)).count();
            if matches == 0 {
                continue;
            }
            score *= matches as f64 / terms.len() as f64;
        }
        let mut item = json!({"id":id,"sourceMemoryIds":ids,"confidence":confidence,"sourceConceptCluster":[name],"tags":[name],"content":content,"title":title,
            "reinforcements":row["reinforcements"],"sourceLessonIds":[],"sourceCrystalIds":[],"createdAt":row["createdAt"],"updatedAt":row["updatedAt"],"decayRate":0.05});
        if !project.is_empty() {
            item["project"] = json!(project)
        }
        if search {
            item["score"] = json!(score)
        }
        hits.push((score, item));
    }
    hits.sort_by(|a, b| b.0.total_cmp(&a.0));
    let items = hits
        .into_iter()
        .take(limit)
        .map(|(_, item)| item)
        .collect::<Vec<_>>();
    Ok(json!({"success":true,"insights":items}))
}
