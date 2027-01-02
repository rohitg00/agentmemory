#[path = "observations.rs"]
mod observations;
use crate::{
    memory::{log_audit, nonempty, page_number, Reply},
    stored_rows,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as BASE64, Engine};
use chrono::{DateTime, FixedOffset, SecondsFormat, Utc};
use iii_sdk::{protocol::TriggerRequest, Error, IIIClient};
pub(crate) use observations::retry;
use serde_json::{json, Value};
use std::sync::Arc;
use std::{cmp::Reverse, collections::HashMap};

const SESSIONS: &str = "mem:native:sessions";
const COMMITS: &str = "mem:native:commits";
pub const CONFLICT: &str = "Session ID belongs to another project or agent. Use a new session ID.";
pub const MISSING: &str = "no sessions linked to this commit";

#[derive(Default)]
pub struct History {
    pub accepted: u64,
    pub duplicates: u64,
    pub recovered: u64,
    pub(crate) sessions: HashMap<String, Value>,
    pub(crate) commits: HashMap<String, Value>,
    pub(crate) observations: HashMap<String, Arc<Value>>,
    pub(crate) file_cwds: HashMap<String, String>,
}

fn now() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}
fn matches(row: &Value, args: &Value) -> bool {
    ["project", "agentId"]
        .iter()
        .all(|k| nonempty(args, k).is_none_or(|v| row[k] == v))
}
fn same_owner(a: &Value, b: &Value) -> bool {
    a["project"] == b["project"] && a["agentId"] == b["agentId"]
}
fn field<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or_default()
}
// Imported timestamps can use different UTC offsets and fractional precision.
pub(crate) fn time_key<'a>(row: &'a Value, key: &str) -> (Option<DateTime<FixedOffset>>, &'a str) {
    (
        DateTime::parse_from_rfc3339(field(row, key)).ok(),
        field(row, "id"),
    )
}
pub(crate) fn paginate(
    rows: &mut Vec<&Value>,
    args: &Value,
    time: &'static str,
    cap: usize,
) -> Reply {
    let max = if args.get("limit").is_none() && args.get("cursor").is_none() {
        usize::MAX
    } else {
        page_number(args, "limit", 100)?.min(cap)
    };
    if let Some(cursor) = nonempty(args, "cursor") {
        let pos: Value = BASE64
            .decode(cursor)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .ok_or("invalid cursor")?;
        let key = DateTime::parse_from_rfc3339(field(&pos, "key")).map_err(|_| "invalid cursor")?;
        let id = pos["id"].as_str().ok_or("invalid cursor")?;
        rows.retain(|s| time_key(s, time) < (Some(key), id));
    }
    rows.sort_by_cached_key(|s| Reverse(time_key(s, time)));
    if max >= rows.len() {
        return Ok(Value::Null);
    }
    rows.truncate(max);
    let s = rows.last().ok_or("limit must be positive")?;
    Ok(json!(
        BASE64.encode(json!({"key":s[time],"id":s["id"]}).to_string())
    ))
}
fn validate(args: &Value, op: &str) -> Result<(), &'static str> {
    let fields: &[&str] = match op {
        "observe" => &[
            "sessionId",
            "repositoryId",
            "hookType",
            "timestamp",
            "cwd",
            "eventId",
            "data",
        ],
        "observations" => &["sessionId", "type", "q", "limit", "cursor", "minImportance"],
        "observations/locate" => &["ids"],
        "timeline" => &["anchor", "before", "after"],
        "session/start" => &["sessionId", "cwd", "repositoryId", "contextScope"],
        "session/end" => &["sessionId", "final"],
        "session/commit" => &[
            "sessionId",
            "sha",
            "branch",
            "repo",
            "author",
            "authoredAt",
            "files",
        ],
        "session/by-commit" => &["sha"],
        "sessions" => &["status", "limit", "cursor", "q", "facets"],
        "commits" => &["branch", "repo", "limit"],
        _ => return Err("unsupported operation"),
    };
    for (k, v) in args.as_object().ok_or("object required")? {
        if !fields.contains(&k.as_str()) && !matches!(k.as_str(), "project" | "agentId") {
            return Err("unsupported argument");
        }
        let ok = match k.as_str() {
            "data" => v.is_object(),
            "sha" => v.as_str().is_some_and(|s| {
                (7..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_hexdigit())
            }),
            "before" | "after" => page_number(args, k, 0).is_ok(),
            "minImportance" => true,
            "ids" => v
                .as_str()
                .is_some_and(|v| v.len() <= 30000 && v.split(',').any(|id| !id.trim().is_empty())),
            "cursor" => v
                .as_str()
                .is_some_and(|s| !s.is_empty() && s.len() <= 40000),
            "limit" => page_number(args, "limit", 0)? > 0,
            "facets" => v.is_boolean() || v == "true" || v == "false",
            "final" => v.is_boolean(),
            "contextScope" => v == "default",
            "repositoryId" => {
                v.as_str()
                    .and_then(|s| s.split_once('_'))
                    .is_some_and(|(prefix, id)| {
                        matches!(prefix, "path" | "git" | "alias")
                            && id.len() == 32
                            && id
                                .bytes()
                                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
                    })
            }
            "files" => v.as_array().is_some_and(|a| {
                a.len() <= 1000
                    && a.iter().all(|s| {
                        s.as_str()
                            .is_some_and(|x| !x.trim().is_empty() && x.len() <= 4096)
                    })
            }),
            _ => {
                nonempty(args, k).is_some_and(|s| s.len() <= 4096 && !s.contains(char::is_control))
            }
        };
        if !ok {
            return Err("invalid session or commit argument");
        }
    }
    Ok(())
}

