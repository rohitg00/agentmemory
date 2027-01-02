#[path = "versions.rs"]
mod versions;
use crate::sessions::History;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as BASE64, Engine};
use chrono::{DateTime, SecondsFormat, Utc};
use iii_sdk::{protocol::TriggerRequest, Error, IIIClient};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

use uuid::Uuid;

pub(crate) const SCOPE: &str = "mem:native:memories";
pub(crate) type Reply = Result<Value, &'static str>;

#[derive(Default)]
pub struct Index {
    // IDs to reconcile after a multi-record write loses an acknowledgement.
    pub(crate) interrupted: Option<(String, Option<String>)>,
    pub(crate) rows: HashMap<Arc<str>, Indexed>,
    pub(crate) graph_reset: HashSet<String>,
    pub(crate) graphify: HashMap<String, Value>,
    observation_count: usize,
    pub(crate) cuda: Option<Box<crate::cuda::Cache>>,
    ids: Vec<Arc<str>>,
    free: Vec<usize>,
    postings: HashMap<Box<str>, Posting>,
}

// Keep removal metadata with the row instead of a second ID-to-slot table.
// The reverse ID array avoids a JSON lookup for every candidate during ranking.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Indexed {
    row: Arc<Value>,
    slot: usize,
    compact: bool,
}

impl std::ops::Deref for Indexed {
    type Target = Arc<Value>;
    fn deref(&self) -> &Self::Target {
        &self.row
    }
}

impl AsRef<Value> for Indexed {
    fn as_ref(&self) -> &Value {
        &self.row
    }
}

// A rare term needs no separate hash table. Common terms retain constant-time
// updates and deletions even when a whole session is forgotten.
enum Posting {
    Single(usize, usize),
    // Box the table so the common singleton stays two words plus the discriminant.
    #[allow(clippy::box_collection)]
    Many(Box<HashMap<usize, usize>>),
    Dense(Box<Dense>),
}

// A common word can occur in almost every document. Use a zero for absent
// slots, and fall back to a sparse table when a new slot is too far away.
struct Dense {
    counts: Vec<u8>,
    used: usize,
}

impl Dense {
    fn iter(&self) -> impl Iterator<Item = (usize, usize)> + '_ {
        self.counts
            .iter()
            .copied()
            .enumerate()
            .filter(|&(_, n)| n != 0)
            .map(|(slot, n)| (slot, n.into()))
    }
}

impl Posting {
    fn add(&mut self, slot: usize, count: usize) {
        match self {
            Self::Single(id, n) if slot == *id => *n += count,
            Self::Single(id, n) => {
                *self = Self::Many(Box::new(HashMap::from([(*id, *n), (slot, count)])))
            }
            Self::Many(hits) => {
                let n = hits.entry(slot).or_default();
                *n += count;
                if *n != count {
                    return;
                }
                let used = hits.len();
                if used >= 32 && used.is_power_of_two() && slot < used * 2 {
                    let max = *hits.keys().max().unwrap();
                    if max < used * 2 {
                        let mut counts = vec![0; max + 1];
                        for (&id, &n) in hits.iter() {
                            let Ok(n) = u8::try_from(n) else { return };
                            counts[id] = n;
                        }
                        *self = Self::Dense(Box::new(Dense { counts, used }));
                    }
                }
            }
            Self::Dense(dense) => {
                let prior = dense.counts.get(slot).copied().unwrap_or(0);
                let next = u8::try_from(count).ok().and_then(|n| prior.checked_add(n));
                // Keep the exact term frequency, including very long repeated text.
                let Some(next) = next.filter(|_| slot < dense.used * 4) else {
                    let mut hits = dense.iter().collect::<HashMap<_, _>>();
                    *hits.entry(slot).or_default() += count;
                    *self = Self::Many(Box::new(hits));
                    return;
                };
                if slot >= dense.counts.len() {
                    dense.counts.resize(slot + 1, 0);
                }
                dense.used += usize::from(prior == 0);
                dense.counts[slot] = next;
            }
        }
    }
    fn remove(&mut self, slot: usize) -> bool {
        match self {
            Self::Single(id, _) => slot == *id,
            Self::Dense(dense) => {
                if let Some(count) = dense.counts.get_mut(slot) {
                    dense.used -= usize::from(std::mem::take(count) != 0);
                }
                if dense.used * 8 < dense.counts.len() {
                    *self = Self::Many(Box::new(dense.iter().collect()));
                }
                false
            }
            Self::Many(hits) => {
                hits.remove(&slot);
                if hits.len() == 1 {
                    let (&id, &n) = hits.iter().next().unwrap();
                    *self = Self::Single(id, n);
                }
                false
            }
        }
    }
    fn scores(&self, rows: usize) -> impl Iterator<Item = (usize, f64)> + '_ {
        let (count, single, many, dense) = match self {
            Self::Single(slot, n) => (1, Some((*slot, *n)), None, None),
            Self::Many(hits) => (hits.len(), None, Some(hits.iter()), None),
            Self::Dense(hits) => (hits.used, None, None, Some(hits.iter())),
        };
        let weight = ((rows as f64 + 1.) / (count as f64 + 0.5)).ln();
        single
            .into_iter()
            .chain(many.into_iter().flatten().map(|(&slot, &n)| (slot, n)))
            .chain(dense.into_iter().flatten())
            .map(move |(slot, n)| {
                let tf = n as f64;
                (slot, weight * tf / (tf + 1.2))
            })
    }
}

fn words(text: &str) -> impl Iterator<Item = String> + '_ {
    text.split(|c: char| !c.is_alphanumeric())
        .filter(|s| !s.is_empty())
        .map(str::to_lowercase)
}

pub(crate) fn nonempty<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v[k].as_str().map(str::trim).filter(|s| !s.is_empty())
}

// File identifiers often join words. Probe at most two additional keys
// after an empty scoped smart search, without growing the posting index.
fn compounds(query: &str) -> Option<String> {
    let mut parts = query.split_whitespace();
    let (left, right) = (parts.next()?, parts.next()?);
    if parts.next().is_some()
        || left.len() < 2
        || right.len() < 2
        || query.len() > 128
        || !left
            .bytes()
            .chain(right.bytes())
            .all(|b| b.is_ascii_alphanumeric())
    {
        return None;
    }
    let right = right.to_ascii_lowercase();
    let mut joined = format!("{left}{right}");
    for suffix in ["ing", "ed", "s"] {
        if let Some(base) = right.strip_suffix(suffix).filter(|v| v.len() >= 3) {
            joined.push(' ');
            joined.push_str(left);
            joined.push_str(base);
            break;
        }
    }
    Some(joined)
}

pub(crate) fn list_facets<'a>(
    rows: impl Iterator<Item = &'a Value>,
    dimension: &str,
    label: &str,
) -> Value {
    let mut counts = [HashMap::new(), HashMap::new(), HashMap::new()];
    for row in rows {
        for (group, key) in counts.iter_mut().zip(["project", "agentId", dimension]) {
            if let Some(value) = row[key].as_str().filter(|v| !v.is_empty()) {
                *group.entry(value).or_insert(0usize) += 1;
            }
        }
    }
    let mut result = json!({});
    for (group, name) in counts.into_iter().zip(["projects", "agents", label]) {
        let mut entries = group.into_iter().collect::<Vec<_>>();
        entries.sort_unstable_by_key(|&(value, count)| (std::cmp::Reverse(count), value));
        result[name] = Value::Array(
            entries
                .into_iter()
                .map(|(value, count)| json!({"value":value,"count":count}))
                .collect(),
        );
    }
    result
}

