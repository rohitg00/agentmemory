mod actions;
mod archive;
mod capture;
mod context;
mod cuda;
mod diagnostics;
mod facets;
mod flow;
mod graph;
mod lessons;
mod mcp;
mod memory;
mod mesh;
mod profile;
mod prompts;
mod recall;
mod recent;
mod records;
mod routines;
mod scope;
mod sentinels;
mod sessions;
mod signals;
mod sketches;
mod slots;
mod team;
mod viewer;
mod workspace;

use iii_sdk::{
    protocol::{RegisterTriggerInput, TriggerRequest},
    register_worker, IIIClient, InitOptions, RegisterFunction,
};
use serde_json::{json, Value};
use std::{env, sync::Arc, time::Duration};
use subtle::ConstantTimeEq;
use tokio::sync::RwLock;

// REST arguments must be checked before they cross the iii boundary.
// Workspace and MCP validate their own envelopes before reaching this dispatch.
#[rustfmt::skip]
const ROUTES: &[(&str, &str, &[&str])] = &[
    ("POST", "workspace", &[]),
    ("POST", "workspace/mcp", &[]),
    ("GET", "workspace/mcp-get", &[]),
    ("DELETE", "workspace/mcp-delete", &[]),
    ("GET", "replay/import-source", &[]),
    ("GET", "replay/load", &["sessionId"]),
    ("GET", "replay/sessions", &[]),
    ("POST", "replay/import-jsonl", &["path", "maxFiles", "agentId", "rebindProfile"]),
    ("GET", "export", &["collections", "maxSessions", "offset", "collectionLimit", "collectionOffset"]),
    ("GET", "snapshots", &[]),
    ("POST", "import", &["exportData", "strategy", "fileImport", "expectedEmbeddingProvider"]),
    ("POST", "snapshot/create", &["message"]),
    ("POST", "snapshot/restore", &["commitHash", "mode", "force"]),
    ("POST", "governance/bulk-delete", &["type", "dateFrom", "dateTo", "qualityBelow", "project", "reason", "dryRun"]),
    ("DELETE", "governance/memories", &["memoryIds", "reason"]),
    ("GET", "graph/index", &[]),
    ("GET", "graph/index/incomplete", &["limit", "cursor"]),
    ("GET", "graph/node", &["id", "project", "limit", "cursor"]),
    ("GET", "relations-list", &[]),
    ("GET", "insights", &["project", "limit", "minConfidence"]),
    ("POST", "graph/build", &["cursor", "batchSize", "timeBudgetMs"]),
    ("POST", "graph/compact", &["project", "scope", "dryRun", "limit", "offset"]),
    ("POST", "graph/extract", &["observations"]),
    ("POST", "graph/index/migrate", &["allowLegacyScan"]),
    ("POST", "graph/index/resume", &["allowLegacyScan"]),
    ("POST", "graph/reset", &[]),
    ("POST", "graph/snapshot-rebuild", &["project", "repairIndexes", "force"]),
    ("POST", "relations-add", &["sourceId", "targetId", "type", "confidence"]),
    ("POST", "insights/search", &["project", "limit", "query", "minConfidence"]),
    ("POST", "reflect", &["project", "maxClusters"]),
    ("GET", "routines-list", &["frozen"]),
    ("GET", "routines/status", &["runId"]),
    ("GET", "semantic", &["project", "limit", "agentId"]),
    ("GET", "procedural", &["project", "limit", "agentId"]),
    ("GET", "crystals", &["limit", "project", "sessionId", "crystalId"]),
    ("POST", "routines-create", &["name", "description", "tags", "steps", "frozen", "sourceProceduralIds"]),
    ("POST", "routines/run", &["routineId", "project", "initiatedBy", "overrides"]),
    ("POST", "generate-rules", &["project", "limit", "agentId", "review"]),
    ("POST", "crystals/create", &["actionIds", "project", "sessionId"]),
    ("POST", "crystals/auto", &["olderThanDays", "project", "dryRun"]),
    ("GET", "branch/detect", &["cwd"]),
    ("GET", "branch/worktrees", &["cwd"]),
    ("GET", "branch/sessions", &["cwd"]),
    ("GET", "viewer", &[]),
    ("GET", "viewer/snapshot", &[]),
    ("GET", "viewer/events", &[]),
    ("GET", "diagnostics/followup", &[]),
    ("POST", "diagnostics/heal", &["categories", "dryRun"]),
    ("POST", "metrics/reset", &["functionId"]),
    ("GET", "claude-bridge/read", &[]),
    ("POST", "compress-file", &["filePath"]),
    ("POST", "claude-bridge/sync", &[]),
    ("POST", "obsidian/export", &["vaultDir", "types", "project", "principles"]),
    ("GET", "consolidation/status", &[]),
    ("POST", "consolidate", &["project", "minObservations"]),
    ("POST", "consolidate-pipeline", &["project", "tier", "force"]),
    ("POST", "slot/reflect", &["sessionId", "maxObservations"]),
    ("POST", "auto-forget", &["dryRun"]),
    ("POST", "evict", &["dryRun"]),
    ("POST", "context", &["sessionId", "project", "agentId", "budget", "contextScope"]),
    ("POST", "summarize", &["sessionId", "project", "agentId"]),
    ("POST", "enrich", &["sessionId", "project", "agentId", "files", "terms", "toolName", "enrichTimeoutMs"]),
    ("GET", "mesh-list", &[]),
    ("GET", "mesh/export", &["project", "collections", "limit", "since", "cursor"]),
    ("POST", "mesh-register", &["name", "url", "sharedScopes", "syncFilter"]),
    ("POST", "mesh/sync", &["peerId", "direction"]),
    ("POST", "mesh/receive", &["memories", "actions"]),
    ("POST", "migrate", &["step", "dryRun"]),
    ("POST", "cascade-update", &["supersededMemoryId"]),
    ("POST", "evolve", &["memoryId", "newContent", "newTitle", "newType"]),
    ("POST", "vision-search", &["queryImageRef", "queryText", "queryImageBase64", "sessionId", "topK", "limit"]),
    ("POST", "vision-embed", &["imageRef", "sessionId", "observationId"]),
    ("GET", "capture", &["status", "limit"]),
    ("GET", "compression", &["sessionId", "project", "agentId", "limit", "cursor"]),
    ("POST", "capture/retry", &["eventId", "all"]),
    ("POST", "capture/drain", &[]),
    ("POST", "compression/retry", &["sessionId", "project", "agentId", "limit", "cursor"]),
    ("POST", "flow/compress", &["runId", "actionIds", "project", "agentId"]),
    ("GET", "livez", &[]),
    ("GET", "health", &[]),
    ("GET", "counts", &[]),
    ("GET", "config-flags", &[]),
    ("GET", "maintenance-status", &["offset"]),
    ("POST", "maintenance-control", &["action", "id"]),
    ("POST", "diagnose", &["categories"]),
    ("POST", "verify", &["id"]),
    ("GET", "mcp-get", &[]),
    ("DELETE", "mcp-delete", &[]),
    ("GET", "status", &[]),
    ("GET", "memories", &["project", "agentId", "limit", "offset", "type", "q", "count", "latest", "facets", "cursor", "sessionId"]),
    ("GET", "memory-by-id", &["project", "agentId", "id"]),
    ("GET", "audit", &["operation", "limit"]),
    ("POST", "remember", &["project", "agentId", "content", "type", "ttlDays", "concepts", "files", "sourceObservationIds"]),
    ("POST", "search", &["project", "agentId", "query", "cwd", "sessionId", "limit", "format", "targetLayer", "excludeObservationIds", "token_budget"]),
    ("POST", "smart-search", &["project", "agentId", "query", "sessionId", "limit", "format", "targetLayer", "excludeObservationIds", "includeLessons", "expandIds", "token_budget", "source"]),
    ("POST", "forget", &["project", "agentId", "memoryId"]),
    ("POST", "codex/observe", &["project", "agentId", "sessionId", "repositoryId", "hookType", "timestamp", "cwd", "eventId", "data"]),
    ("POST", "graph/import-graphify", &["path", "cwd", "project"]),
    ("POST", "observe", &["project", "agentId", "sessionId", "repositoryId", "hookType", "timestamp", "cwd", "eventId", "data"]),
    ("GET", "observations", &["project", "agentId", "sessionId", "type", "q", "limit", "cursor", "minImportance"]),
    ("GET", "observations/locate", &["project", "agentId", "ids"]),
    ("POST", "timeline", &["project", "agentId", "anchor", "before", "after"]),
    ("POST", "patterns", &["project", "limit"]),
    ("POST", "lesson-save", &["project", "content", "context", "tags", "confidence", "sourceIds"]),
    ("GET", "lesson-list", &["project", "source", "minConfidence", "limit"]),
    ("POST", "lesson-recall", &["project", "query", "minConfidence", "limit"]),
    ("POST", "lesson-get", &["project", "lessonId"]),
    ("POST", "lesson-strengthen", &["project", "lessonId"]),
    ("POST", "lesson-delete", &["project", "lessonId"]),
    ("GET", "profile", &["project", "refresh"]),
    ("POST", "file-context", &["project", "files", "sessionId"]),
    ("GET", "sessions", &["project", "agentId", "status", "limit", "cursor", "q", "facets"]),
    ("GET", "session/by-commit", &["project", "agentId", "sha"]),
    ("GET", "commits", &["project", "agentId", "branch", "repo", "limit"]),
    ("POST", "session/start", &["project", "agentId", "sessionId", "cwd", "repositoryId", "contextScope"]),
    ("POST", "session/end", &["project", "agentId", "sessionId", "final"]),
    ("POST", "session/commit", &["project", "agentId", "sessionId", "sha", "branch", "repo", "author", "authoredAt", "files"]),
    ("POST", "action-create", &["title", "description", "priority", "project", "tags", "createdBy", "agentId", "parentId", "edges", "requires", "sourceMemoryIds", "sourceObservationIds"]),
    ("POST", "action-update", &["actionId", "status", "title", "description", "priority", "assignedTo", "result", "tags"]),
    ("GET", "action-get", &["actionId"]),
    ("GET", "action-list", &["status", "project", "parentId", "tags", "cursor", "limit"]),
    ("POST", "action-edge-create", &["sourceActionId", "targetActionId", "type", "metadata"]),
    ("GET", "frontier", &["project", "agentId", "limit", "includeLeasedByOthers"]),
    ("GET", "next", &["project", "agentId"]),
    ("POST", "lease-acquire", &["actionId", "agentId", "ttlMs"]),
    ("POST", "lease-renew", &["actionId", "agentId", "ttlMs"]),
    ("POST", "lease-release", &["actionId", "agentId", "leaseId", "result"]),
    ("POST", "checkpoint-create", &["name", "type", "description", "linkedActionIds", "expiresInMs"]),
    ("POST", "checkpoint-resolve", &["checkpointId", "status", "resolvedBy", "result"]),
    ("GET", "checkpoint-list", &["type", "status"]),
    ("POST", "sketch-create", &["title", "description", "expiresInMs", "project"]),
    ("POST", "sketch-add", &["sketchId", "title", "description", "priority", "dependsOn"]),
    ("POST", "sketch-promote", &["sketchId", "project"]),
    ("POST", "sketch-discard", &["sketchId"]),
    ("POST", "sketch-gc", &[]),
    ("GET", "sketch-list", &["status", "project"]),
    ("POST", "sentinel-create", &["name", "type", "config", "linkedActionIds", "expiresInMs"]),
    ("POST", "sentinel-trigger", &["sentinelId", "result"]),
    ("POST", "sentinel-check", &[]),
    ("POST", "sentinel-cancel", &["sentinelId"]),
    ("GET", "sentinel-list", &["status", "type"]),
    ("POST", "signal-send", &["from", "to", "content", "type", "threadId", "replyTo", "metadata", "expiresInMs"]),
    ("GET", "signal-read", &["agentId", "threadId", "type", "limit", "unreadOnly"]),
    ("POST", "facet-tag", &["targetId", "targetType", "dimension", "value"]),
    ("POST", "facet-untag", &["targetId", "dimension", "value"]),
    ("GET", "facet-get", &["targetId"]),
    ("GET", "facet-stats", &["targetType"]),
    ("POST", "facet-query", &["targetType", "matchAll", "matchAny", "limit"]),
    ("GET", "graph-stats", &["project", "agentId"]),
    ("POST", "graph-query", &["project", "agentId", "query", "nodeType", "startNodeId", "limit", "offset", "maxDepth", "overview", "sourceKind", "sourceId", "sourceCursor"]),
    ("POST", "team-share", &["itemId", "itemType", "sessionId", "agentId", "project"]),
    ("GET", "team-feed", &["limit"]),
    ("GET", "team-profile", &[]),
    ("GET", "slot-list", &[]),
    ("GET", "slot-get", &["label"]),
    ("POST", "slot-create", &["label", "scope", "content", "description", "pinned", "sizeLimit"]),
    ("POST", "slot-append", &["label", "text"]),
    ("POST", "slot-replace", &["label", "content"]),
    ("DELETE", "slot-delete", &["label"]),
    ("GET", "mcp/tools", &[]),
    ("POST", "mcp/call", &[]),
    ("GET", "mcp/resources", &[]),
    ("POST", "mcp/resources/read", &[]),
    ("GET", "mcp/prompts", &[]),
    ("POST", "mcp/prompts/get", &[]),
    ("POST", "mcp", &[]),
];

