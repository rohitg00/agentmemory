use super::{call, response};
use iii_sdk::IIIClient;
use serde_json::{json, Value};

const TOOLS: &[(&str, &str, &str, &str, &[&str])] = &[
    ("memory_export","export","Export a bounded page of stored records.","",&["maxSessions","offset","collectionLimit","collectionOffset","collections"]),
    ("memory_snapshot_create","snapshot/create","Save a snapshot for recovery.","",&["message"]),
    ("memory_governance_delete","governance-mcp","Delete specific memories by comma-separated ID.","memoryIds",&["memoryIds","reason"]),
    ("memory_relations","relations-traverse","Traverse related memory IDs.","memoryId",&["memoryId","maxHops","minConfidence"]),
    ("memory_reflect","reflect","Find recurring themes in project records.","",&["project","maxClusters"]),
    ("memory_insight_list","insights","List derived insights.","",&["project","minConfidence","limit"]),
    ("memory_routine_run","routines/run","Start a saved routine.","routineId",&["routineId","project","initiatedBy"]),
    ("memory_crystallize","crystals/create","Extract a reusable pattern from a set of completed actions.","actionIds",&["actionIds","project","sessionId"]),
    ("memory_heal","diagnostics/heal","Preview or repair inconsistencies.","",&["categories","dryRun"]),
    ("memory_compress_file","compress-file","Compress a configured Markdown file and keep a backup.","filePath",&["filePath"]),
    ("memory_claude_bridge_sync","claude-bridge-mcp","Read or sync the configured project memory file.","direction",&["direction"]),
    ("memory_obsidian_export","obsidian/export","Export project records to the configured Obsidian vault. Omit vaultDir to use the private vault directory.","",&["vaultDir","types","principles","project"]),
    ("memory_consolidate","consolidate-pipeline","Run an enabled consolidation tier.","",&["tier"]),
    ("memory_mesh_sync","mesh/sync","Sync with the configured peer.","",&["peerId","direction"]),
    ("memory_vision_search","vision-search","Find managed images by text or image.","",&["queryText","queryImageRef","queryImageBase64","topK","limit","sessionId"]),
    ("memory_diagnose","diagnose","Check native data consistency. Accepts facets, memories and sessions as comma-separated categories.","",&["categories"]),
    ("memory_verify","verify","Trace a memory or observation to its source session.","id",&["id"]),
    (
        "memory_action_create",
        "action-create",
        "Create an action with optional dependencies.",
        "title",
        &[
            "title",
            "description",
            "priority",
            "project",
            "tags",
            "parentId",
            "requires",
            "agentId",
        ],
    ),
    (
        "memory_action_update",
        "action-update",
        "Change an action's status, result or priority.",
        "actionId",
        &["actionId", "status", "result", "priority"],
    ),
    (
        "memory_frontier",
        "frontier",
        "Rank unblocked actions.",
        "",
        &["project", "agentId", "limit"],
    ),
    (
        "memory_next",
        "next",
        "Suggest the highest ranked unblocked action.",
        "",
        &["project", "agentId"],
    ),
    (
        "memory_checkpoint",
        "checkpoint",
        "Create, resolve or list checkpoints.",
        "operation",
        &[
            "operation",
            "name",
            "description",
            "checkpointId",
            "type",
            "status",
            "linkedActionIds",
        ],
    ),
    (
        "memory_lease",
        "lease",
        "Acquire, renew or release an exclusive action claim.",
        "operation,actionId,agentId",
        &[
            "operation",
            "actionId",
            "agentId",
            "ttlMs",
            "result",
            "leaseId",
        ],
    ),
    (
        "memory_sketch_create",
        "sketch-create",
        "Create a temporary plan with an expiry.",
        "title",
        &["title", "description", "expiresInMs", "project"],
    ),
    (
        "memory_sketch_promote",
        "sketch-promote",
        "Publish the approved draft actions and dependencies.",
        "sketchId",
        &["sketchId", "project"],
    ),
    ("memory_sentinel_create","sentinel-create","Gate actions with an approval, custom event, manual webhook or timer. Pass config as JSON.","name,type",&["name","type","config","linkedActionIds","expiresInMs"]),
    ("memory_sentinel_trigger","sentinel-trigger","Trigger a watching sentinel with an optional JSON result.","sentinelId",&["sentinelId","result"]),
    (
        "memory_signal_send",
        "signal-send",
        "Send an agent message or broadcast.",
        "from,content",
        &["from", "to", "content", "type", "replyTo"],
    ),
    (
        "memory_signal_read",
        "signal-read",
        "Read signals and mark direct deliveries read.",
        "agentId",
        &["agentId", "unreadOnly", "threadId", "type", "limit"],
    ),
    (
        "memory_facet_tag",
        "facet-tag",
        "Tag a record with a dimension and value.",
        "targetId,targetType,dimension,value",
        &["targetId", "targetType", "dimension", "value"],
    ),
    (
        "memory_facet_query",
        "facet-query",
        "Match all or any comma-separated dimension:value pairs.",
        "",
        &["matchAll", "matchAny", "targetType", "limit"],
    ),
    (
        "memory_graph_query",
        "graph-query",
        "Query visible files, concepts and related records.",
        "",
        &[
            "project",
            "agentId",
            "query",
            "nodeType",
            "sourceKind",
            "sourceId",
            "sourceCursor",
            "startNodeId",
            "maxDepth",
            "limit",
            "offset",
        ],
    ),
    (
        "memory_team_share",
        "team-share",
        "Share a saved record with the configured team.",
        "itemId,itemType",
        &["itemId", "itemType", "sessionId", "project", "agentId"],
    ),
    (
        "memory_team_feed",
        "team-feed",
        "Read recent team shares.",
        "",
        &["limit"],
    ),
    (
        "memory_slot_list",
        "slot-list",
        "List memory slots.",
        "",
        &[],
    ),
    (
        "memory_slot_get",
        "slot-get",
        "Read a slot by label.",
        "label",
        &["label"],
    ),
    (
        "memory_slot_create",
        "slot-create",
        "Create a project or global memory slot.",
        "label",
        &[
            "label",
            "scope",
            "content",
            "description",
            "pinned",
            "sizeLimit",
        ],
    ),
    (
        "memory_slot_append",
        "slot-append",
        "Append text to a slot.",
        "label,text",
        &["label", "text"],
    ),
    (
        "memory_slot_replace",
        "slot-replace",
        "Replace the contents of a slot.",
        "label,content",
        &["label", "content"],
    ),
    (
        "memory_slot_delete",
        "slot-delete",
        "Remove a memory slot.",
        "label",
        &["label"],
    ),
    (
        "memory_save",
        "remember",
        "Save a memory.",
        "content",
        &[
            "content",
            "project",
            "agentId",
            "type",
            "ttlDays",
            "concepts",
            "files",
            "sourceObservationIds",
        ],
    ),
    (
        "memory_recall",
        "search",
        "Search memories by keyword.",
        "query",
        &[
            "query",
            "sessionId",
            "project",
            "agentId",
            "cwd",
            "format",
            "limit",
            "token_budget",
            "targetLayer",
            "excludeObservationIds",
        ],
    ),
    (
        "memory_smart_search",
        "smart-search",
        "Search by keyword or expand memory IDs.",
        "",
        &[
            "query",
            "sessionId",
            "project",
            "agentId",
            "includeLessons",
            "limit",
            "expandIds",
            "targetLayer",
            "excludeObservationIds",
        ],
    ),
    (
        "memory_sessions",
        "sessions",
        "List sessions with a continuation cursor.",
        "",
        &["project", "agentId", "cursor", "limit"],
    ),
    (
        "memory_commits",
        "commits",
        "List linked commits.",
        "",
        &["project", "agentId", "branch", "repo", "limit"],
    ),
    (
        "memory_commit_lookup",
        "session/by-commit",
        "Look up sessions linked to a commit.",
        "sha",
        &["project", "agentId", "sha"],
    ),
    (
        "memory_lesson_save",
        "lesson-save",
        "Save a rule. Repeated source IDs do not strengthen it twice.",
        "content",
        &[
            "content",
            "context",
            "project",
            "confidence",
            "tags",
            "sourceIds",
        ],
    ),
    (
        "memory_lesson_recall",
        "lesson-recall",
        "Search lessons by relevance, confidence and recency.",
        "query",
        &["query", "project", "minConfidence", "limit"],
    ),
    (
        "memory_lesson_delete",
        "lesson-delete",
        "Soft-delete a lesson by ID.",
        "lessonId",
        &["lessonId", "project"],
    ),
    (
        "memory_profile",
        "profile",
        "Summarize one project.",
        "project",
        &["project", "refresh"],
    ),
    (
        "memory_file_history",
        "file-context",
        "Read tool history for comma-separated file paths.",
        "files",
        &["files", "project", "sessionId"],
    ),
    (
        "memory_patterns",
        "patterns",
        "Count repeated files and tool errors in recent sessions.",
        "",
        &["project", "limit", "review", "agentId"],
    ),
    (
        "memory_timeline",
        "timeline",
        "Read chronological observations near a keyword or timestamp.",
        "anchor",
        &["anchor", "project", "agentId", "before", "after"],
    ),
    (
        "memory_audit",
        "audit",
        "List recent audit entries.",
        "",
        &["operation", "limit"],
    ),
];

