use crate::{response, stored_rows};
use chrono::{DateTime, Utc};
use iii_sdk::{protocol::TriggerRequest, IIIClient};
use ring::digest::{digest, SHA256};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    env, fs,
    path::PathBuf,
};
use subtle::ConstantTimeEq;
use tokio::sync::Mutex;
use uuid::Uuid;

#[path = "workspace_jobs.rs"]
mod jobs;
#[path = "workspace_records.rs"]
mod records;
#[path = "workspace_schema.rs"]
mod schema;

// One native writer per namespace. Never retain credentials, leases or a
// workspace index in the personal worker's hot memory.
static WRITER: Mutex<()> = Mutex::const_new(());
// A migrated namespace keeps the original JSON keys, including forgotten event IDs.
// The namespace is immutable for the lifetime of this worker.
static NODE_KEYS: tokio::sync::OnceCell<bool> = tokio::sync::OnceCell::const_new();

fn event_hash(scope: &str, actor: &str, event: &str) -> String {
    if NODE_KEYS.get() == Some(&true) {
        let original = scope.replacen("mem:native:", "mem:", 1);
        hash(&json!([original, actor, event]).to_string())
    } else {
        hash(&format!("{scope}\n{actor}\n{event}"))
    }
}
type Result<T> = std::result::Result<T, Value>;

fn hash(text: &str) -> String {
    digest(&SHA256, text.as_bytes())
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn err(code: u16, message: &str) -> Value {
    response(code, json!({"error":message}))
}
fn unavailable() -> Value {
    err(503, "Workspace storage unavailable")
}
fn invalid() -> Value {
    err(400, "Invalid workspace request")
}
fn text<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or("")
}
fn number(v: &Value, k: &str) -> i64 {
    v[k].as_i64().unwrap_or(0)
}
fn name(s: &str) -> bool {
    (1..=128).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
}
fn hex(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}
fn only(v: &Value, fields: &[&str]) -> bool {
    v.as_object()
        .is_some_and(|o| o.keys().all(|k| fields.contains(&k.as_str())))
}
fn required(op: &str) -> Option<&'static str> {
    Some(match op {
        "save" => "write",
        "get" | "search" | "status" => "read",
        "export" => "export",
        "forget" => "forget",
        "schedule" => "schedule",
        "claim" | "check" | "checkpoint" | "ack" | "renew" => "run",
        "steer" => "steer",
        "cancel" => "cancel",
        _ => return None,
    })
}
fn principal(policy: &Value, token: &str, now: i64) -> Option<Value> {
    if !only(policy, &["principals"]) {
        return None;
    }
    let mut hashes = HashSet::new();
    let mut ids = HashSet::new();
    let mut found = None;
    for row in policy["principals"].as_array()? {
        let id = text(row, "id");
        let key = text(row, "tokenSha256");
        if !only(row, &["id", "tokenSha256", "expiresAt", "grants"])
            || !name(id)
            || !hex(key)
            || !ids.insert(id)
            || !hashes.insert(key)
        {
            return None;
        }
        if let Some(grants) = row.get("grants") {
            for grant in grants.as_array()? {
                if !only(grant, &["team", "permissions"]) || !name(text(grant, "team")) {
                    return None;
                }
                for p in grant["permissions"].as_array()? {
                    if !matches!(
                        p.as_str()?,
                        "write"
                            | "read"
                            | "run"
                            | "schedule"
                            | "steer"
                            | "cancel"
                            | "forget"
                            | "export"
                    ) {
                        return None;
                    }
                }
            }
        }
        let live = match row.get("expiresAt") {
            None => true,
            Some(t) => t.as_i64()? > now,
        };
        if bool::from(key.as_bytes().ct_eq(token.as_bytes())) && live {
            found = Some(row.clone());
        }
    }
    found
}
fn authorize(headers: &Value, secret: &str) -> Option<Value> {
    let mut values = headers
        .as_object()?
        .iter()
        .filter(|(k, _)| k.eq_ignore_ascii_case("authorization"));
    let token = values.next()?.1.as_str()?.strip_prefix("Bearer ")?;
    if values.next().is_some()
        || !(32..=512).contains(&token.len())
        || token.contains(char::is_whitespace)
        || bool::from(token.as_bytes().ct_eq(secret.as_bytes()))
    {
        return None;
    }
    lookup(&hash(token))
}
fn lookup(token_hash: &str) -> Option<Value> {
    let base = env::var_os("AGENTMEMORY_DATA_DIR")
        .filter(|p| !p.is_empty())
        .map(PathBuf::from)
        .or_else(|| env::var_os("HOME").map(|p| PathBuf::from(p).join(".agentmemory")))?;
    let policy: Value =
        serde_json::from_slice(&fs::read(base.join("workspaces.json")).ok()?).ok()?;
    principal(&policy, token_hash, Utc::now().timestamp_millis())
}