impl History {
    pub async fn load(c: &IIIClient, index: &mut crate::memory::Index) -> Result<Self, Error> {
        let mut h = Self::default();
        for mut s in stored_rows(c, SESSIONS, "id").await? {
            let id = nonempty(&s, "id")
                .ok_or("invalid stored session")?
                .to_owned();
            if nonempty(&s, "project").is_none() || !s["startedAt"].is_string() {
                return Err("invalid stored session".into());
            }
            s.as_object_mut().unwrap().retain(|k, _| {
                matches!(
                    k.as_str(),
                    "id" | "project"
                        | "agentId"
                        | "cwd"
                        | "repositoryId"
                        | "startedAt"
                        | "firstStartedAt"
                        | "endedAt"
                        | "status"
                        | "observationCount"
                )
            });
            s["observationCount"] = json!(0);
            h.sessions.insert(id, s);
        }
        let mut links = stored_rows(c, COMMITS, "sha").await?;
        links.sort_unstable_by(|a, b| {
            (field(a, "linkedAt"), field(a, "sha")).cmp(&(field(b, "linkedAt"), field(b, "sha")))
        });
        for link in links {
            let ids = link["sessionIds"].as_array().ok_or("invalid commit")?;
            let owner = ids
                .first()
                .and_then(Value::as_str)
                .and_then(|id| h.sessions.get(id))
                .ok_or("missing linked session")?;
            if !ids.iter().all(|id| {
                id.as_str()
                    .and_then(|s| h.sessions.get(s))
                    .is_some_and(|s| same_owner(s, owner))
            }) {
                return Err("invalid commit scope".into());
            }
            h.attach(link);
        }
        h.load_observations(c, index).await?;
        Ok(h)
    }
    pub fn sessions(&self) -> impl Iterator<Item = &Value> {
        self.sessions.values()
    }
    pub fn file_cwd(&self, id: &str) -> Option<&str> {
        self.file_cwds.get(id).map(String::as_str)
    }
    pub fn get(&self, id: &str) -> Option<&Value> {
        self.sessions.get(id)
    }
    pub fn len(&self) -> usize {
        self.sessions.len()
    }

