use crate::{memory, Store};
use iii_sdk::IIIClient;
use serde_json::{json, Value};
use std::env;

pub fn owner() -> Result<Option<String>, &'static str> {
    match env::var("AGENTMEMORY_AGENT_SCOPE") {
        Err(env::VarError::NotPresent) => return Ok(None),
        Ok(mode) if mode == "shared" => return Ok(None),
        Ok(mode) if mode == "isolated" => (),
        _ => return Err("AGENTMEMORY_AGENT_SCOPE must be shared or isolated"),
    }
    let id = env::var("AGENT_ID").unwrap_or_default();
    let id = id.trim();
    if id.is_empty() || id == "*" || id.len() > 128 || id.bytes().any(|b| b.is_ascii_control()) {
        return Err("Isolated mode requires a single AGENT_ID (1 to 128 bytes)");
    }
    Ok(Some(id.to_owned()))
}

// Only operations whose reads and writes already honor agentId belong here.
pub fn scoped(op: &str) -> bool {
    matches!(
        op,
        "remember"
            | "search"
            | "smart-search"
            | "forget"
            | "memories"
            | "memory-by-id"
            | "session/start"
            | "session/end"
            | "session/commit"
            | "session/by-commit"
            | "sessions"
            | "commits"
            | "observe"
            | "observations"
            | "observations/locate"
            | "timeline"
            | "context"
            | "enrich"
            | "summarize"
    )
}

pub fn pin(op: &str, args: &mut Value, owner: &str) -> Result<(), &'static str> {
    if !scoped(op) || !args.is_object() || args.get("agentId").is_some_and(|v| v != owner) {
        return Err("Unsupported operation or conflicting agentId in isolated mode");
    }
    if args.get("agentId").is_none() {
        args["agentId"] = json!(owner);
    }
    Ok(())
}

// Keep the check at the iii function boundary for REST, MCP and direct invocations.
pub async fn execute(
    client: &IIIClient,
    store: &Store,
    op: &str,
    mut args: Value,
) -> memory::Reply {
    if let Some(owner) = &store.agent_id {
        if op == "status" && args.as_object().is_some_and(|o| o.is_empty()) {
            let history = store.sessions.read().await;
            let sessions = history
                .sessions
                .values()
                .filter(|r| r["agentId"] == *owner)
                .count();
            let observations = history
                .observations()
                .filter(|r| r["agentId"] == *owner)
                .count();
            drop(history);
            let index = store.memories.read().await;
            let memories = index
                .rows
                .values()
                .filter(|r| r.get("sessionId").is_none() && r["agentId"] == *owner)
                .count();
            return Ok(
                json!({"status":"ok","sessions":sessions,"memories":memories,"observations":observations}),
            );
        }
        pin(op, &mut args, owner)?;
    }
    memory::execute(client, store, op, args).await
}