fn memory_key(row: &Value) -> (&str, &str) {
    (
        nonempty(row, "updatedAt")
            .or_else(|| nonempty(row, "createdAt"))
            .unwrap_or_default(),
        nonempty(row, "id").unwrap_or_default(),
    )
}

fn valid_scope(args: &Value) -> bool {
    ["project", "agentId"]
        .iter()
        .all(|k| args.get(k).is_none() || nonempty(args, k).is_some())
}

pub(crate) fn visible(row: &Value, args: &Value, now: i64) -> bool {
    row["isLatest"] != false && in_scope(row, args, now)
}

// History and exact ID operations include retired versions, but never expired or foreign rows.
pub(crate) fn in_scope(row: &Value, args: &Value, now: i64) -> bool {
    within(
        row,
        nonempty(args, "project"),
        nonempty(args, "agentId"),
        now,
    )
}

fn within(row: &Value, project: Option<&str>, agent: Option<&str>, now: i64) -> bool {
    project.is_none_or(|scope| {
        row.get("project")
            .or_else(|| row.get("captureProject"))
            .is_some_and(|v| v == scope)
    }) && agent.is_none_or(|scope| row["agentId"] == scope)
        && row.get("forgetAfter").is_none_or(|v| {
            v.as_str()
                .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                .is_some_and(|ts| ts.timestamp_millis() > now)
        })
}

pub(crate) fn string_list(v: Option<&Value>) -> Result<Vec<&str>, &'static str> {
    match v {
        None => Ok(Vec::new()),
        Some(Value::String(s)) => Ok(s
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect()),
        Some(Value::Array(a)) => a
            .iter()
            .map(|s| s.as_str().ok_or("expected a string list"))
            .collect(),
        _ => Err("expected a string list"),
    }
}

fn record(args: &Value) -> Reply {
    let content = args["content"]
        .as_str()
        .filter(|s| !s.trim().is_empty() && s.len() <= 65536)
        .ok_or("content is required (maximum 65536 bytes)")?;
    let kind = match args.get("type") {
        None => "fact",
        Some(value) => value.as_str().ok_or("invalid memory type")?,
    };
    if !matches!(
        kind,
        "fact" | "preference" | "architecture" | "workflow" | "bug" | "pattern"
    ) {
        return Err("invalid memory type");
    }
    let now = Utc::now();
    let timestamp = now.to_rfc3339_opts(SecondsFormat::Millis, true);
    let id = format!("mem_{}_{}", now.timestamp_millis(), Uuid::new_v4().simple());
    let title = if content.len() <= 80 {
        content
    } else {
        crate::recall::prefix(content, 80, false)
    };
    let mut row = json!({"id":id,"createdAt":timestamp,"updatedAt":timestamp,"type":kind,
        "title":title, "content":content,
        "concepts":string_list(args.get("concepts"))?, "files":string_list(args.get("files"))?,
        "sourceObservationIds":string_list(args.get("sourceObservationIds"))?,
        "sessionIds":[],"strength":7,"version":1,"supersedes":[],"isLatest":true,
        "origin":{"channel":"agent","capturedAt":timestamp}});
    for key in ["agentId", "project"] {
        if let Some(s) = nonempty(args, key) {
            row[key] = json!(s);
        }
    }
    if let Some(days) = args.get("ttlDays") {
        let days = days
            .as_f64()
            .filter(|v| *v > 0. && *v <= 36500.)
            .ok_or("invalid ttlDays")?;
        let expiry = DateTime::from_timestamp_millis(
            now.timestamp_millis()
                .checked_add((days * 86400000.) as i64)
                .ok_or("invalid ttlDays")?,
        )
        .ok_or("invalid ttlDays")?;
        row["forgetAfter"] = json!(expiry.to_rfc3339_opts(SecondsFormat::Millis, true));
    }
    Ok(row)
}

fn fields(row: &Value) -> impl Iterator<Item = &str> {
    ["title", "content", "narrative", "context"]
        .iter()
        .filter_map(|k| row[k].as_str())
        .chain(
            ["concepts", "files", "tags"]
                .iter()
                .filter_map(|k| row[k].as_array())
                .flatten()
                .filter_map(Value::as_str),
        )
}

// Short memories repeat the content as their title. Count both occurrences
// without tokenizing the same text twice.
fn terms(row: &Value) -> impl Iterator<Item = (String, usize)> + '_ {
    let mut parts = fields(row).peekable();
    let first = parts.next();
    let count = if first.is_some() && parts.peek() == first.as_ref() {
        parts.next();
        2
    } else {
        1
    };
    first
        .into_iter()
        .flat_map(words)
        .map(move |word| (word, count))
        .chain(parts.flat_map(words).map(|word| (word, 1)))
}

