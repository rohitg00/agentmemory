use crate::memory::{Index, Search};
use chrono::Utc;
use iii_sdk::{protocol::TriggerRequest, IIIClient};
use serde_json::{json, Value};
use std::{collections::HashMap, sync::Arc};
use tokio::{
    sync::Mutex,
    time::{timeout, Duration},
};

const MODEL: &str = "all-MiniLM-L6-v2-cuda-v1";
const DIMENSIONS: usize = 384;
const BATCH: usize = 32;
pub type Vector = Box<[f32; DIMENSIONS]>;

#[derive(Default)]
pub struct Cache {
    pub vectors: HashMap<String, Vector>,
    pub embedded: usize,
}

fn prefix(text: &str) -> &str {
    let text = text.trim();
    if text.len() <= 4096 {
        return text;
    }
    let mut units = 0;
    for (i, c) in text.char_indices() {
        units += c.len_utf16();
        if units > 4096 {
            return &text[..i];
        }
    }
    text
}

fn embedding_text(row: &Value) -> Option<&str> {
    // Replay retains a safe title and deliberately omits transcript text.
    ["content", "narrative", "title"]
        .into_iter()
        .find_map(|key| crate::memory::nonempty(row, key))
        .map(prefix)
}

fn decode(reply: &Value, count: usize) -> Option<Vec<Vector>> {
    let rows = reply["vectors"].as_array()?;
    if reply["model"] != MODEL || rows.len() != count {
        return None;
    }
    rows.iter()
        .map(|row| {
            let components = row.as_array()?;
            if components.len() != DIMENSIONS {
                return None;
            }
            let mut vector = Box::new([0f32; DIMENSIONS]);
            let mut norm = 0f32;
            for (slot, component) in vector.iter_mut().zip(components) {
                *slot = component.as_f64()? as f32;
                norm += *slot * *slot;
            }
            ((norm - 1.).abs() <= 0.01).then_some(vector)
        })
        .collect()
}

async fn embed(client: &IIIClient, texts: &[&str]) -> Option<Vec<Vector>> {
    if texts.iter().any(|s| s.is_empty()) {
        return None;
    }
    let mut request = TriggerRequest::new("mem::embed::cuda", json!({"texts":texts}));
    request.timeout_ms = Some(2000);
    decode(&client.trigger(request).await.ok()?, texts.len())
}

pub async fn prepare(
    client: &IIIClient,
    store: &crate::Store,
    loader: &Mutex<()>,
    search: &Search<'_>,
) -> Option<Vector> {
    timeout(Duration::from_secs(2), async {
        let query = embed(client, &[prefix(search.query)]).await?.pop()?;
        // Serialize only cache fills. Never hold an index lock across a GPU call.
        let _loading = loader.lock().await;
        let pending = {
            let history = search.history(store).await;
            let index = store.memories.read().await;
            let cache = index.cuda.as_deref();
            if cache.is_some_and(|c| c.vectors.len() == index.rows.len()) {
                return Some(query);
            }
            let now = Utc::now().timestamp_millis();
            index
                .rows
                .iter()
                .filter(|(id, row)| {
                    !cache.is_some_and(|c| c.vectors.contains_key(id.as_ref()))
                        && search.eligible(id, row, now, history.as_deref())
                })
                .map(|(_, row)| row.clone())
                .collect::<Vec<_>>()
        };
        for batch in pending.chunks(BATCH) {
            let (rows, texts): (Vec<_>, Vec<_>) = batch
                .iter()
                .filter_map(|row| embedding_text(row).map(|text| (row, text)))
                .unzip();
            if texts.is_empty() {
                continue;
            }
            let vectors = embed(client, &texts).await?;
            let mut index = store.memories.write().await;
            for (row, vector) in rows.into_iter().zip(vectors) {
                index.cache_vector(row, vector);
            }
        }
        Some(query)
    })
    .await
    .ok()
    .flatten()
}