fn tools(isolated: bool) -> Value {
    let mut tools = Vec::new();
    for &(name, op, description, required, keys) in TOOLS {
        if isolated && !crate::scope::scoped(op) {
            continue;
        }
        if name.starts_with("memory_slot_") && !crate::slots::enabled() {
            continue;
        }
        let mut properties = json!({});
        for &k in keys {
            if isolated && k == "includeLessons" {
                continue;
            }
            properties[k] = match k {
                "confidence" | "minConfidence" => json!({"type":"number","minimum":0,"maximum":1}),
                "sourceIds" => {
                    json!({"type":"array","maxItems":50,"items":{"type":"string","maxLength":200}})
                }
                "refresh" | "pinned" | "dryRun" | "unreadOnly" => {
                    json!({"anyOf":[{"type":"boolean"},{"type":"string","enum":["true","false"]}]})
                }
                "principles" | "review" => json!({"type":"boolean"}),
                "sourceKind" => json!({"type":"string","enum":["node","edge","observation"]}),
                "cwd" => {
                    json!({"type":"string","description":"Match the exact session working directory. Sessionless memories are retained."})
                }
                "includeLessons" => {
                    json!({"type":"boolean","default":false,"description":"Include up to ten project lessons in compact all-layer searches without agent or session filters."})
                }
                "direction" if name == "memory_claude_bridge_sync" => {
                    json!({"type":"string","enum":["read","write"]})
                }
                "limit" if name == "memory_sessions" => {
                    json!({"type":"integer","minimum":1,"default":20,"description":"Page size, capped at 100."})
                }
                "targetLayer" => json!({"type":"string","enum":["all","memory","observation"]}),
                "format" => {
                    json!({"type":"string","enum":["compact","full","narrative","evidence"]})
                }
                "token_budget" => {
                    json!({"type":"integer","minimum":1,"description":"Evidence uses a byte budget of at least 48 (default 200). Other formats use estimated tokens."})
                }
                "scope" => json!({"type":"string","enum":["project","global"]}),
                "topK" => json!({"type":"integer","minimum":1,"maximum":50}),
                "sizeLimit" => json!({"type":"integer","minimum":1,"maximum":20000}),
                "files" if name == "memory_file_history" => json!({"type":"string"}),
                "collectionOffset" | "before" | "after" | "maxDepth" | "offset" => {
                    json!({"type":"integer","minimum":0})
                }
                "maxSessions" | "maxClusters" | "collectionLimit" | "maxHops" | "limit" => {
                    json!({"type":"integer","minimum":1})
                }
                "expiresInMs" if name == "memory_sentinel_create" => {
                    json!({"type":"integer","minimum":0})
                }
                "type" if name == "memory_sentinel_create" => {
                    json!({"type":"string","enum":["timer","webhook","approval","custom"]})
                }
                "ttlMs" | "expiresInMs" => json!({"type":"integer","minimum":1}),
                "priority" => json!({"type":"integer","minimum":1,"maximum":10}),
                "ttlDays" => json!({"type":"number","exclusiveMinimum":0}),
                "expandIds" => {
                    json!({"anyOf":[{"type":"string"},{"type":"array","items":{"anyOf":[{"type":"string"},
                {"type":"object","properties":{"obsId":{"type":"string"},"sessionId":{"type":"string"}},"required":["obsId"],"additionalProperties":false}]}}]})
                }
                "excludeObservationIds" | "files" | "concepts" | "sourceObservationIds" => {
                    json!({"anyOf":[{"type":"string"},{"type":"array","items":{"type":"string"}}]})
                }
                _ => json!({"type":"string"}),
            }
        }
        let required = if required.is_empty() {
            json!([])
        } else {
            json!(required.split(',').collect::<Vec<_>>())
        };
        tools.push(json!({"name":name,"description":description,"inputSchema":{"type":"object","properties":properties,"required":required}}))
    }
    json!({"tools":tools})
}