// The schemas are generated from the same source the Node server advertises.
fn valid(v: &Value, s: &Value) -> bool {
    match text(s, "type") {
        "object" => v.as_object().is_some_and(|o| {
            o.iter().all(|(k, v)| valid(v, &s["properties"][k]))
                && s["required"].as_array().is_none_or(|keys| {
                    keys.iter()
                        .all(|k| o.contains_key(k.as_str().unwrap_or("")))
                })
        }),
        "array" => v.as_array().is_some_and(|a| {
            a.len() <= s["maxItems"].as_u64().unwrap_or(512) as usize
                && a.len() >= s["minItems"].as_u64().unwrap_or(0) as usize
                && a.iter().all(|item| valid(item, &s["items"]))
        }),
        "boolean" => v.is_boolean(),
        "integer" => v.as_i64().is_some_and(|n| {
            n >= s["minimum"].as_i64().unwrap_or(i64::MIN)
                && n <= s["maximum"].as_i64().unwrap_or(i64::MAX)
                && n > s["exclusiveMinimum"].as_i64().unwrap_or(i64::MIN)
        }),
        "string" => v.as_str().is_some_and(|t| {
            !t.trim().is_empty()
                && t.encode_utf16().count() <= s["maxLength"].as_u64().unwrap_or(128) as usize
                && s.get("const").is_none_or(|c| c == t)
                && s["enum"].as_array().is_none_or(|items| items.contains(v))
                && match text(s, "pattern") {
                    "" => true,
                    "^[a-zA-Z0-9_.-]{1,128}$" => name(t),
                    "^job_[0-9a-f]{64}$" => t.strip_prefix("job_").is_some_and(hex),
                    _ => s["format"] == "uuid" && t.len() == 36 && Uuid::parse_str(t).is_ok(),
                }
        }),
        _ => false,
    }
}
pub(crate) fn contains_provider_secret(lower: &str) -> bool {
    lower
        .match_indices("bearer")
        .any(|(i, _)| lower[i + 6..].starts_with(|c: char| c.is_whitespace() || c == '\u{feff}'))
        || ["sk-", "pk-", "rk-", "ak-"].iter().any(|prefix| {
            lower.match_indices(prefix).any(|(i, _)| {
                // A short word ending such as task-42 is not a provider key.
                i == 0
                    || !lower.as_bytes()[i - 1].is_ascii_alphanumeric()
                    || lower.as_bytes().get(i + 3..i + 19).is_some_and(|tail| {
                        tail.iter()
                            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
                    })
            })
        })
}