impl Index {
    fn cache_vector(&mut self, row: &Arc<Value>, vector: Vector) {
        let id = row["id"].as_str().expect("validated id");
        // Deletes and replacements can race a batch while it is in flight.
        if self.rows.get(id).is_some_and(|r| Arc::ptr_eq(r, row)) {
            let cache = self.cuda.get_or_insert_with(Default::default);
            cache.vectors.insert(id.to_owned(), vector);
            cache.embedded += 1;
        }
    }
}

pub fn rank(hits: &mut Vec<(&str, f64)>, limit: usize) {
    let order = |a: &(&str, f64), b: &(&str, f64)| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(b.0));
    if hits.len() > limit {
        hits.select_nth_unstable_by(limit, order);
        hits.truncate(limit);
    }
    hits.sort_unstable_by(order);
}

impl Cache {
    pub fn fuse<'a>(
        &'a self,
        mut lexical: Vec<(&'a str, f64)>,
        query: &Vector,
        eligible: impl Fn(&str) -> bool,
    ) -> Vec<(&'a str, f64)> {
        let mut semantic = self
            .vectors
            .iter()
            .filter(|(id, _)| eligible(id))
            .filter_map(|(id, v)| {
                let score = v.iter().zip(query.iter()).map(|(a, b)| a * b).sum::<f32>();
                (score > 0.3).then_some((id.as_str(), f64::from(score)))
            })
            .collect::<Vec<_>>();
        if semantic.is_empty() {
            return lexical;
        }
        rank(&mut lexical, 100);
        rank(&mut semantic, 100);
        let mut scores = HashMap::new();
        for list in [lexical, semantic] {
            for (i, (id, _)) in list.into_iter().enumerate() {
                *scores.entry(id).or_insert(0.) += 1. / (61. + i as f64);
            }
        }
        scores.into_iter().collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vector() -> Vector {
        let mut v = Box::new([0f32; DIMENSIONS]);
        v[0] = 1.;
        v
    }

    #[test]
    fn replay_uses_only_the_safe_title_when_narrative_is_blank() {
        let mut row = json!({"narrative":"  ", "title":"User prompt", "message":"private"});
        assert_eq!(embedding_text(&row), Some("User prompt"));
        row["narrative"] = json!("observed");
        assert_eq!(embedding_text(&row), Some("observed"));
        assert_eq!(embedding_text(&json!({"message":"private"})), None);
    }

    #[test]
    fn validate_model_dimensions_norm_and_complete_batch() {
        let mut reply = json!({"model": MODEL, "vectors":[vector().as_slice()]});
        assert_eq!(decode(&reply, 1).unwrap()[0], vector());
        assert!(decode(&reply, 2).is_none());
        reply["model"] = json!("wrong");
        assert!(decode(&reply, 1).is_none());
        for invalid in [
            json!([]),
            json!(vec![0.; DIMENSIONS]),
            json!(vec![1e200; DIMENSIONS]),
        ] {
            assert!(decode(&json!({"model":MODEL,"vectors":[invalid]}), 1).is_none());
        }
        assert_eq!(prefix(&("x".repeat(4095) + "🍵")).len(), 4095);
    }

    #[test]
    fn fuse_visible_results_and_never_resurrect_a_deleted_or_replaced_row() {
        let mut index = Index::default();
        for id in ["a", "b", "c"] {
            index.insert(json!({"id": id,"content":"word"}));
            index.cache_vector(&index.rows[id].clone(), vector());
        }
        let cache = index.cuda.as_ref().unwrap();
        let mut hits = cache.fuse(vec![("b", 2.)], &vector(), |id| id != "a");
        rank(&mut hits, 10);
        assert_eq!(hits, [("b", 2. / 61.), ("c", 1. / 62.)]);
        let old = index.rows["a"].clone();
        index.remove("a");
        index.cache_vector(&old, vector());
        index.insert(json!({"id":"a","content":"new"}));
        index.cache_vector(&old, vector());
        let cache = index.cuda.as_ref().unwrap();
        assert_eq!(cache.vectors.len(), 2);
        assert_eq!(cache.embedded, 3);
        assert!(!cache.vectors.contains_key("a"));
    }
}