    // Commit links are authoritative. Derive the reverse index on replay so
    // a crash between two state writes cannot leave one side missing.
    fn attach(&mut self, link: Value) {
        let sha = field(&link, "sha").to_owned();
        for sid in link["sessionIds"].as_array().unwrap() {
            let session = self.sessions.get_mut(sid.as_str().unwrap()).unwrap();
            let shas = session
                .as_object_mut()
                .unwrap()
                .entry("commitShas")
                .or_insert_with(|| json!([]))
                .as_array_mut()
                .unwrap();
            if !shas.contains(&link["sha"]) {
                shas.push(json!(sha))
            }
        }
        self.commits.insert(sha, link);
    }
    fn start(&self, id: &str, args: &Value) -> Reply {
        let project = nonempty(args, "project").ok_or("project required")?;
        let cwd = nonempty(args, "cwd").ok_or("cwd required")?;
        let mut row = json!({"id":id,"project":project,"cwd":cwd,"startedAt":now(),"status":"active","observationCount":0});
        if let Some(agent) = nonempty(args, "agentId") {
            row["agentId"] = json!(agent)
        }
        if let Some(old) = self.sessions.get(id) {
            if !same_owner(old, &row) {
                return Err(CONFLICT);
            }
            row["firstStartedAt"] = old
                .get("firstStartedAt")
                .unwrap_or(&old["startedAt"])
                .clone();
            row["observationCount"] = old["observationCount"].clone();
            if let Some(shas) = old.get("commitShas") {
                row["commitShas"] = shas.clone()
            }
            if let Some(repo) = old.get("repositoryId") {
                if args
                    .get("repositoryId")
                    .map_or(old["cwd"] != cwd, |id| id != repo)
                {
                    return Err(CONFLICT);
                }
                row["repositoryId"] = repo.clone();
            }
        }
        if let Some(repo) = args.get("repositoryId") {
            row["repositoryId"] = repo.clone()
        }
        Ok(row)
    }
    pub fn observations(&self) -> impl Iterator<Item = &Value> {
        self.observations.values().map(Arc::as_ref)
    }
    pub fn list(&self, args: &Value) -> Reply {
        let filter = nonempty(args, "q").map(str::to_lowercase);
        let mut sessions: Vec<_> = self
            .sessions
            .values()
            .filter(|s| {
                matches(s, args)
                    && args.get("status").is_none_or(|v| s["status"] == *v)
                    && filter.as_ref().is_none_or(|f| {
                        ["id", "project", "cwd", "agentId"]
                            .iter()
                            .any(|k| field(s, k).to_lowercase().contains(f))
                    })
            })
            .collect();
        let next = paginate(&mut sessions, args, "startedAt", 500)?;
        Ok(json!({"sessions":sessions,"nextCursor":next}))
    }
    fn owner(&self, link: &Value) -> &Value {
        &self.sessions[link["sessionIds"][0].as_str().unwrap()]
    }
    fn lookup(&self, args: &Value) -> Reply {
        let sha = nonempty(args, "sha").ok_or("sha required")?;
        let link = self
            .commits
            .get(sha)
            .filter(|c| matches(self.owner(c), args))
            .ok_or(MISSING)?;
        let sessions = link["sessionIds"]
            .as_array()
            .unwrap()
            .iter()
            .map(|id| &self.sessions[id.as_str().unwrap()])
            .collect::<Vec<_>>();
        Ok(json!({"commit":link,"sessions":sessions}))
    }
    fn commits(&self, args: &Value) -> Reply {
        let mut rows: Vec<_> = self
            .commits
            .values()
            .filter(|row| {
                matches(self.owner(row), args)
                    && ["branch", "repo"]
                        .iter()
                        .all(|k| args.get(k).is_none_or(|v| row[k] == *v))
            })
            .collect();
        rows.sort_unstable_by_key(|r| Reverse((field(r, "linkedAt"), field(r, "sha"))));
        rows.truncate(page_number(args, "limit", 100)?.min(500));
        Ok(json!({"commits":rows}))
    }
    fn link(&self, id: &str, args: &Value) -> Reply {
        let sha = nonempty(args, "sha").ok_or("sha required")?;
        let session = self.sessions.get(id).ok_or("session not found")?;
        let mut link = if let Some(old) = self.commits.get(sha) {
            if !same_owner(self.owner(old), session) {
                return Err(CONFLICT);
            }
            old.clone()
        } else {
            json!({"sha":sha,"shortSha":sha.chars().take(7).collect::<String>(),"linkedAt":now(),"sessionIds":[]})
        };
        let ids = link["sessionIds"].as_array_mut().unwrap();
        if !ids.contains(&json!(id)) {
            ids.push(json!(id))
        }
        for k in ["branch", "repo", "author", "authoredAt", "files"] {
            if let Some(v) = args.get(k) {
                link[k] = v.clone()
            }
        }
        Ok(link)
    }
}