pub(crate) fn redact(s: &str) -> String {
    let lower = s.to_ascii_lowercase();
    if [
        "<private",
        "</private",
        "private key",
        "ghp_",
        "ghu_",
        "ghs_",
        "github_pat_",
        "xoxb-",
        "akia",
        "aiza",
        "eyj",
        "npm_",
        "glpat-",
        "dop_v1_",
    ]
    .iter()
    .any(|p| lower.contains(p))
        || contains_provider_secret(&lower)
        || (lower.contains("://") && lower.contains('@'))
        || ((lower.contains('=') || lower.contains(':'))
            && ([
                "password",
                "passwd",
                "token",
                "secret",
                "credential",
                "api key",
                "api_key",
                "api-key",
                "apikey",
                "private_key",
                "private-key",
                "access_key",
                "access-key",
                "authorization",
            ]
            .iter()
            .any(|p| lower.contains(p))
                || lower.match_indices("auth").any(|(i, _)| {
                    !lower[i + 4..].starts_with(|c: char| c.is_ascii_alphanumeric())
                })
                || lower.match_indices("key").any(|(i, _)| {
                    let value = lower[i + 3..].trim_start();
                    value.starts_with(['=', '"', '\'', '\u{feff}'])
                        || value.strip_prefix(':').is_some_and(|v| {
                            i == 0
                                || !lower[..i].ends_with(char::is_whitespace)
                                || v.split_whitespace().next().is_some_and(|v| v.len() >= 16)
                        })
                })))
    {
        return "[REDACTED_SECRET]".to_string();
    }
    s.to_string()
}
async fn get(c: &IIIClient, scope: &str, id: &str) -> Result<Value> {
    let row = c
        .trigger(TriggerRequest::new(
            "state::get",
            json!({"scope":scope,"key":id}),
        ))
        .await
        .map_err(|_| unavailable())?;
    if !row.is_null() && row["id"] != id {
        return Err(unavailable());
    }
    Ok(row)
}
async fn audit(c: &IIIClient, actor: &str, op: &str, target: &str, count: usize) -> Result<()> {
    let (operation, details) = match op {
        "save" => ("remember", json!({})),
        "forget" => ("forget", json!({})),
        "export" => ("export", json!({"count":count})),
        "schedule" => ("action_create", json!({"transition":op})),
        _ => ("action_update", json!({"transition":op})),
    };
    let now = Utc::now();
    let id = format!("{}_{}", now.timestamp_millis(), Uuid::new_v4().simple());
    let targets = if target.is_empty() {
        vec![]
    } else {
        vec![target]
    };
    let event = json!({"id":id,"timestamp":crate::records::iso(now),"operation":operation,
        "functionId":"mem::workspace","userId":actor,"targetIds":targets,"details":details});
    c.trigger(TriggerRequest::new(
        "state::set",
        json!({"scope":"mem:native:audit","key":id,"value":event}),
    ))
    .await
    .map_err(|_| unavailable())?;
    Ok(())
}
async fn put(c: &IIIClient, scope: &str, actor: &str, op: &str, row: Value) -> Result<()> {
    c.trigger(TriggerRequest::new(
        "state::set",
        json!({"scope":scope,"key":row["id"],"value":row}),
    ))
    .await
    .map_err(|_| unavailable())?;
    // The mutation is committed. Only export requires a successful audit.
    if audit(c, actor, op, text(&row, "id"), 0).await.is_err() {
        eprintln!("Workspace audit unavailable");
    }
    Ok(())
}
async fn rows(c: &IIIClient, scope: &str) -> Result<Vec<Value>> {
    stored_rows(c, scope, "id").await.map_err(|_| unavailable())
}
fn tools() -> Vec<Value> {
    schema::TOOLS
        .iter()
        .map(|s| serde_json::from_str(s).expect("workspace schema"))
        .collect()
}
async fn execute(c: &IIIClient, user: &Value, op: &str, args: &Value) -> Result<Value> {
    let permission = required(op).ok_or_else(invalid)?;
    let tool = tools()
        .into_iter()
        .find(|t| t["name"] == format!("workspace_{op}"))
        .ok_or_else(invalid)?;
    if !valid(args, &tool["inputSchema"]) {
        return Err(invalid());
    }
    let actor = text(user, "id");
    let project = text(args, "project");
    let team = text(args, "team");
    let allowed = |user: &Value| {
        let allows = |p: &str| {
            user["grants"].as_array().is_some_and(|g| {
                g.iter().any(|r| {
                    r["team"] == team
                        && r["permissions"]
                            .as_array()
                            .is_some_and(|a| a.iter().any(|x| x == p))
                })
            })
        };
        team.is_empty()
            || (allows(permission) && (args.get("supersedes").is_none() || allows("forget")))
    };
    if !allowed(user) {
        return Err(err(403, "Permission denied"));
    }
    let node_keys = NODE_KEYS
        .get_or_try_init(|| async {
            let marker = get(c, "mem:native:workspace:migrated", "schema").await?;
            if marker.is_null() {
                Ok(false)
            } else if marker["format"] == "node-v1" {
                Ok(true)
            } else {
                Err(unavailable())
            }
        })
        .await?;
    let (kind, owner) = if team.is_empty() {
        ("private", actor)
    } else {
        ("team", team)
    };
    let key = if *node_keys {
        json!([kind, owner, project]).to_string()
    } else {
        format!("{kind}\n{owner}\n{project}")
    };
    let scope = format!("mem:native:workspace:{}", hash(&key));
    let result = if matches!(op, "save" | "forget" | "export" | "get" | "search") {
        records::run(c, &scope, actor, op, args).await
    } else {
        jobs::run(c, &format!("{scope}:jobs"), actor, op, args).await
    };
    // A slow storage read may outlive a token or a team grant.
    let current = lookup(text(user, "tokenSha256"))
        .filter(|v| v["id"] == actor)
        .ok_or_else(|| err(401, "Unauthorized"))?;
    if !allowed(&current) {
        return Err(err(403, "Permission denied"));
    }
    result
}
fn rpc_error(id: &Value, code: i32, message: &str) -> Value {
    response(
        200,
        json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}}),
    )
}
async fn rpc(c: &IIIClient, actor: &Value, body: &Value) -> Value {
    if body["jsonrpc"] != "2.0" || text(body, "method").is_empty() {
        return rpc_error(&Value::Null, -32600, "Invalid request");
    }
    let Some(id) = body.get("id") else {
        return response(202, Value::Null);
    };
    if !id.is_number() && !id.is_string() {
        return rpc_error(&Value::Null, -32600, "Invalid id");
    }
    let params = &body["params"];
    let result = match text(body, "method") {
        "initialize" => {
            let protocol = match text(params, "protocolVersion") {
                v @ ("2026-07-28" | "2025-03-26" | "2025-06-18") => v,
                _ => "2025-11-25",
            };
            json!({"protocolVersion":protocol,"capabilities":{"tools":{}},"serverInfo":{"name":"agentmemory-workspace","version":env!("CARGO_PKG_VERSION")}})
        }
        "ping" => json!({}),
        "tools/list" => json!({"tools":tools()}),
        "resources/list" => json!({"resources":[]}),
        "resources/templates/list" => json!({"resourceTemplates":[]}),
        "prompts/list" => json!({"prompts":[]}),
        "tools/call" => {
            let Some(op) = text(params, "name")
                .strip_prefix("workspace_")
                .filter(|op| required(op).is_some())
            else {
                return rpc_error(id, -32602, "Unknown workspace tool");
            };
            let args = &params["arguments"];
            if !args.is_object() || args.get("op").is_some() {
                return rpc_error(id, -32602, "Invalid arguments");
            }
            let reply = execute(c, actor, op, args).await.unwrap_or_else(|e| e);
            json!({"content":[{"type":"text","text":reply["body"].to_string()}],"isError":reply["status_code"].as_u64().unwrap_or(500)>=400})
        }
        _ => return rpc_error(id, -32601, "Method not found"),
    };
    response(200, json!({"jsonrpc":"2.0","id":id,"result":result}))
}