impl Index {
    pub async fn load(client: &IIIClient) -> Result<Self, Error> {
        let mut index = Self::default();
        for row in crate::stored_rows(client, SCOPE, "id").await? {
            if !row["content"].is_string()
                || !row["id"].as_str().is_some_and(|s| s.starts_with("mem_"))
            {
                return Err("invalid memory in storage".into());
            }
            index.insert(row);
        }
        versions::recover(client, &mut index).await?;
        Ok(index)
    }
    fn list(&self, args: &Value) -> Reply {
        let flag = |key: &str| match args.get(key) {
            None => Ok(false),
            Some(v) if v == true || v == "true" => Ok(true),
            Some(v) if v == false || v == "false" => Ok(false),
            _ => Err("expected a boolean flag"),
        };
        let count = flag("count")?;
        let latest_only = flag("latest")?;
        let facets = flag("facets")?;
        let session = nonempty(args, "sessionId");
        if args.get("sessionId").is_some() && session.is_none() {
            return Err("sessionId required");
        }
        let query = nonempty(args, "q").map(str::to_lowercase);
        let now = Utc::now().timestamp_millis();
        let filtered = self.rows.values().map(|r| r.as_ref()).filter(|row| {
            row.get("sessionId").is_none()
                && (!latest_only || row["isLatest"] != false)
                && session.is_none_or(|id| {
                    row["sessionIds"]
                        .as_array()
                        .is_some_and(|items| items.iter().any(|s| s == id))
                        || row["sourceObservationIds"].as_array().is_some_and(|items| {
                            items.iter().filter_map(Value::as_str).any(|key| {
                                self.rows.get(key).is_some_and(|obs| {
                                    obs["sessionId"] == id && obs["agentId"] == row["agentId"]
                                })
                            })
                        })
                })
                && in_scope(row, args, now)
                && args.get("type").is_none_or(|kind| row["type"] == *kind)
                && query
                    .as_ref()
                    .is_none_or(|q| fields(row).any(|s| s.to_lowercase().contains(q)))
        });
        if count {
            let mut latest = 0;
            let mut total = 0;
            for row in filtered {
                total += 1usize;
                latest += usize::from(row["isLatest"] != false);
            }
            return Ok(json!({"total":total, "latestCount":latest}));
        }
        let limit = page_number(args, "limit", 50)?.clamp(1, 100);
        let mut offset = page_number(args, "offset", 0)?;
        let mut rows = filtered.collect::<Vec<_>>();
        let total = rows.len();
        if let Some(cursor) = args.get("cursor") {
            let pos: Value = cursor
                .as_str()
                .filter(|s| s.len() <= 40000)
                .and_then(|s| BASE64.decode(s).ok())
                .and_then(|s| serde_json::from_slice(&s).ok())
                .ok_or("invalid cursor")?;
            let key = (
                nonempty(&pos, "key").ok_or("invalid cursor")?,
                nonempty(&pos, "id").ok_or("invalid cursor")?,
            );
            rows.retain(|r| memory_key(r) < key);
            offset = 0;
        }
        rows.sort_unstable_by_key(|r| std::cmp::Reverse(memory_key(r)));
        let mut result = json!({"total":total,"offset":offset,"limit":limit,"nextCursor":null});
        if rows.len().saturating_sub(offset) > limit {
            let (key, id) = memory_key(rows[offset + limit - 1]);
            result["nextCursor"] = json!(BASE64.encode(json!({"key":key,"id":id}).to_string()));
        }
        if facets {
            let scope = json!({"agentId":args["agentId"]});
            result["facets"] = list_facets(
                self.rows
                    .values()
                    .map(|r| r.as_ref())
                    .filter(|row| row.get("sessionId").is_none() && visible(row, &scope, now)),
                "type",
                "types",
            );
        }
        let page = rows
            .into_iter()
            .skip(offset)
            .take(limit)
            .map(|row| self.full(row))
            .collect::<Vec<_>>();
        result["memories"] = json!(page);
        Ok(result)
    }
    // Keep the searchable fields and omit only defaults we can reconstruct
    // losslessly. Rebuild the map so its former B-tree nodes are released.
    const LISTS: [&'static str; 5] = [
        "files",
        "concepts",
        "sessionIds",
        "sourceObservationIds",
        "supersedes",
    ];
    fn retain_field(key: &str, value: &Value) -> bool {
        !(matches!(key, "origin" | "version")
            || Self::LISTS.contains(&key) && value.as_array().is_some_and(Vec::is_empty))
    }
    // Locally constructed records always carry the standard origin and version.
    // Copy only the retained fields and leave the full row for the HTTP reply.
    fn insert_new(&mut self, row: &Value) {
        let fields = row
            .as_object()
            .unwrap()
            .iter()
            .filter(|(k, v)| Self::retain_field(k, v))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        self.insert_indexed(Arc::new(Value::Object(fields)), true);
    }
    pub(crate) fn insert(&mut self, mut row: Value) {
        let compact = row.get("sessionId").is_none()
            && row["id"].as_str().is_some_and(|id| id.starts_with("mem_"))
            && row["version"] == 1
            && row["createdAt"].is_string()
            && row["origin"]["channel"] == "agent"
            && row["origin"]["capturedAt"] == row["createdAt"]
            && row["origin"].as_object().is_some_and(|o| o.len() == 2)
            && Self::LISTS.iter().all(|k| row[k].is_array());
        if compact {
            let fields = std::mem::take(row.as_object_mut().unwrap());
            row = Value::Object(
                fields
                    .into_iter()
                    .filter(|(k, v)| Self::retain_field(k, v))
                    .collect(),
            );
        }
        self.insert_indexed(Arc::new(row), compact);
    }

    pub(crate) fn full<'a>(&self, row: &'a Value) -> std::borrow::Cow<'a, Value> {
        if !row["id"]
            .as_str()
            .and_then(|id| self.rows.get(id))
            .is_some_and(|r| r.compact)
        {
            return std::borrow::Cow::Borrowed(row);
        }
        let mut record = row.clone();
        record["version"] = json!(1);
        record["origin"] = json!({"channel":"agent","capturedAt":row["createdAt"]});
        for key in Self::LISTS {
            if row.get(key).is_none() {
                record[key] = json!([]);
            }
        }
        std::borrow::Cow::Owned(record)
    }
    pub(crate) fn insert_shared(&mut self, row: Arc<Value>) {
        self.insert_indexed(row, false);
    }
    pub(crate) fn update_lesson(&mut self, id: &str, row: &Value) {
        if row["deleted"] == true {
            self.remove(id);
        } else if let Some(current) = self.rows.get_mut(id).filter(|r| fields(r).eq(fields(row))) {
            current.row = Arc::new(row.clone());
        } else {
            self.insert(row.clone());
        }
    }
    fn insert_indexed(&mut self, row: Arc<Value>, compact: bool) {
        let id = row["id"].as_str().expect("validated id");
        if self.rows.contains_key(id) {
            self.remove(id);
        }
        if row.get("sessionId").is_some() {
            self.observation_count += 1;
        }
        let slot = self.free.pop().unwrap_or(self.ids.len());
        if slot == self.ids.len() {
            self.ids.push(id.into());
        } else {
            self.ids[slot] = id.into();
        }
        for (token, count) in terms(&row) {
            use std::collections::hash_map::Entry;
            match self.postings.entry(token.into_boxed_str()) {
                Entry::Vacant(entry) => {
                    entry.insert(Posting::Single(slot, count));
                }
                Entry::Occupied(mut entry) => entry.get_mut().add(slot, count),
            }
        }
        self.rows
            .insert(self.ids[slot].clone(), Indexed { row, slot, compact });
    }
    pub(crate) fn remove(&mut self, id: &str) {
        if let Some(row) = self.rows.remove(id) {
            if row.get("sessionId").is_some() {
                self.observation_count -= 1;
            }
            if let Some(cache) = self.cuda.as_mut() {
                cache.vectors.remove(id);
            }
            let slot = row.slot;
            for (token, _) in terms(&row) {
                if self
                    .postings
                    .get_mut(token.as_str())
                    .is_some_and(|hits| hits.remove(slot))
                {
                    self.postings.remove(token.as_str());
                }
            }
            self.ids[slot] = Arc::default();
            self.free.push(slot);
        }
    }
    pub(crate) fn relevance(
        &self,
        query: &str,
    ) -> Result<impl Iterator<Item = (&str, f64)>, &'static str> {
        if query.is_empty() || query.len() > 8192 {
            return Err("query is required (maximum 8192 bytes)");
        }
        // Stream one posting list. A unique term paired with a common term
        // only needs one extra score, even when thousands of rows match.
        let mut matches =
            words(query).filter_map(|token| self.postings.get_key_value(token.as_str()));
        let first = matches.next();
        let mut rest = matches
            .filter(|(key, _)| first.is_none_or(|(k, _)| k != *key))
            .peekable();
        let second = rest.next();
        let mut scores = HashMap::<usize, f64>::new();
        let mut extra = None;
        let direct = match (first, second) {
            (one, None) => one,
            (Some((_, single @ Posting::Single(..))), Some(other))
            | (Some(other), Some((_, single @ Posting::Single(..))))
                if rest.peek().is_none() =>
            {
                extra = single.scores(self.rows.len()).next();
                Some(other)
            }
            _ => {
                let mut seen = HashSet::new();
                for (key, hits) in first.into_iter().chain(second).chain(rest) {
                    if seen.insert(key) {
                        for (slot, score) in hits.scores(self.rows.len()) {
                            *scores.entry(slot).or_default() += score;
                        }
                    }
                }
                None
            }
        };
        let mut stream = direct
            .into_iter()
            .flat_map(|(_, hits)| hits.scores(self.rows.len()));
        Ok(std::iter::from_fn(move || {
            let Some((slot, mut score)) = stream.next() else {
                return extra.take();
            };
            if let Some((_, bonus)) = extra.take_if(|(id, _)| *id == slot) {
                score += bonus;
            }
            Some((slot, score))
        })
        .chain(scores)
        .map(|(slot, score)| (self.ids[slot].as_ref(), score)))
    }

    fn lexical_hits(
        &self,
        query: &str,
        depth: usize,
        eligible: impl Fn(&str, &Value) -> bool,
    ) -> Result<Vec<(&str, f64)>, &'static str> {
        let mut hits = Vec::new();
        let mut cutoff = None;
        for (id, score) in self.relevance(query)? {
            // Only eligible documents set the cutoff. Match rank's ID tie-break.
            if cutoff.is_some_and(|(last, min)| score < min || (score == min && id >= last)) {
                continue;
            }
            if eligible(id, &self.rows[id]) {
                hits.push((id, score));
                if hits.len() == 2 * depth {
                    crate::cuda::rank(&mut hits, depth);
                    cutoff = hits.last().copied();
                }
            }
        }
        Ok(hits)
    }

    #[cfg(test)]
    fn search(&self, args: &Value, smart: bool) -> Reply {
        self.results(Search::parse(args, smart)?, None, None)
    }
}