fn decode_component(raw: &str) -> Result<String, &'static str> {
    let bytes = raw.as_bytes();
    for (i, b) in bytes.iter().enumerate() {
        if *b == b'%'
            && !bytes
                .get(i + 1..i + 3)
                .is_some_and(|parts| parts.iter().all(u8::is_ascii_hexdigit))
        {
            return Err("Invalid percent-encoding in URI");
        }
    }
    percent_encoding::percent_decode_str(raw)
        .decode_utf8()
        .map(|s| s.into_owned())
        .map_err(|_| "Invalid UTF-8 in URI")
}

fn authorized(headers: &Value, secret: &str) -> bool {
    let Some(object) = headers.as_object() else {
        return false;
    };
    let mut matches = object
        .iter()
        .filter(|(key, _)| key.eq_ignore_ascii_case("authorization"));
    let Some((_, auth)) = matches.next() else {
        return false;
    };
    if matches.next().is_some() {
        return false;
    }
    auth.as_str()
        .and_then(|s| s.strip_prefix("Bearer "))
        .is_some_and(|token| token.as_bytes().ct_eq(secret.as_bytes()).into())
}

fn response(status: u16, body: Value) -> Value {
    let mut reply = json!({"status_code":status});
    reply["body"] = body;
    reply
}

async fn call(client: &IIIClient, op: &str, args: Value) -> Value {
    match client
        .trigger(TriggerRequest::new(
            format!("mem::{}", op.replace('/', "::")),
            args,
        ))
        .await
    {
        Ok(v) => v,
        Err(_) => json!({"error":"storage unavailable"}),
    }
}

