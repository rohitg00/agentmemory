use super::*;
use crate::{records, sessions::History, Store};
use base64::{engine::general_purpose::STANDARD, Engine};
use iii_sdk::{protocol::TriggerRequest, IIIClient};
use std::time::Duration;

const MODEL: &str = "clip-vit-base-patch32-v1";
const IMAGES: &str = "mem:native:image-embeddings";
const REFS: &str = "mem:image-refs";
const UNAVAILABLE: &str = "CLIP unavailable";
const UNREGISTERED: &str = "imageRef not registered in mem:image-refs";
const SIZE: usize = 512;

fn managed(root: &str, path: &str) -> bool {
    let Some((hash, ext)) = path.strip_prefix(root).and_then(|p| p.split_once('.')) else {
        return false;
    };
    hash.len() == 64
        && hash
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        && matches!(ext, "png" | "jpg" | "webp" | "gif")
}

fn image_bytes(value: &str) -> Option<&str> {
    let raw = if let Some((header, bytes)) = value.split_once(',') {
        if !matches!(
            header,
            "data:image/png;base64"
                | "data:image/jpeg;base64"
                | "data:image/jpg;base64"
                | "data:image/webp;base64"
                | "data:image/gif;base64"
        ) {
            return None;
        }
        bytes
    } else {
        value
    };
    if raw.is_empty() || raw.len() > 1_048_576 {
        return None;
    }
    STANDARD.decode(raw).ok()?;
    Some(raw)
}

async fn get(c: &IIIClient, scope: &str, key: &str) -> Reply {
    c.trigger(TriggerRequest::new(
        "state::get",
        json!({"scope":scope,"key":key}),
    ))
    .await
    .map_err(|_| "storage unavailable")
}

async fn registered(c: &IIIClient, path: &str) -> Result<bool, &'static str> {
    Ok(get(c, REFS, path).await?.as_u64().is_some_and(|v| v > 0))
}

fn has_owner(h: &History, owner: &Value) -> bool {
    let session = nonempty(owner, "sessionId");
    if session.is_some_and(|s| !h.sessions.contains_key(s)) {
        return false;
    }
    if let Some(id) = nonempty(owner, "observationId") {
        return h
            .observations
            .get(id)
            .is_some_and(|o| session.is_none_or(|s| o["sessionId"] == s));
    }
    session.is_some()
}

fn vector(row: &Value) -> Option<&[Value]> {
    let values = row["vector"].as_array()?;
    if row["model"] != MODEL || values.len() != SIZE {
        return None;
    }
    let mut norm = 0.0;
    for v in values {
        let number = v.as_f64()?;
        norm += number * number;
    }
    ((norm - 1.0).abs() <= 0.01).then_some(values)
}

fn similarity(a: &[Value], b: &[Value]) -> f64 {
    let (mut dot, mut x, mut y) = (0.0, 0.0, 0.0);
    for (v, w) in a.iter().zip(b) {
        let (v, w) = (v.as_f64().unwrap(), w.as_f64().unwrap());
        dot += v * w;
        x += v * v;
        y += w * w;
    }
    (dot / (x * y).sqrt()).clamp(-1.0, 1.0)
}

async fn save(c: &IIIClient, store: &Store, path: &str, args: &Value, values: &[Value]) -> Reply {
    // Serialize the owner read/modify/write only. Capture deletion can race the encoder.
    let _write = store.vision_lock.lock().await;
    let prior = get(c, IMAGES, path).await?;
    let mut owners = prior["owners"].as_array().cloned().unwrap_or_default();
    let mut owner = json!({});
    for key in ["sessionId", "observationId"] {
        if let Some(value) = nonempty(args, key) {
            owner[key] = value.into();
        }
    }
    if owner.as_object().is_some_and(|o| !o.is_empty()) {
        let h = store.sessions.read().await;
        if !has_owner(&h, &owner) {
            return Err("unknown image owner");
        }
        owners.retain(|o| o != &owner && has_owner(&h, o));
        owners.push(owner);
        owners.drain(..owners.len().saturating_sub(500));
    }
    if !registered(c, path).await? {
        return Err(UNREGISTERED);
    }
    let record = json!({"imageRef":path,"owners":owners,"vector":values,"model":MODEL,"updatedAt":records::iso(Utc::now())});
    c.trigger(TriggerRequest::new(
        "state::set",
        json!({"scope":IMAGES,"key":path,"value":record}),
    ))
    .await
    .map_err(|_| "storage unavailable")?;
    crate::memory::log_audit(c, "vision_embed", path).await;
    Ok(json!({"success":true,"imageRef":path,"dimensions":SIZE}))
}