pub(crate) struct Search<'a> {
    project: Option<&'a str>,
    agent: Option<&'a str>,
    session: Option<&'a str>,
    capped: bool,
    smart: bool,
    pub query: &'a str,
    ids: &'a [Value],
    format: &'a str,
    budget: Option<usize>,
    limit: usize,
    layer: &'a str,
    cwd: Option<&'a str>,
    excludes: HashSet<&'a str>,
}

impl<'a> Search<'a> {
    fn parse(args: &'a Value, smart: bool) -> Result<Self, &'static str> {
        let query = nonempty(args, "query").unwrap_or_default();
        let cwd = match args.get("cwd") {
            None => None,
            Some(_) if smart => return Err("cwd is only available for recall"),
            Some(value) => Some(
                value
                    .as_str()
                    .filter(|s| s.len() <= 4096 && !s.chars().any(|c| c.is_ascii_control()))
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or("invalid cwd")?,
            ),
        };
        let ids = match args.get("expandIds") {
            None => &[][..],
            Some(Value::Array(rows)) if smart => rows.as_slice(),
            _ => return Err("expandIds must be an array"),
        };
        let expand = !ids.is_empty();
        let default_format = if smart && !expand { "compact" } else { "full" };
        let format = match args.get("format") {
            None => default_format,
            Some(value) => ["full", "compact", "narrative", "evidence"]
                .into_iter()
                .find(|kind| {
                    value
                        .as_str()
                        .is_some_and(|s| s.trim().eq_ignore_ascii_case(kind))
                })
                .ok_or("invalid format")?,
        };
        if smart && format != default_format {
            return Err("invalid format");
        }
        let budget = match args.get("token_budget") {
            None => None,
            Some(_) if smart => return Err("token_budget is not supported for smart search"),
            Some(v)
                if format == "evidence"
                    && !v
                        .as_u64()
                        .is_some_and(|n| (48..=9_007_199_254_740_991).contains(&n)) =>
            {
                return Err("token_budget must be a safe integer of at least 48 for evidence")
            }
            Some(v) => Some(
                v.as_u64()
                    .and_then(|n| usize::try_from(n).ok())
                    .filter(|n| *n > 0)
                    .ok_or("token_budget must be a positive integer")?,
            ),
        };
        let limit = match args.get("limit") {
            None => 20,
            Some(n) => n
                .as_u64()
                .filter(|n| *n > 0)
                .ok_or("positive integer limit required")?
                .min(100) as usize,
        };
        let layer = args
            .get("targetLayer")
            .map_or(Some("all"), Value::as_str)
            .ok_or("invalid layer")?;
        if !matches!(layer, "memory" | "observation" | "all") {
            return Err("invalid layer");
        }
        let excludes = string_list(args.get("excludeObservationIds"))?
            .into_iter()
            .collect::<HashSet<_>>();
        if !expand && (query.is_empty() || query.len() > 8192) {
            return Err("query is required (maximum 8192 bytes)");
        }
        Ok(Self {
            project: nonempty(args, "project"),
            agent: nonempty(args, "agentId"),
            session: nonempty(args, "sessionId"),
            capped: args["limit"].as_u64().is_some_and(|v| v > 100),
            smart,
            query,
            ids,
            format,
            budget,
            limit,
            layer,
            cwd,
            excludes,
        })
    }

    pub async fn history<'s>(
        &self,
        store: &'s crate::Store,
    ) -> Option<tokio::sync::RwLockReadGuard<'s, History>> {
        self.cwd?;
        Some(store.sessions.read().await)
    }

    pub fn eligible(&self, id: &str, doc: &Value, now: i64, history: Option<&History>) -> bool {
        let is_obs = doc.get("sessionId").is_some();
        (self.layer == "all" || (self.layer == "observation") == is_obs)
            && self.session.is_none_or(|s| doc["sessionId"] == s)
            && !self.excludes.contains(id)
            && doc["isLatest"] != false
            && within(doc, self.project, self.agent, now)
            && self.cwd.is_none_or(|cwd| {
                // Recall uses the first linked session and retains standalone memories.
                doc.get("sessionId")
                    .or_else(|| doc["sessionIds"].get(0))
                    .is_none_or(|id| {
                        id.as_str()
                            .and_then(|sid| history?.get(sid))
                            .is_some_and(|s| s["cwd"] == cwd)
                    })
            })
    }
}