struct Store {
    agent_id: Option<String>,
    memories: RwLock<memory::Index>,
    cuda: Option<tokio::sync::Mutex<()>>,
    lessons: tokio::sync::OnceCell<RwLock<memory::Index>>,
    sessions: RwLock<sessions::History>,
    slots: Option<RwLock<slots::Slots>>,
    signals: records::Table,
    sentinels: records::Table,
    sentinel_changed: tokio::sync::Notify,
    sketches: records::Table,
    promotions: tokio::sync::OnceCell<()>,
    actions: records::Table,
    checkpoints: records::Table,
    consolidation_enabled: bool,
    reflect_enabled: bool,
    vision_root: Option<String>,
    vision_lock: tokio::sync::Mutex<()>,
    capture_inbox: bool,
    capture_text: bool,
    capture_codex: bool,
    snapshot_enabled: bool,
    relations: records::Table,
    graph_index: records::Table,
    insights: records::Table,
    routines: records::Table,
    crystals: records::Table,
    consolidation: records::Table,
    mesh: records::Table,
    inbox: records::Table,
    facets: records::Table,
}

async fn stored_rows(
    client: &IIIClient,
    scope: &str,
    key_field: &str,
) -> Result<Vec<Value>, iii_sdk::Error> {
    let listing = client
        .trigger(TriggerRequest::new(
            "state::list_keys",
            json!({"scope":scope}),
        ))
        .await?;
    let keys = listing
        .as_array()
        .or_else(|| listing["keys"].as_array())
        .ok_or("invalid state keys")?;
    let mut rows = Vec::with_capacity(keys.len());
    for key in keys {
        let row = client
            .trigger(TriggerRequest::new(
                "state::get",
                json!({"scope":scope,"key":key}),
            ))
            .await?;
        if !key.is_string() || row[key_field] != *key {
            return Err("invalid row in storage".into());
        }
        rows.push(row);
    }
    Ok(rows)
}
impl Store {
    async fn load(c: &IIIClient, agent_id: Option<String>) -> Result<Self, iii_sdk::Error> {
        let mut index = memory::Index::load(c).await?;
        let history = sessions::History::load(c, &mut index).await?;
        graph::load_reset(c, &mut index).await?;
        Ok(Self {
            memories: RwLock::new(index),
            cuda: env::var("EMBEDDING_PROVIDER")
                .is_ok_and(|v| v == "cuda")
                .then(|| tokio::sync::Mutex::new(())),
            lessons: tokio::sync::OnceCell::new(),
            sessions: RwLock::new(history),
            // Global slots otherwise enter every session/start response.
            slots: if agent_id.is_none() {
                slots::Slots::load(c).await?
            } else {
                None
            },
            agent_id,
            signals: records::Table::new("mem:native:signals"),
            sentinels: records::Table::new("mem:native:sentinels"),
            sentinel_changed: tokio::sync::Notify::new(),
            sketches: records::Table::new("mem:native:sketches"),
            promotions: tokio::sync::OnceCell::new(),
            actions: records::Table::new("mem:native:actions"),
            checkpoints: records::Table::new("mem:native:checkpoints"),
            consolidation_enabled: env::var("CONSOLIDATION_ENABLED").is_ok_and(|s| s == "true"),
            reflect_enabled: env::var("AGENTMEMORY_REFLECT").is_ok_and(|s| s == "true"),
            vision_root: env::var("HOME")
                .ok()
                .filter(|home| {
                    std::path::Path::new(home).is_absolute()
                        && env::var("AGENTMEMORY_IMAGE_EMBEDDINGS").is_ok_and(|v| v == "true")
                })
                .map(|home| format!("{home}/.agentmemory/images/")),
            vision_lock: tokio::sync::Mutex::new(()),
            capture_text: env::var("AGENTMEMORY_NATIVE_CAPTURE_TEXT").is_ok_and(|s| s == "true"),
            capture_codex: env::var("AGENTMEMORY_CODEX_TURNS").is_ok_and(|s| s == "true")
                && env::var("AGENTMEMORY_RETAIN_TURN_TEXT").is_ok_and(|s| s == "true"),
            capture_inbox: env::var("AGENTMEMORY_NATIVE_CAPTURE_INBOX").is_ok_and(|s| s == "true"),
            snapshot_enabled: env::var("SNAPSHOT_ENABLED").is_ok_and(|v| v == "true"),
            relations: records::Table::new("mem:native:relations"),
            graph_index: records::Table::new("mem:native:graph-index"),
            insights: records::Table::new("mem:native:insights"),
            routines: records::Table::new("mem:native:routines"),
            crystals: records::Table::new("mem:native:crystals"),
            consolidation: records::Table::new("mem:native:consolidation"),
            mesh: records::Table::new("mem:native:mesh"),
            inbox: records::Table::new("mem:native:inbox"),
            facets: records::Table::new("mem:native:facets"),
        })
    }
}