async fn search(
    c: &IIIClient,
    store: &Store,
    root: &str,
    query: &[Value],
    session: Option<&str>,
    limit: usize,
) -> Reply {
    let listing = c
        .trigger(TriggerRequest::new(
            "state::list_keys",
            json!({"scope":IMAGES}),
        ))
        .await
        .map_err(|_| "storage unavailable")?;
    let keys = listing
        .as_array()
        .or_else(|| listing["keys"].as_array())
        .ok_or("storage unavailable")?;
    // Keep at most K results resident. Image vectors never enter the text index.
    let mut best = Vec::<(f64, Value)>::with_capacity(limit + 1);
    let mut total = 0;
    for path in keys
        .iter()
        .filter_map(Value::as_str)
        .filter(|p| managed(root, p))
    {
        let row = get(c, IMAGES, path).await?;
        if row["imageRef"] != path {
            continue;
        }
        let Some(values) = vector(&row) else { continue };
        let Some(owners) = row["owners"].as_array() else {
            continue;
        };
        let mut hit = json!({"imageRef":path,"updatedAt":row["updatedAt"]});
        if !owners.is_empty() || session.is_some() {
            let h = store.sessions.read().await;
            let Some(owner) = owners
                .iter()
                .rev()
                .find(|o| session.is_none_or(|s| o["sessionId"] == s) && has_owner(&h, o))
            else {
                continue;
            };
            for key in ["sessionId", "observationId"] {
                if let Some(value) = nonempty(owner, key) {
                    hit[key] = value.into();
                }
            }
        }
        if !registered(c, path).await? {
            continue;
        }
        let score = similarity(query, values);
        hit["score"] = score.into();
        total += 1;
        let pos = best.partition_point(|(s, r)| {
            *s > score || (*s == score && r["imageRef"].as_str() < Some(path))
        });
        if pos < limit {
            best.insert(pos, (score, hit));
            best.truncate(limit);
        }
    }
    Ok(
        json!({"success":true,"results":best.into_iter().map(|(_,v)|v).collect::<Vec<_>>(),"total":total}),
    )
}

pub(super) async fn execute(c: &IIIClient, store: &Store, op: &str, args: &Value) -> Reply {
    let embed = op == "vision-embed";
    let allowed: &[&str] = if embed {
        &["imageRef", "sessionId", "observationId"]
    } else {
        &[
            "queryImageRef",
            "queryText",
            "queryImageBase64",
            "sessionId",
            "topK",
            "limit",
        ]
    };
    records::fields(args, allowed)?;
    records::strings(
        args,
        &[
            "imageRef",
            "queryImageRef",
            "queryText",
            "sessionId",
            "observationId",
        ],
    )?;
    let top = page_number(args, "topK", page_number(args, "limit", 10)?)?.min(50);
    if top == 0 {
        return Err("topK must be a positive integer");
    }
    let path = nonempty(args, if embed { "imageRef" } else { "queryImageRef" });
    let text = nonempty(args, "queryText");
    let bytes = args.get("queryImageBase64");
    if [path.is_some(), text.is_some(), bytes.is_some()]
        .into_iter()
        .filter(|v| *v)
        .count()
        != 1
    {
        return Err("expected one image or text input");
    }
    let root = store
        .vision_root
        .as_deref()
        .ok_or("image embeddings disabled")?;
    let payload = if let Some(path) = path {
        if !managed(root, path) || !registered(c, path).await? {
            return Err(UNREGISTERED);
        }
        json!({"imageRef":path})
    } else if let Some(text) = text {
        json!({"text":text})
    } else {
        let raw = bytes
            .and_then(Value::as_str)
            .and_then(image_bytes)
            .ok_or("invalid image data")?;
        json!({"imageBase64":raw})
    };
    let mut request = TriggerRequest::new("mem::embed::clip", payload);
    request.timeout_ms = Some(4000);
    let result = c.trigger(request).await.map_err(|_| UNAVAILABLE)?;
    let query = vector(&result).ok_or(UNAVAILABLE)?;
    if embed {
        return save(c, store, path.ok_or(UNREGISTERED)?, args, query).await;
    }
    if let Some(path) = path {
        if !registered(c, path).await? {
            return Err(UNREGISTERED);
        }
    }
    tokio::time::timeout(
        Duration::from_secs(4),
        search(c, store, root, query, nonempty(args, "sessionId"), top),
    )
    .await
    .map_err(|_| "CLIP unavailable: search deadline elapsed")?
}