impl Index {
    fn results(
        &self,
        request: Search<'_>,
        vector: Option<crate::cuda::Vector>,
        history: Option<&History>,
    ) -> Reply {
        let Search {
            capped,
            smart,
            query,
            ids,
            format,
            budget,
            limit,
            ..
        } = request;
        let expand = !ids.is_empty();
        let now = Utc::now().timestamp_millis();
        let eligible = |id: &str, doc: &Value| request.eligible(id, doc, now, history);
        let mut truncated = false;
        let mut hits = Vec::new();
        if expand {
            let cap = limit.min(20);
            truncated = ids.len() > 100;
            for item in ids.iter().take(100) {
                let (id, session) = if let Some(id) = item.as_str() {
                    let id = id.trim();
                    if id.is_empty() {
                        return Err("empty observation ID");
                    }
                    (id, None)
                } else {
                    if item.as_object().is_none_or(|obj| {
                        obj.keys()
                            .any(|k| !matches!(k.as_str(), "obsId" | "sessionId"))
                    }) {
                        return Err("invalid expandIds item");
                    }
                    let session = match item.get("sessionId") {
                        Some(_) => Some(nonempty(item, "sessionId").ok_or("invalid session ID")?),
                        None => None,
                    };
                    (
                        nonempty(item, "obsId").ok_or("invalid observation ID")?,
                        session,
                    )
                };
                if let Some((key, row)) = self.rows.get_key_value(id) {
                    let owner = row["sessionId"].as_str().unwrap_or("memory");
                    if eligible(id, row) && session.is_none_or(|v| v == owner) {
                        if hits.len() == cap {
                            truncated = true;
                            continue;
                        }
                        hits.push((key.as_ref(), 0.));
                    }
                }
            }
        } else {
            // Fusion needs the top 100 lexical hits even for a smaller page.
            let depth = if vector.is_some() { 100 } else { limit };
            hits = self.lexical_hits(query, depth, eligible)?;
            if smart && hits.is_empty() {
                if let Some(alternate) = compounds(query) {
                    hits = self.lexical_hits(&alternate, depth, eligible)?;
                }
            }
            if let (Some(cache), Some(vector)) = (&self.cuda, vector) {
                hits = cache.fuse(hits, &vector, |id| eligible(id, &self.rows[id]));
            }
            crate::cuda::rank(&mut hits, limit);
        }
        if format == "evidence" {
            let rows = hits.iter().take(10).map(|(id, _)| self.rows[*id].as_ref());
            return Ok(crate::recall::evidence(
                rows,
                query,
                budget.unwrap_or(200),
                capped,
            ));
        }
        let mut results = Vec::with_capacity(hits.len());
        for (id, score) in hits {
            let row = &self.rows[id];
            if row.get("sessionId").is_some() {
                let mut note = json!({"obsId":id,"sessionId":row["sessionId"],"score":score,"layer":"observation"});
                if format == "full" {
                    note["observation"] = row.as_ref().clone()
                } else {
                    for k in ["type", "title", "agentId", "timestamp"] {
                        if let Some(v) = row.get(k) {
                            note[k] = v.clone()
                        }
                    }
                    if format == "narrative" {
                        note["narrative"] = row["narrative"].clone()
                    }
                }
                results.push(note);
                continue;
            }
            let mut note = json!({"obsId":id,"sessionId":"memory","type":"decision","memoryType":row["type"],"title":row["title"],"score":score,"layer":"memory","timestamp":row["createdAt"]});
            if let Some(a) = row.get("agentId") {
                note["agentId"] = a.clone();
            }
            if format != "compact" {
                note["narrative"] = row["content"].clone();
            }
            if format == "full" {
                note.as_object_mut()
                    .unwrap()
                    .retain(|k, _| !matches!(k.as_str(), "obsId" | "score" | "layer"));
                note["id"] = json!(id);
                note["facts"] = json!([row["content"]]);
                let row = self.full(row);
                note["files"] = row["files"].clone();
                note["concepts"] = row["concepts"].clone();
                note["importance"] = row["strength"].clone();
                note = json!({"obsId":id,"sessionId":"memory","layer":"memory","score":score,"observation":note});
            }
            results.push(note);
        }
        if smart {
            let mut reply = if expand {
                for row in &mut results {
                    row.as_object_mut().unwrap().remove("score");
                }
                json!({"mode":"expanded","truncated":truncated})
            } else {
                json!({"mode":format})
            };
            reply["results"] = Value::Array(results);
            return Ok(reply);
        }
        if format == "narrative" {
            for row in &mut results {
                row.as_object_mut().unwrap().remove("type");
            }
        }
        Ok(crate::recall::format(
            results, format, budget, capped, query,
        ))
    }
}

pub(crate) fn page_number(args: &Value, key: &str, default: usize) -> Result<usize, &'static str> {
    match args.get(key) {
        None => Ok(default),
        Some(value) if value.is_u64() => value
            .as_u64()
            .and_then(|v| usize::try_from(v).ok())
            .ok_or("invalid pagination"),
        Some(value) => value
            .as_str()
            .and_then(|s| s.parse::<usize>().ok())
            .ok_or("invalid pagination"),
    }
}

async fn audit(client: &IIIClient, args: &Value) -> Reply {
    let limit = page_number(args, "limit", 50)?.clamp(1, 1000);
    let scope = "mem:native:audit";
    let listing = client
        .trigger(TriggerRequest::new(
            "state::list_keys",
            json!({"scope":scope}),
        ))
        .await
        .map_err(|_| "storage unavailable")?;
    let mut keys = listing
        .as_array()
        .or_else(|| listing["keys"].as_array())
        .ok_or("storage unavailable")?
        .iter()
        .filter_map(Value::as_str)
        .collect::<Vec<_>>();
    keys.sort_unstable_by(|x, y| y.cmp(x));
    let mut entries = Vec::new();
    for key in keys {
        let entry = client
            .trigger(TriggerRequest::new(
                "state::get",
                json!({"scope":scope,"key":key}),
            ))
            .await
            .map_err(|_| "storage unavailable")?;
        if entry.is_object()
            && args
                .get("operation")
                .is_none_or(|op| entry["operation"] == *op)
        {
            entries.push(entry);
            if entries.len() == limit {
                break;
            }
        }
    }
    Ok(json!({"success":true,"entries":entries,"legacyFrozen":false}))
}