async fn http(
    client: &IIIClient,
    store: &Arc<Store>,
    secret: &str,
    method: &str,
    op: &str,
    allowed: &[&str],
    mut req: Value,
) -> Value {
    if op.starts_with("workspace") {
        return Box::pin(workspace::http(client, secret, method, op, &req)).await;
    }
    if op == "livez" {
        return response(
            200,
            json!({"status":"ok","service":"agentmemory","viewerPort":null,"viewerSkipped":true}),
        );
    }
    if op == "viewer" && store.agent_id.is_none() {
        if let Some(page) = viewer::page(&req["query_params"]) {
            return page;
        }
    }
    if !authorized(&req["headers"], secret) {
        let mut denied = response(401, json!({"error":"unauthorized"}));
        if matches!(op, "mcp" | "mcp-get" | "mcp-delete") {
            denied["headers"] = json!({"WWW-Authenticate":"Bearer realm=\"agentmemory\""});
        }
        return denied;
    }
    if req["headers"].as_object().is_some_and(|h| {
        h.keys().any(|k| {
            [
                "x-agent-id",
                "x-project",
                "x-agentmemory-project",
                "x-agentmemory-agent-id",
                "x-agentmemory-agent-scope",
                "x-agentmemory-workspace",
            ]
            .iter()
            .any(|name| k.eq_ignore_ascii_case(name))
        })
    }) {
        return response(400, json!({"error":"scope headers unsupported"}));
    }
    if op == "replay/import-source" {
        let mut sources = req["headers"]
            .as_object()
            .into_iter()
            .flatten()
            .filter(|(key, _)| key.eq_ignore_ascii_case("x-agentmemory-source"));
        if sources.next().is_none_or(|(_, v)| v != "cli") || sources.next().is_some() {
            return response(
                403,
                json!({"error":"Use a direct CLI request for replay source lookup"}),
            );
        }
    }
    if op == "health" {
        return response(
            200,
            json!({"status":"healthy","service":"agentmemory","viewerPort":null,"viewerSkipped":true,"version":env!("CARGO_PKG_VERSION"),"health":null,"circuitBreaker":null,"functionMetrics":[]}),
        );
    }
    if matches!(op, "mcp-get" | "mcp-delete") {
        return json!({"status_code":405,"headers":{"Allow":"POST"},"body":{"jsonrpc":"2.0","error":{"code":-32600,"message":"Method not allowed: the MCP endpoint accepts POST only"}}});
    }
    if op.starts_with("mcp") {
        if req["query_params"]
            .as_object()
            .is_some_and(|o| !o.is_empty())
        {
            return response(400, json!({"error":"MCP query parameters unsupported"}));
        }
        return Box::pin(mcp::http(client, store, op, &req["body"])).await;
    }
    if store.agent_id.is_some() && !scope::scoped(op) && !matches!(op, "status" | "codex/observe") {
        return response(
            403,
            json!({"error":"Operation unavailable in isolated mode"}),
        );
    }
    if op.starts_with("slot-") && store.slots.is_none() {
        return response(
            503,
            json!({"error":slots::DISABLED,"flag":"AGENTMEMORY_SLOTS","enableHow":"Set AGENTMEMORY_SLOTS=true and restart.","docsHref":"https://github.com/rohitg00/agentmemory#memory-slots"}),
        );
    }
    let mut args = if method == "GET" || op == "slot-delete" {
        req["query_params"]
            .as_object()
            .map(|o| Value::Object(o.clone()))
            .unwrap_or_else(|| json!({}))
    } else {
        req["body"].take()
    };
    if op == "memory-by-id" {
        args["id"] = req["path_params"]["id"].clone();
    }
    if matches!(op, "governance/memories" | "graph/compact")
        && req["query_params"]
            .as_object()
            .is_some_and(|o| !o.is_empty())
    {
        return response(400, json!({"error":"unsupported parameters"}));
    }
    if method == "POST" {
        if let Some(params) = req["query_params"].as_object() {
            for (key, value) in params {
                if !matches!(key.as_str(), "project" | "agentId")
                    || !args.is_object()
                    || args.get(key).is_some_and(|a| a != value)
                {
                    return response(
                        400,
                        json!({"error":"unsupported or conflicting query parameter"}),
                    );
                }
                args[key] = value.clone();
            }
        }
    }
    if let Err(error) = records::fields(&args, allowed) {
        return response(400, json!({"error":error}));
    }
    if op == "viewer/events" {
        return Box::pin(viewer::subscribe(client, store, &req)).await;
    }
    let op = if op == "codex/observe" {
        if store.capture_text && args["data"].is_object() {
            args["data"]["client"] = json!("codex");
        }
        "observe"
    } else {
        op
    };
    let result = call(client, op, args).await;
    if matches!(op, "viewer" | "viewer/events") && result.is_string() {
        return graph::document(op, result);
    }
    let status = match result["error"].as_str() {
        Some(e)
            if e.starts_with("Consolidation not enabled")
                || e.starts_with("Slot reflection not enabled")
                || e == slots::DISABLED =>
        {
            503
        }
        None if op == "mesh-register" => 201,
        Some(_) if matches!(op, "mesh/sync" | "cascade-update") && result["success"] == false => {
            200
        }
        Some(_) if op == "evolve" && result["code"] == "not_latest" => 409,
        Some(e)
            if e.starts_with("image embeddings disabled") || e.starts_with("CLIP unavailable") =>
        {
            503
        }
        Some("embedding_provider_changed") if op == "import" => 200,
        Some("Claude bridge not enabled") => 404,
        Some(_)
            if matches!(
                op,
                "crystals/create" | "routines/status" | "graph/snapshot-rebuild"
            ) && result["success"] == false =>
        {
            200
        }
        None if matches!(op, "routines-create" | "routines/run") => 201,
        Some(
            "graph node not found" | "source or target memory not found" | "Snapshots not enabled",
        ) => 404,
        Some("no graph migration to resume") => 409,
        None if matches!(op, "graph/index/migrate" | "graph/index/resume")
            && result["state"] == "building" =>
        {
            202
        }
        Some("export too large") => 413,
        None if matches!(op, "snapshot/create" | "relations-add") => 201,
        None if op == "replay/import-jsonl" => 202,
        Some("storage unavailable") => 503,
        Some("slot not found" | team::DISABLED | "Item not found") => 404,
        None if matches!(
            op,
            "team-share"
                | "signal-send"
                | "action-create"
                | "action-edge-create"
                | "checkpoint-create"
        ) =>
        {
            201
        }
        Some(_)
            if result["success"] == false
                && (op == "verify"
                    || op.starts_with("sentinel-")
                    || op.starts_with("sketch-")
                    || op.starts_with("lease-")
                    || matches!(op, "action-get" | "action-update" | "checkpoint-resolve")) =>
        {
            200
        }
        Some("slot already exists in project scope" | "slot already exists in global scope") => 409,
        Some("append would exceed sizeLimit" | "content exceeds sizeLimit")
            if matches!(op, "slot-append" | "slot-replace") =>
        {
            413
        }
        None if op == "slot-create" => 201,
        Some("lesson not found") if op == "lesson-strengthen" => 200,
        Some("lesson not found") => 404,
        None if op == "lesson-save" && result["action"] == "created" => 201,
        Some("memory not found" | "session not found" | sessions::MISSING) => 404,
        Some(
            sessions::CONFLICT
            | "session is not active"
            | "Background maintenance controls are off",
        ) => 409,
        Some(_) => 400,
        None if op == "remember" || (op == "observe" && result["status"] == "accepted") => 201,
        None => 200,
    };
    let mut reply = response(status, result);
    if matches!(
        op,
        "replay/import-source"
            | "claude-bridge/read"
            | "export"
            | "graph/index"
            | "graph/index/incomplete"
            | "graph/index/resume"
            | "graph/index/migrate"
            | "capture"
            | "maintenance-status"
    ) {
        reply["headers"] = json!({"Cache-Control":"no-store"});
    }
    reply
}