fn scoped_resource(uri: &str) -> bool {
    matches!(
        uri,
        "agentmemory://status" | "agentmemory://memories/latest"
    )
}

fn resources(rpc: bool, templates: bool, isolated: bool) -> Value {
    let mut entries = vec![
        json!({"uri":"agentmemory://project/{name}/recent","mimeType":"application/json","name":"Recent Sessions","description":"Summaries of the five most recent completed sessions."}),
        json!({"uri":"agentmemory://graph/stats","mimeType":"application/json","name":"Knowledge Graph Stats","description":"Node and edge counts by type."}),
        json!({"uri":"agentmemory://team/{id}/profile","mimeType":"application/json","name":"Team Profile","description":"Number of shared team records."}),
        json!({"uri":"agentmemory://status","mimeType":"application/json","name":"Agent Memory Status","description":"Current session and memory counts."}),
        json!({"uri":"agentmemory://project/{name}/profile","mimeType":"application/json","name":"Project Profile","description":"Project session and memory overview."}),
        json!({"uri":"agentmemory://memories/latest","mimeType":"application/json","name":"Latest Memories","description":"The latest ten memories with type and strength."}),
    ];
    if isolated {
        entries.retain(|r| r["uri"].as_str().is_some_and(scoped_resource));
    }
    if !rpc {
        return json!({"resources":entries});
    }
    entries.retain(|r| r["uri"].as_str().is_some_and(|uri| uri.contains('{')) == templates);
    if templates {
        for row in &mut entries {
            row["uriTemplate"] = row.as_object_mut().unwrap().remove("uri").unwrap();
        }
        json!({"resourceTemplates":entries})
    } else {
        json!({"resources":entries})
    }
}