pub async fn execute(client: &IIIClient, store: &crate::Store, op: &str, args: Value) -> Reply {
    if !args.is_object() || !valid_scope(&args) {
        return Err("object required with valid project and agentId");
    }
    // Box the largest optional futures so search and writes need less task storage.
    match op {
        "export"
        | "claude-bridge-mcp"
        | "graph/import-graphify"
        | "snapshots"
        | "replay/load"
        | "replay/sessions"
        | "replay/import-source"
        | "replay/import-jsonl"
        | "import"
        | "snapshot/create"
        | "snapshot/restore"
        | "governance/bulk-delete"
        | "governance/memories"
        | "governance-mcp"
        | "claude-bridge/read"
        | "compress-file"
        | "claude-bridge/sync"
        | "obsidian/export" => {
            return Box::pin(crate::archive::execute(client, store, op, &args)).await
        }
        "graph/index"
        | "graph/index/incomplete"
        | "graph/node"
        | "relations-list"
        | "insights"
        | "graph/build"
        | "graph/compact"
        | "graph/extract"
        | "graph/index/migrate"
        | "graph/index/resume"
        | "graph/reset"
        | "graph/snapshot-rebuild"
        | "relations-add"
        | "insights/search"
        | "reflect"
        | "relations-traverse"
        | "branch/detect"
        | "branch/worktrees"
        | "branch/sessions"
        | "viewer"
        | "viewer/snapshot"
        | "viewer/events"
        | "diagnostics/followup"
        | "diagnostics/heal"
        | "metrics/reset"
        | "consolidation/status"
        | "consolidate"
        | "consolidate-pipeline"
        | "slot/reflect"
        | "auto-forget"
        | "evict"
        | "vision-search"
        | "vision-embed" => {
            return Box::pin(crate::graph::extended(client, store, op, &args)).await
        }
        "routines-list" | "routines/status" | "semantic" | "procedural" | "crystals"
        | "routines-create" | "routines/run" | "generate-rules" | "crystals/create"
        | "crystals/auto" => {
            return Box::pin(crate::routines::execute(client, store, op, &args)).await
        }
        "context" | "summarize" | "enrich" => {
            return crate::context::execute(store, op, &args).await
        }
        "mesh-list" | "mesh/export" | "mesh-register" | "mesh/sync" | "mesh/receive" => {
            return Box::pin(crate::mesh::execute(client, store, op, &args)).await
        }
        "migrate" | "cascade-update" | "evolve" => {
            return Box::pin(versions::execute(client, store, op, &args)).await
        }
        "capture" | "compression" | "capture/retry" | "capture/drain" | "compression/retry" => {
            return Box::pin(crate::capture::execute(client, store, op, &args)).await
        }
        "flow/compress" => return Box::pin(crate::flow::execute(client, store, &args)).await,
        _ => {}
    }
    if matches!(
        op,
        "diagnose"
            | "verify"
            | "counts"
            | "config-flags"
            | "maintenance-status"
            | "maintenance-control"
    ) {
        return Box::pin(crate::diagnostics::execute(client, store, op, &args)).await;
    }
    if op.starts_with("action-")
        || op.starts_with("lease-")
        || op.starts_with("sentinel-")
        || op.starts_with("checkpoint-")
        || matches!(op, "frontier" | "next")
    {
        return Box::pin(crate::actions::execute(client, store, op, &args)).await;
    }
    if op.starts_with("sketch-") {
        return Box::pin(crate::sketches::execute(client, store, op, &args)).await;
    }
    if op.starts_with("signal-") {
        return crate::signals::execute(client, store, op, &args).await;
    }
    if op.starts_with("facet-") {
        return Box::pin(crate::facets::execute(client, store, op, &args)).await;
    }
    if op.starts_with("team-") {
        return crate::team::execute(client, store, op, &args).await;
    }
    if matches!(op, "graph-stats" | "graph-query") {
        return crate::graph::execute(&*store.memories.read().await, op, &args);
    }
    if op.starts_with("slot-") {
        return crate::slots::execute(client, store, op, &args)
            .await
            .or_else(|error| Ok(json!({"success":false,"error":error})));
    }
    if op.starts_with("lesson-") {
        return crate::lessons::execute(client, store, op, &args).await;
    }
    let index = &store.memories;
    if matches!(
        op,
        "session/start"
            | "session/end"
            | "session/commit"
            | "session/by-commit"
            | "sessions"
            | "observe"
            | "observations"
            | "observations/locate"
            | "timeline"
            | "commits"
    ) {
        return Box::pin(crate::sessions::execute(client, store, op, &args)).await;
    }
    if args.get("sessionId").is_some() && nonempty(&args, "sessionId").is_none() {
        return Err("invalid sessionId");
    }
    if op == "search" && args.get("source").is_some() {
        return Err("unsupported argument");
    }
    if op == "search" && args.get("expandIds").is_some() {
        return Err("use smart-search to expand IDs");
    }
    let allowed: &[&str] = match op {
        "remember" => &[
            "content",
            "type",
            "ttlDays",
            "concepts",
            "files",
            "sourceObservationIds",
        ],
        "forget" => &["memoryId"],
        "search" | "smart-search" => &[
            "query",
            "cwd",
            "sessionId",
            "limit",
            "format",
            "targetLayer",
            "excludeObservationIds",
            "expandIds",
            "includeLessons",
            "token_budget",
            "source",
        ],
        "memory-by-id" => &["id"],
        "profile" => &["refresh"],
        "file-context" => &["files", "sessionId"],
        "memories" => &[
            "limit",
            "offset",
            "type",
            "q",
            "count",
            "latest",
            "facets",
            "cursor",
            "sessionId",
        ],
        "audit" => &["operation", "limit"],
        "patterns" => &["limit"],
        _ => &[],
    };
    if args.as_object().unwrap().keys().any(|k| {
        !(allowed.contains(&k.as_str())
            || (matches!(k.as_str(), "project" | "agentId") && !matches!(op, "audit" | "status")))
    }) {
        return Err("unsupported argument");
    }
    match op {
        "profile" | "file-context" if args.get("agentId").is_some() => {
            Err("agentId is unsupported")
        }
        "profile" => {
            if args
                .get("refresh")
                .is_some_and(|v| !v.is_boolean() && v != "true" && v != "false")
            {
                return Err("invalid refresh");
            }
            crate::profile::profile(
                store,
                nonempty(&args, "project").ok_or("project query param is required")?,
            )
            .await
        }
        "file-context" => crate::profile::file_context(store, &args).await,
        "patterns" if args.get("agentId").is_some() => {
            Err("agentId requires review mode, which is unavailable")
        }
        "patterns" => {
            crate::prompts::patterns(
                store,
                nonempty(&args, "project").unwrap_or_default(),
                page_number(&args, "limit", 50)?,
            )
            .await
        }
        "audit" => audit(client, &args).await,
        "memory-by-id" => {
            let index = index.read().await;
            let row = index
                .rows
                .get(nonempty(&args, "id").ok_or("memoryId required")?)
                .filter(|r| {
                    r.get("sessionId").is_none()
                        && in_scope(r, &args, Utc::now().timestamp_millis())
                })
                .ok_or("memory not found")?;
            Ok(json!({"memory":index.full(row)}))
        }
        "memories" => index.read().await.list(&args),
        "search" | "smart-search" => {
            let lessons = match args.get("includeLessons") {
                None => op == "smart-search",
                Some(value) if op == "smart-search" => {
                    value.as_bool().ok_or("includeLessons must be a boolean")?
                }
                _ => return Err("unsupported argument"),
            };
            let search = Search::parse(&args, op == "smart-search")?;
            let vector = match &store.cuda {
                Some(loader) if search.ids.is_empty() => {
                    Box::pin(crate::cuda::prepare(client, store, loader, &search)).await
                }
                _ => None,
            };
            let history = search.history(store).await;
            let mut reply = index
                .read()
                .await
                .results(search, vector, history.as_deref())?;
            drop(history);
            if lessons
                && reply["mode"] == "compact"
                && args.get("agentId").is_none()
                && args.get("sessionId").is_none()
                && args.get("targetLayer").is_none_or(|v| v == "all")
            {
                reply["lessons"] =
                    Box::pin(crate::mcp::compact_lessons(client, store, &args)).await;
            }
            if op == "smart-search" && args.get("sessionId").is_some() {
                crate::graph::followup(&args, &reply);
            }
            Ok(reply)
        }
        "status" => {
            let (count, observations, vector_count, embedded) = {
                let idx = index.read().await;
                (
                    idx.rows.len() - idx.observation_count,
                    idx.observation_count,
                    idx.cuda.as_ref().map_or(0, |cache| cache.vectors.len()),
                    idx.cuda.as_ref().map_or(0, |cache| cache.embedded),
                )
            };
            let sessions = store.sessions.read().await.len();
            Ok(
                json!({"status":"ok","sessions":sessions,"memories":count,"observations":observations,"index":{"documents":count+observations,"vectorDocuments":vector_count,"cudaEmbeddedRows":embedded}}),
            )
        }
        "remember" | "forget" => {
            let mut index = store.edit_memories(client).await?;
            let (mut reply, id) = if op == "remember" {
                let row = record(&args)?;
                let id = row["id"].as_str().unwrap().to_owned();
                let mut payload = json!({"scope":SCOPE,"key":id});
                payload["value"] = row.clone();
                client
                    .trigger(TriggerRequest::new("state::set", payload))
                    .await
                    .map_err(|_| "storage unavailable")?;
                index.insert_new(&row);
                let mut reply = json!({"success":true});
                reply["memory"] = row;
                (reply, id)
            } else {
                let id = nonempty(&args, "memoryId").ok_or("memoryId required")?;
                if !index.rows.get(id).is_some_and(|row| {
                    row.get("sessionId").is_none()
                        && in_scope(row, &args, Utc::now().timestamp_millis())
                }) {
                    return Ok(
                        json!({"success":true,"deleted":0,"notFound":[id],"failed":0,"cleanupFailed":0}),
                    );
                }
                crate::mesh::suppress(client, &index.rows[id]).await?;
                client
                    .trigger(TriggerRequest::new(
                        "state::delete",
                        json!({"scope":SCOPE,"key":id}),
                    ))
                    .await
                    .map_err(|_| "storage unavailable")?;
                index.remove(id);
                (
                    json!({"success":true,"deleted":1,"notFound":[],"failed":0,"cleanupFailed":0}),
                    id.to_owned(),
                )
            };
            drop(index);
            if op == "forget" && crate::facets::cleanup(client, store, &id).await.is_err() {
                reply["cleanupFailed"] = json!(1);
            }
            log_audit(client, op, &id).await;
            Ok(reply)
        }
        _ => Err("unsupported operation"),
    }
}