#[tokio::main(worker_threads = 2)]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let secret: Arc<str> = env::var("AGENTMEMORY_SECRET")?.into();
    if secret.trim().is_empty() {
        return Err("AGENTMEMORY_SECRET must be nonempty".into());
    }
    let agent_id = scope::owner()?;
    let client = register_worker(
        &env::var("III_ENGINE_URL")?,
        InitOptions {
            namespace: Some(env::var("III_NAMESPACE")?),
            ..Default::default()
        },
    );
    let mut attempts = 0;
    let loaded = loop {
        match Store::load(&client, agent_id.clone()).await {
            Ok(i) => break i,
            Err(e) if attempts >= 20 => return Err(e.to_string().into()),
            Err(_) => {
                attempts += 1;
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
        }
    };
    let index = Arc::new(loaded);
    for &(method, op, allowed) in ROUTES.iter().chain(&[
        ("", "relations-traverse", &[] as &[&str]),
        ("", "governance-mcp", &[] as &[&str]),
        ("", "claude-bridge-mcp", &[] as &[&str]),
    ]) {
        if !op.starts_with("workspace")
            && !op.starts_with("mcp")
            && !matches!(op, "livez" | "health")
        {
            let client_ref = client.clone();
            let index = index.clone();
            client.register_function(
                format!("mem::{}", op.replace('/', "::")),
                RegisterFunction::new_async(move |input: Value| {
                    let state = index.clone();
                    let c = client_ref.clone();
                    async move {
                        Ok(scope::execute(&c, &state, op, input)
                            .await
                            .unwrap_or_else(|error| json!({"error":error})))
                    }
                }),
            );
        }
        if method.is_empty() {
            continue;
        }
        let path = match op {
            "mesh-list" => "mesh/peers",
            "mesh-register" => "mesh/peers",

            "routines-list" => "routines",
            "routines-create" => "routines",

            "workspace/mcp-get" | "workspace/mcp-delete" => "workspace/mcp",
            "relations-list" | "relations-add" => "relations",
            "action-create" | "action-list" => "actions",
            "action-update" => "actions/update",
            "action-get" => "actions/get",
            "action-edge-create" => "actions/edges",
            "lease-acquire" => "leases/acquire",
            "lease-renew" => "leases/renew",
            "lease-release" => "leases/release",
            "checkpoint-create" | "checkpoint-list" => "checkpoints",
            "checkpoint-resolve" => "checkpoints/resolve",
            "sketch-create" | "sketch-list" => "sketches",
            "sketch-add" => "sketches/add",
            "sketch-promote" => "sketches/promote",
            "sketch-discard" => "sketches/discard",
            "sketch-gc" => "sketches/gc",
            "sentinel-create" | "sentinel-list" => "sentinels",
            "sentinel-trigger" => "sentinels/trigger",
            "sentinel-check" => "sentinels/check",
            "sentinel-cancel" => "sentinels/cancel",
            "config-flags" => "config/flags",
            "maintenance-status" | "maintenance-control" => "maintenance",
            "diagnose" => "diagnostics",
            "mcp-get" | "mcp-delete" => "mcp",
            "signal-send" => "signals/send",
            "signal-read" => "signals",
            "facet-tag" | "facet-get" => "facets",
            "facet-stats" => "facets/stats",
            "facet-query" => "facets/query",
            "facet-untag" => "facets/remove",
            "graph-stats" => "graph/stats",
            "graph-query" => "graph/query",
            "team-share" => "team/share",
            "team-feed" => "team/feed",
            "team-profile" => "team/profile",
            "slot-list" => "slots",
            "slot-get" | "slot-create" | "slot-delete" => "slot",
            "slot-append" => "slot/append",
            "slot-replace" => "slot/replace",
            "memory-by-id" => "memories/:id",
            "lesson-save" | "lesson-list" => "lessons",
            "lesson-recall" => "lessons/search",
            "lesson-strengthen" => "lessons/strengthen",
            "lesson-get" => "lessons/get",
            "lesson-delete" => "lessons/delete",
            _ => op,
        };
        let id = match op {
            "action-edge-create" => "api::action-edge".to_owned(),
            "livez" => "api::liveness".to_owned(),
            "mcp" => "mcp::http".to_owned(),
            "observations/locate" => "api::observations-locate".to_owned(),
            "mcp/prompts" => "mcp::prompts::list".to_owned(),
            "mcp/prompts/get" => "mcp::prompts::get".to_owned(),
            "mcp/tools" => "mcp::tools::list".to_owned(),
            "mcp/call" => "mcp::tools::call".to_owned(),
            "mcp/resources" => "mcp::resources::list".to_owned(),
            "mcp/resources/read" => "mcp::resources::read".to_owned(),
            _ => format!("api::{}", op.replace('/', "::")),
        };
        let worker = client.clone();
        let auth = secret.clone();
        let state = index.clone();
        client.register_function(
            id.clone(),
            RegisterFunction::new_async(move |req: Value| {
                let c = worker.clone();
                let token = auth.clone();
                let store = state.clone();
                async move {
                    let result = http(&c, &store, &token, method, op, allowed, req).await;
                    if method == "POST"
                        && !matches!(op, "search" | "smart-search")
                        && !op.starts_with("workspace")
                        && result["status_code"].as_u64().is_some_and(|s| s < 300)
                    {
                        viewer::changed();
                    }
                    Ok(result)
                }
            }),
        );
        #[allow(deprecated)]
        client.register_trigger(RegisterTriggerInput::new(
            "http".to_string(),
            id,
            json!({"api_path":format!("/agentmemory/{path}"),"http_method":method}),
        ))?;
    }
    tokio::select! {
        result = tokio::signal::ctrl_c() => result?,
        _ = sentinels::run(&client, &index), if index.agent_id.is_none() => {}
    }
    client.shutdown();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_well_formed_utf8_uri_components() {
        assert_eq!(decode_component("%2Fdemo%20%CE%B1").unwrap(), "/demo α");
        for invalid in ["%", "%f", "a%gg", "%ff"] {
            assert!(decode_component(invalid).is_err());
        }
    }

    #[test]
    fn repeated_authorization_headers_are_not_tokens() {
        let token = uuid::Uuid::new_v4().to_string();
        let bearer = format!("Bearer {token}");
        assert!(authorized(&json!({"authorization":bearer}), &token));
        assert!(!authorized(&json!({"authorization":[bearer]}), &token));
        assert!(authorized(&json!({"Authorization":bearer}), &token));
        assert!(!authorized(
            &json!({"authorization":bearer,"Authorization":bearer}),
            &token
        ));
        assert!(!authorized(&json!({"authorization":token}), &token));
    }
}