async fn read(client: &IIIClient, store: &crate::Store, params: &Value) -> Value {
    if params
        .as_object()
        .is_some_and(|o| o.keys().any(|k| !matches!(k.as_str(), "uri" | "_meta")))
    {
        return response(400, json!({"error":"Unsupported resource argument"}));
    }
    let Some(uri) = params["uri"].as_str() else {
        return response(400, json!({"error":"uri is required"}));
    };
    if store.agent_id.is_some() && !scoped_resource(uri) {
        return response(404, json!({"error":"Resource not found"}));
    }
    let value = match uri {
        "agentmemory://status" => {
            let status = call(client, "status", json!({})).await;
            if status.get("error").is_some() {
                return response(503, status);
            }
            json!({"memoryCount":status["memories"],"sessionCount":status["sessions"],"healthStatus":"no-data"})
        }
        "agentmemory://graph/stats" => {
            let result = call(client, "graph-stats", json!({})).await;
            if result.get("error").is_some() {
                return response(503, result);
            }
            result
        }
        uri if uri.starts_with("agentmemory://team/") && uri.ends_with("/profile") => {
            let raw = uri
                .trim_start_matches("agentmemory://team/")
                .strip_suffix("/profile")
                .unwrap_or_default();
            let Ok(team) = crate::decode_component(raw) else {
                return response(400, json!({"error":"Invalid percent-encoding in URI"}));
            };
            if team.trim().is_empty() || team == "{id}" || team.contains(char::is_control) {
                return response(400, json!({"error":"team is required"}));
            }
            match crate::team::count(client, &team).await {
                Ok(v) => v,
                Err(error) => return response(503, json!({"error":error})),
            }
        }
        uri if uri.starts_with("agentmemory://project/")
            && (uri.ends_with("/profile") || uri.ends_with("/recent")) =>
        {
            let name = uri
                .strip_prefix("agentmemory://project/")
                .unwrap_or_default()
                .strip_suffix(if uri.ends_with("/recent") {
                    "/recent"
                } else {
                    "/profile"
                })
                .unwrap_or_default();
            let Ok(project) = crate::decode_component(name) else {
                return response(400, json!({"error":"Invalid percent-encoding in URI"}));
            };
            if project.trim().is_empty() || project == "{name}" {
                return response(400, json!({"error":"project is required"}));
            }
            if uri.ends_with("/recent") {
                crate::recent::summaries(&*store.sessions.read().await, &project)
            } else {
                let result = call(client, "profile", json!({"project":project})).await;
                if result.get("error").is_some() {
                    return response(503, result);
                }
                result
            }
        }
        "agentmemory://memories/latest" => {
            let list = call(client, "memories", json!({"limit":10,"latest":true})).await;
            let Some(rows) = list["memories"].as_array() else {
                return response(503, list);
            };
            Value::Array(rows.iter().map(|r|json!({"id":r["id"],"title":r["title"],"type":r["type"],"strength":r["strength"]})).collect())
        }
        _ => return response(404, json!({"error":"Resource not found"})),
    };
    response(
        200,
        json!({"contents":[{"uri":uri,"mimeType":"application/json","text":value.to_string()}]}),
    )
}