pub(crate) async fn log_audit(client: &IIIClient, op: &str, id: &str) {
    let now = Utc::now();
    let key = format!("{}_{}", now.timestamp_millis(), Uuid::new_v4().simple());
    let payload = json!({
        "scope":"mem:native:audit","key":key,
        "value":{"id":key,"operation":op,"target":id,"timestamp":now.to_rfc3339()}
    });
    if client
        .trigger(TriggerRequest::new("state::set", payload))
        .await
        .is_err()
    {
        eprintln!("Failed to record audit event for {op}");
    }
}
#[cfg(test)]
mod tests {
    use super::*;

    fn row(id: &str, project: &str, agent: &str) -> Value {
        let mut note =
            record(&json!({"content":"reliable network","agentId":agent,"project":project}))
                .unwrap();
        note["id"] = json!(id);
        note
    }

    #[test]
    fn dense_frequency_overflow_is_lossless() {
        let mut p = Posting::Single(0, 1);
        for id in 1..32 {
            p.add(id, 1);
        }
        p.add(0, 254);
        assert!(matches!(p, Posting::Dense(_)));
        p.add(0, 1);
        assert!(matches!(p, Posting::Many(hits) if hits[&0] == 256));
    }

    #[test]
    fn dense_terms_preserve_frequency_and_release_sparse_slots() {
        let mut p = Posting::Single(0, 1);
        for id in 1..64 {
            p.add(id, 1);
        }
        assert!(matches!(p, Posting::Dense(_)));
        p.add(8, 2);
        assert!(!p.remove(7));
        assert!(!p.remove(7));
        p.add(7, 1);
        let dense = p.scores(70).collect::<HashMap<_, _>>();
        assert_eq!(dense.len(), 64);
        assert!(dense[&8] > dense[&7]);
        p.add(100_000, 1);
        assert!(matches!(p, Posting::Many(_)));
        p.remove(100_000);
        assert_eq!(dense, p.scores(70).collect());
        for id in 64..128 {
            p.add(id, 1);
        }
        assert!(matches!(p, Posting::Dense(_)));
        for id in 1..128 {
            assert!(!p.remove(id));
        }
        assert!(matches!(p, Posting::Single(0, 1)));
        assert!(p.remove(0));
    }

    #[test]
    fn fresh_and_reloaded_records_match_with_weighted_duplicate_terms() {
        let mut fresh = Index::default();
        let mut loaded = Index::default();
        for text in ["Blue blue", "blue", &format!("{} blue", "字".repeat(80))] {
            let row = record(
                &json!({"content":text,"ttlDays":1,"project":"scope","agentId":"a",
                "files":["blue.rs"],"concepts":"disk,blue","sourceObservationIds":["obs_a"]}),
            )
            .unwrap();
            let id = row["id"].as_str().unwrap();
            assert_eq!(row["title"], text.chars().take(80).collect::<String>());
            fresh.insert_new(&row);
            loaded.insert(row.clone());
            assert_eq!(fresh.full(&fresh.rows[id]).as_ref(), &row);
            assert_eq!(fresh.rows[id], loaded.rows[id]);
            let expected = fields(&row)
                .flat_map(words)
                .filter(|token| token == "blue")
                .count() as f64;
            let expected_score =
                ((fresh.rows.len() as f64 + 1.) / (fresh.rows.len() as f64 + 0.5)).ln() * expected
                    / (expected + 1.2);
            assert_eq!(score_map(&fresh, "blue")[id], expected_score);
        }
        assert_eq!(
            score_map(&fresh, "blue disk"),
            score_map(&loaded, "blue disk")
        );
    }