pub async fn http(c: &IIIClient, secret: &str, method: &str, op: &str, req: &Value) -> Value {
    // Re-read policy inside the lock so a queued request sees revocations.
    let _lease = WRITER.lock().await;
    let headers = &req["headers"];
    let Some(actor) = authorize(headers, secret) else {
        return json!({"status_code":401,"headers":{"WWW-Authenticate":"Bearer realm=\"workspace\""},"body":{"error":"Workspace token required"}});
    };
    if headers.as_object().is_some_and(|h| {
        h.keys().any(|k| {
            matches!(
                k.to_ascii_lowercase().as_str(),
                "x-agent-id"
                    | "x-project"
                    | "x-agentmemory-agent-id"
                    | "x-agentmemory-project"
                    | "x-agentmemory-agent-scope"
                    | "x-agentmemory-workspace"
                    | "origin"
            )
        })
    }) || req["query_params"]
        .as_object()
        .is_some_and(|m| !m.is_empty())
    {
        return invalid();
    }
    if method != "POST" {
        return json!({"status_code":405,"headers":{"Allow":"POST"},"body":{"jsonrpc":"2.0","error":{"code":-32600,"message":"Method not allowed: the MCP endpoint accepts POST only"}}});
    }
    let body = &req["body"];
    if body.to_string().len() > 1024 * 1024 {
        return err(413, "Workspace write exceeds 1 MiB");
    }
    let reply = if op == "workspace" {
        let mut args = body.clone();
        let Some(map) = args.as_object_mut() else {
            return invalid();
        };
        map.remove("op");
        execute(c, &actor, text(body, "op"), &args)
            .await
            .unwrap_or_else(|e| e)
    } else {
        rpc(c, &actor, body).await
    };
    if reply.to_string().len() > 60 * 1024 * 1024 {
        return err(413, "Workspace reply too large");
    }
    reply
}