pub async fn execute(c: &IIIClient, store: &crate::Store, op: &str, args: &Value) -> Reply {
    let history = &store.sessions;
    validate(args, op)?;
    match op {
        "observe" | "observations" | "observations/locate" | "timeline" => {
            return observations::execute(c, store, op, args).await
        }
        "sessions" => {
            let history = history.read().await;
            let mut response = history.list(args)?;
            if args["facets"] == true || args["facets"] == "true" {
                response["facets"] = crate::memory::list_facets(
                    history
                        .sessions()
                        .filter(|s| store.agent_id.as_ref().is_none_or(|id| s["agentId"] == *id)),
                    "status",
                    "statuses",
                );
            }
            return Ok(response);
        }
        "commits" => return history.read().await.commits(args),
        "session/by-commit" => return history.read().await.lookup(args),
        _ => {}
    }
    let id = nonempty(args, "sessionId").ok_or("sessionId required")?;
    let mut h = history.write().await;
    if h.get(id).is_some_and(|s| !matches(s, args)) {
        return Err(CONFLICT);
    }
    let mut row = match op {
        "session/start" => h.start(id, args)?,
        "session/commit" => h.link(id, args)?,
        _ => {
            let Some(mut s) = h.sessions.get(id).cloned() else {
                return Ok(json!({"success":true,"ended":false,"reason":"not_found"}));
            };
            if s["status"] == "completed" {
                return Ok(json!({"success":true,"ended":false,"reason":"already_completed"}));
            }
            if args["final"] == false {
                return Ok(json!({"success":true,"ended":false,"reason":"turn_boundary"}));
            }
            s["endedAt"] = json!(now());
            s["status"] = json!("completed");
            s
        }
    };
    let (scope, key) = if op == "session/commit" {
        (COMMITS, field(&row, "sha").to_owned())
    } else {
        (SESSIONS, id.to_owned())
    };
    let shas = row.as_object_mut().unwrap().remove("commitShas");
    c.trigger(TriggerRequest::new(
        "state::set",
        json!({"scope":scope,"key":key,"value":row}),
    ))
    .await
    .map_err(|_| "storage unavailable")?;
    if let Some(shas) = shas {
        row["commitShas"] = shas
    }
    let reply = if scope == COMMITS {
        let reply = json!({"commit":row});
        h.attach(row);
        reply
    } else {
        let reply = if op == "session/start" {
            let context = match store.slots.as_ref() {
                Some(slots) => slots.read().await.context(),
                None => String::new(),
            };
            json!({"session":row,"context":context})
        } else {
            json!({"success":true,"ended":true})
        };
        h.sessions.insert(key.clone(), row);
        reply
    };
    drop(h);
    log_audit(c, op, &key).await;
    Ok(reply)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> History {
        let mut h = History::default();
        for (id, project, agent) in [
            ("a", "one", "a"),
            ("b", "one", "a"),
            ("c", "two", "a"),
            ("d", "one", "b"),
        ] {
            let mut v = h
                .start(id, &json!({"cwd":"/tmp","project":project,"agentId":agent}))
                .unwrap();
            v["startedAt"] = json!("2027-01-01T00:00:00Z");
            h.sessions.insert(id.into(), v);
        }
        h
    }
    #[test]
    fn session_cursor_orders_ties_and_never_changes_scope() {
        let h = fixture();
        let mut q = json!({"project":"one","agentId":"a","limit":1});
        let page = h.list(&q).unwrap();
        assert_eq!(page["sessions"][0]["id"], "b");
        q["cursor"] = page["nextCursor"].clone();
        let next = h.list(&q).unwrap();
        assert_eq!(next["sessions"][0]["id"], "a");
        assert!(next["nextCursor"].is_null());
        assert!(h.list(&json!({"cursor":"bad"})).is_err());
    }
    #[test]
    fn owners_and_reverse_links_survive_reopening() {
        let mut h = fixture();
        let req = json!({"sha":"abc1234","branch":"test"});
        for id in ["a", "a", "b"] {
            h.attach(h.link(id, &req).unwrap())
        }
        assert_eq!(
            h.lookup(&req).unwrap()["commit"]["sessionIds"],
            json!(["a", "b"])
        );
        assert_eq!(
            h.lookup(&json!({"sha":"abc1234","project":"two"})),
            Err(MISSING)
        );
        assert_eq!(h.link("c", &req), Err(CONFLICT));
        assert_eq!(h.link("d", &req), Err(CONFLICT));
        assert_eq!(
            h.start("a", &json!({"project":"one","cwd":"/tmp","agentId":"b"})),
            Err(CONFLICT)
        );
        let session = h
            .start("a", &json!({"project":"one","cwd":"/tmp","agentId":"a"}))
            .unwrap();
        assert_eq!(session["commitShas"], json!(["abc1234"]));
        assert_eq!(session["firstStartedAt"], "2027-01-01T00:00:00Z");
    }
    #[test]
    fn preserve_repository_binding_on_reopen() {
        let mut history = fixture();
        let repo = format!("alias_{}", "a".repeat(32));
        history.sessions.get_mut("a").unwrap()["repositoryId"] = json!(repo);
        let mut args = json!({"project":"one","agentId":"a","cwd":"/tmp"});
        assert_eq!(history.start("a", &args).unwrap()["repositoryId"], repo);
        args["cwd"] = json!("/moved");
        assert_eq!(history.start("a", &args), Err(CONFLICT));
        args["repositoryId"] = json!(format!("alias_{}", "b".repeat(32)));
        assert_eq!(history.start("a", &args), Err(CONFLICT));
        args["repositoryId"] = json!(repo);
        assert!(history.start("a", &args).is_ok());
        assert!(validate(&args, "observe").is_ok());
        args["repositoryId"] = json!("bad");
        assert!(validate(&args, "observe").is_err());
    }
    #[test]
    fn reject_unsupported_filters_and_deferred_end() {
        assert!(validate(&json!({"callerAgentId":"agent"}), "sessions").is_err());
        assert!(validate(&json!({"project":" "}), "sessions").is_err());
        assert!(validate(&json!({"sessionId":"s","final":"false"}), "session/end").is_err());
        assert!(validate(&json!({"repo":"r","files":[null]}), "session/commit").is_err());
    }
}