fn compact_lesson(row: &Value) -> Value {
    let text = row["content"].as_str().unwrap_or_default();
    let prefix = crate::recall::prefix(text, 240, false);
    let preview = if prefix.len() == text.len() {
        json!(prefix)
    } else {
        json!(format!("{prefix}…"))
    };
    let mut lesson = json!({"lessonId":row["id"],"content":preview});
    for key in ["project", "confidence", "score", "createdAt", "tags"] {
        if let Some(v) = row.get(key) {
            lesson[key] = v.clone();
        }
    }
    lesson
}

async fn invoke(client: &IIIClient, params: &Value, store: &crate::Store) -> Value {
    let owner = store.agent_id.as_deref();
    let Some(&(_, op, _, _, _)) = TOOLS.iter().find(|t| params["name"] == t.0) else {
        return response(400, json!({"error":"Unknown tool"}));
    };
    let mut args = params
        .get("arguments")
        .cloned()
        .unwrap_or_else(|| json!({}));
    if !args.is_object()
        || params.as_object().is_some_and(|o| {
            o.keys().any(|k| {
                !matches!(
                    k.as_str(),
                    "name" | "arguments" | "agentId" | "agentScope" | "_meta"
                )
            })
        })
        || params.get("agentScope").is_some_and(|v| {
            v != if owner.is_some() {
                "isolated"
            } else {
                "shared"
            }
        })
    {
        return response(
            400,
            json!({"error":"Invalid tool arguments or unsupported agent scope"}),
        );
    }
    if let Some(agent) = params.get("agentId") {
        if op == "audit" || args.get("agentId").is_some_and(|v| v != agent) {
            return response(400, json!({"error":"unsupported or conflicting agentId"}));
        }
        args["agentId"] = agent.clone()
    }
    if let Some(agent) = owner {
        if let Err(error) = crate::scope::pin(op, &mut args, agent) {
            return response(400, json!({"error":error}));
        }
    }
    if op == "search" && args.get("limit").is_none() {
        args["limit"] = json!(10);
    }
    let op = if op == "patterns" {
        match args.get("review") {
            Some(Value::Bool(true)) => "generate-rules",
            None | Some(Value::Bool(false)) if args.get("agentId").is_none() => {
                args.as_object_mut().unwrap().remove("review");
                op
            }
            _ => {
                return response(
                    400,
                    json!({"error":"Use review: true for agent-scoped patterns"}),
                )
            }
        }
    } else if matches!(op, "checkpoint" | "lease") {
        let operation = args
            .as_object_mut()
            .unwrap()
            .remove("operation")
            .unwrap_or_default();
        match (op, operation.as_str()) {
            ("checkpoint", Some("create")) => "checkpoint-create",
            ("checkpoint", Some("resolve")) => "checkpoint-resolve",
            ("checkpoint", Some("list")) => "checkpoint-list",
            ("lease", Some("acquire")) => "lease-acquire",
            ("lease", Some("release")) => "lease-release",
            ("lease", Some("renew")) => "lease-renew",
            _ => return response(400, json!({"error":"invalid operation"})),
        }
    } else {
        op
    };
    if op.starts_with("sentinel-") {
        for key in ["config", "result"] {
            if let Some(text) = args[key].as_str() {
                let Ok(parsed) = serde_json::from_str(text) else {
                    return response(400, json!({"error":"invalid sentinel JSON"}));
                };
                args[key] = parsed;
            }
        }
    }
    if op == "diagnose" && args.get("categories").is_some_and(|v| !v.is_string()) {
        return response(
            400,
            json!({"error":"categories must be a comma-separated string"}),
        );
    }
    if op == "facet-query"
        && ["matchAll", "matchAny"]
            .iter()
            .any(|k| args.get(*k).is_some_and(|v| !v.is_string()))
    {
        return response(400, json!({"error":"facet filters must be CSV strings"}));
    }
    if op.starts_with("slot-") {
        if !crate::slots::enabled() || args.get("agentId").is_some() {
            return response(400, json!({"error":"Unsupported slot request"}));
        }
        if matches!(args["pinned"].as_str(), Some("true" | "false")) {
            args["pinned"] = json!(args["pinned"] == "true");
        }
    }
    let mut lessons = false;
    if op == "smart-search" {
        let include = args.as_object_mut().unwrap().remove("includeLessons");
        if include.as_ref().is_some_and(|v| !v.is_boolean()) {
            return response(400, json!({"error":"includeLessons must be a boolean"}));
        }
        // Lessons have a project but no agent or session owner.
        lessons = include == Some(Value::Bool(true))
            && args.get("agentId").is_none()
            && args.get("sessionId").is_none()
            && args.get("targetLayer").is_none_or(|v| v == "all");
        if let Some(csv) = args["expandIds"].as_str() {
            let ids = csv
                .split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .take(101)
                .map(Value::from)
                .collect();
            args["expandIds"] = Value::Array(ids);
        }
    }
    if op == "sessions" {
        if let Some(cursor) = args["cursor"].as_str() {
            if cursor.trim().is_empty() {
                args.as_object_mut().unwrap().remove("cursor");
            } else {
                args["cursor"] = json!(cursor.trim());
            }
        }
        if args["agentId"] == "*" {
            args.as_object_mut().unwrap().remove("agentId");
        }
        args["limit"] = json!(args
            .get("limit")
            .map_or(20, |v| v.as_u64().unwrap_or(0))
            .min(100));
    }
    if op == "file-context" && !args["files"].is_string() {
        return response(400, json!({"error":"files string is required"}));
    }
    let lesson_query = lessons.then(|| {
        let mut query =
            json!({"query":args["query"],"limit":args["limit"].as_u64().unwrap_or(10).min(10)});
        if let Some(project) = args.get("project") {
            query["project"] = project.clone();
        }
        query
    });
    let mut reply = call(client, op, args).await;
    if let Some(query) = lesson_query.filter(|_| reply["mode"] == "compact") {
        let result = Box::pin(crate::lessons::execute(
            client,
            store,
            "lesson-recall",
            &query,
        ))
        .await
        .unwrap_or_default();
        reply["lessons"] = Value::Array(
            result["lessons"]
                .as_array()
                .into_iter()
                .flatten()
                .map(compact_lesson)
                .collect(),
        );
    }
    if op == "session/by-commit" && reply["error"] == crate::sessions::MISSING {
        reply = json!({"commit":null,"sessions":[]})
    }
    if let Some(err) = reply["error"].as_str().filter(|e| {
        !((op == "lesson-delete" && *e == "lesson not found")
            || ((op == "verify"
                || op.starts_with("slot-")
                || op.starts_with("lease-")
                || op.starts_with("sketch-")
                || op.starts_with("sentinel-")
                || op.starts_with("action-")
                || op.starts_with("checkpoint-"))
                && *e != "storage unavailable"
                && reply["success"] == false))
    }) {
        return response(
            if err == "storage unavailable" {
                503
            } else {
                400
            },
            reply,
        );
    }
    let text = if op == "file-context" {
        reply["context"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("No history found.")
            .to_owned()
    } else {
        reply.to_string()
    };
    response(200, json!({"content":[{"type":"text","text":text}]}))
}

pub async fn http(client: &IIIClient, store: &crate::Store, op: &str, body: &Value) -> Value {
    let rpc = op == "mcp";
    let isolated = store.agent_id.is_some();
    let id = &body["id"];
    let error = |code: i32, message: &str| {
        response(
            200,
            json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}}),
        )
    };
    let (method, params) = if rpc {
        if body["jsonrpc"] != "2.0"
            || !body["method"].is_string()
            || body.as_object().is_some_and(|o| {
                o.keys()
                    .any(|k| !matches!(k.as_str(), "id" | "jsonrpc" | "method" | "params"))
            })
        {
            return error(-32600, "Invalid request");
        }
        if body.get("id").is_none() {
            return response(202, Value::Null);
        }
        (body["method"].as_str().unwrap(), &body["params"])
    } else {
        (
            match op {
                "mcp/prompts" => "prompts/list",
                "mcp/prompts/get" => "prompts/get",
                "mcp/tools" => "tools/list",
                "mcp/call" => "tools/call",
                "mcp/resources" => "resources/list",
                "mcp/resources/read" => "resources/read",
                _ => return response(404, json!({"error":"unknown endpoint"})),
            },
            body,
        )
    };
    let reply = match method {
        "initialize" => {
            let version = params["protocolVersion"]
                .as_str()
                .filter(|v| matches!(*v, "2026-07-28" | "2025-03-26" | "2025-06-18"))
                .unwrap_or("2025-11-25");
            response(
                200,
                json!({"protocolVersion":version,"capabilities":{"tools":{},"resources":{},"prompts":{}},"serverInfo":{"name":"agentmemory","version":env!("CARGO_PKG_VERSION")}}),
            )
        }
        "ping" => response(200, json!({})),
        "prompts/list" if isolated => response(200, json!({"prompts":[]})),
        "prompts/get" if isolated => response(400, json!({"error":"Unknown prompt"})),
        "prompts/list" => response(200, crate::prompts::list()),
        // Keep large prompt and resource futures out of ordinary tool calls.
        "prompts/get" => match Box::pin(crate::prompts::get(client, params, store)).await {
            Ok(value) => response(200, value),
            Err(message) => response(
                if message == "storage unavailable" {
                    503
                } else {
                    400
                },
                json!({"error":message}),
            ),
        },
        "tools/list" => response(200, tools(isolated)),
        "tools/call" => {
            if rpc
                && (!TOOLS.iter().any(|t| params["name"] == t.0)
                    || params.get("arguments").is_some_and(|v| !v.is_object()))
            {
                return error(-32602, "Invalid or unknown tool request");
            }
            let outcome = invoke(client, params, store).await;
            if rpc && outcome["status_code"] == 400 {
                let message = outcome["body"]["error"]
                    .as_str()
                    .unwrap_or("Invalid arguments");
                response(
                    200,
                    json!({"isError":true,"content":[{"type":"text","text":message}]}),
                )
            } else {
                outcome
            }
        }
        "resources/list" => response(200, resources(rpc, false, isolated)),
        "resources/templates/list" => response(200, resources(true, true, isolated)),
        "resources/read" => Box::pin(read(client, store, params)).await,
        _ => return error(-32601, "Method not found"),
    };
    if !rpc {
        return reply;
    }
    if reply["status_code"] != 200 {
        return error(
            if reply["status_code"] == 503 {
                -32603
            } else if reply["status_code"] == 404 {
                -32002
            } else {
                -32602
            },
            reply["body"]["error"]
                .as_str()
                .unwrap_or("Invalid arguments"),
        );
    }
    response(200, json!({"jsonrpc":"2.0","id":id,"result":reply["body"]}))
}