    #[test]
    fn compact_defaults_round_trip_without_changing_custom_records() {
        let mut index = Index::default();
        let mut input = row("mem_a", "project", "ada");
        for (key, value) in [
            ("files", json!([])),
            ("files", json!(["file.ts"])),
            ("version", json!(3)),
            ("origin", json!({"channel":"custom"})),
        ] {
            input[key] = value;
            index.insert(input.clone());
            assert_eq!(index.full(&index.rows["mem_a"]).as_ref(), &input);
            assert_eq!(index.list(&json!({})).unwrap()["memories"][0], input);
        }
    }
    fn score_map<'a>(index: &'a Index, query: &str) -> HashMap<&'a str, f64> {
        index.relevance(query).unwrap().collect()
    }

    #[test]
    fn two_terms_count_overlapping_and_disjoint_rows_once() {
        let mut index = Index::default();
        for (id, content) in [
            ("mem_a", "cache amber"),
            ("mem_b", "cache"),
            ("mem_c", "indigo"),
        ] {
            index.insert(json!({"id":id,"content":content}));
        }
        for query in [
            "cache amber",
            "indigo cache",
            "amber indigo",
            "amber cache",
            "cache indigo",
        ] {
            let mut expected = HashMap::<&str, f64>::new();
            for word in query.split_whitespace() {
                for (id, score) in index.relevance(word).unwrap() {
                    *expected.entry(id).or_default() += score;
                }
            }
            assert_eq!(index.relevance(query).unwrap().count(), expected.len());
            assert_eq!(score_map(&index, query), expected);
        }
    }

    #[test]
    fn streaming_and_combined_scores_match_full_scoped_ranking() {
        let mut index = Index::default();
        for i in 0..250 {
            let content = format!("{} {}", "cache ".repeat(i % 4 + 1), "disk ".repeat(i % 3));
            index.insert(json!({"id":format!("mem_{i:03}"),"content":content,"project":i%2}));
        }
        let cache = score_map(&index, "cache");
        let disk = score_map(&index, "disk");
        let combined = score_map(&index, "CACHE disk cache DISK missing");
        for (id, score) in &cache {
            assert_eq!(
                combined[id],
                score + disk.get(id).copied().unwrap_or_default()
            );
        }
        for (query, scores) in [("missing cache CACHE", cache), ("cache disk", combined)] {
            for depth in [1, 7, 100] {
                let eligible = |_: &str, row: &Value| row["project"] == 1;
                let mut expected = scores
                    .iter()
                    .filter(|(id, _)| index.rows[**id]["project"] == 1)
                    .map(|(&id, &score)| (id, score))
                    .collect::<Vec<_>>();
                let mut hits = index.lexical_hits(query, depth, eligible).unwrap();
                assert!(hits.len() < 2 * depth);
                crate::cuda::rank(&mut expected, depth);
                crate::cuda::rank(&mut hits, depth);
                assert_eq!(hits, expected);
            }
        }
    }

    #[test]
    fn postings_reuse_slots_without_leaking_stale_terms() {
        let mut index = Index::default();
        index.insert(json!({"id":"mem_a","content":"cache Cache stale"}));
        index.insert(json!({"id":"mem_b","content":"cache"}));
        let scores = score_map(&index, "cache");
        assert!(scores["mem_a"] > scores["mem_b"]);
        assert_eq!(scores, score_map(&index, "cache cache"));
        assert!(matches!(index.postings["stale"], Posting::Single(_, 1)));
        let (id, entry) = index.rows.get_key_value("mem_a").unwrap();
        assert!(Arc::ptr_eq(id, &index.ids[entry.slot]));
        index.insert(json!({"id":"mem_a","content":"cache fresh"}));
        assert!(index.ids.len() == 2 && !index.postings.contains_key("stale"));
        let tied = score_map(&index, "cache");
        assert_eq!(tied["mem_a"], tied["mem_b"]);
        index.remove("mem_a");
        index.insert(json!({"id":"mem_c","content":"unrelated"}));
        assert_eq!(index.ids.len(), 2);
        assert!(score_map(&index, "fresh").is_empty());
        let hits = score_map(&index, "cache");
        assert_eq!(hits.len(), 1);
        assert!(hits.contains_key("mem_b"));
        index.remove("mem_b");
        assert!(!index.postings.contains_key("cache"));
    }

    #[test]
    fn tied_top_k_is_independent_of_replay_order() {
        let mut forward = Index::default();
        let mut reverse = Index::default();
        for i in 0..17 {
            forward.insert(row(&format!("mem_{i:02}"), "test", "a"));
            reverse.insert(row(&format!("mem_{:02}", 16 - i), "test", "a"));
        }
        let request = json!({"query":"NETWORK","limit":3});
        for index in [&forward, &reverse] {
            let hits = index.search(&request, false).unwrap();
            let ids = hits["results"]
                .as_array()
                .unwrap()
                .iter()
                .map(|hit| hit["obsId"].as_str().unwrap())
                .collect::<Vec<_>>();
            assert_eq!(ids, ["mem_00", "mem_01", "mem_02"]);
        }
    }

    #[test]
    fn expand_in_request_order_and_reject_invalid_item_scopes() {
        let mut index = Index::default();
        index.insert(row("mem_a", "test", "ada"));
        index.insert(row("mem_b", "test", "ada"));
        let args =
            json!({"expandIds":[{"obsId":"mem_a","sessionId":"other"},{"obsId":"mem_b"},"mem_a"]});
        let reply = index.search(&args, true).unwrap();
        assert_eq!(reply["mode"], "expanded");
        assert_eq!(reply["truncated"], false);
        assert_eq!(reply["results"][0]["observation"]["id"], "mem_b");
        assert_eq!(reply["results"][1]["obsId"], "mem_a");
        assert!(reply.get("format").is_none());
        assert!(index.search(&json!({"expandIds":"mem_a"}), true).is_err());
        assert!(index.search(&json!({"expandIds":[" "]}), true).is_err());
        assert!(index.search(&json!({"expandIds":[]}), true).is_err());
        let fallback = index
            .search(&json!({"query":"network","expandIds":[]}), true)
            .unwrap();
        assert_eq!(fallback["mode"], "compact");
        let capped = index
            .search(&json!({"expandIds":vec!["mem_a";21]}), true)
            .unwrap();
        assert_eq!(capped["truncated"], true);
        assert_eq!(capped["results"].as_array().unwrap().len(), 20);
        for bad in [
            json!({"obsId":"mem_a","sessionId":null}),
            json!({"obsId":"mem_a","project":"beta"}),
        ] {
            assert!(index.search(&json!({"expandIds":[bad]}), true).is_err());
        }
    }

    #[test]
    fn lookup_and_id_expansion_enforce_visibility_and_deletion() {
        let mut idx = Index::default();
        idx.insert(row("mem_keep", "alpha", "a"));
        idx.insert(row("mem_project", "beta", "a"));
        idx.insert(row("mem_agent", "alpha", "b"));
        let mut expired = row("mem_expired", "alpha", "a");
        expired["forgetAfter"] = json!("2000-01-01T00:00:00Z");
        idx.insert(expired);
        let mut list = json!({"project":"alpha","agentId":"a","q":"network","type":"fact","count":"true","offset":1});
        assert_eq!(idx.list(&list).unwrap(), json!({"total":1,"latestCount":1}));
        list["type"] = json!("bug");
        assert_eq!(idx.list(&list).unwrap(), json!({"total":0,"latestCount":0}));
        list["count"] = json!("no");
        assert!(idx.list(&list).is_err());
        let lookup = json!({"project":"alpha","agentId":"a","query":"network"});
        let expand = json!({"project":"alpha","agentId":"a","expandIds":["mem_agent","mem_project","mem_expired","mem_keep"]});
        for (args, smart) in [(&lookup, false), (&expand, true)] {
            let found = idx.search(args, smart).unwrap();
            assert_eq!(found["results"].as_array().unwrap().len(), 1);
            assert_eq!(found["results"][0]["obsId"], "mem_keep");
        }
        idx.remove("mem_keep");
        assert_eq!(idx.search(&lookup, false).unwrap()["results"], json!([]));
        assert_eq!(idx.search(&expand, true).unwrap()["results"], json!([]));
    }

    #[test]
    fn reject_invalid_filters_and_payloads() {
        assert!(!valid_scope(&json!({"project":null})));
        assert!(!valid_scope(&json!({"agentId":" "})));
        assert!(record(&json!({"content":" ","ttlDays":1})).is_err());
        assert!(record(&json!({"content":"memory","ttlDays":-1})).is_err());
        assert!(Index::default()
            .search(&json!({"query":"x","limit":0}), false)
            .is_err());
    }
}
