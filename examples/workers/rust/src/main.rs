use iii_sdk::{
    protocol::TriggerRequest, register_worker, Error, IIIClient, InitOptions, RegisterFunction,
};
use serde_json::{json, Value};
use std::env;

async fn read(client: &IIIClient, input: Value) -> Result<Value, Error> {
    let project = input["project"].as_str().unwrap_or_default().trim();
    let id = input["id"].as_str().unwrap_or_default().trim();
    if project.is_empty() || !id.starts_with("mem_") {
        return Ok(json!({"error": "project and memory id are required"}));
    }

    let request = json!({
        "project": project,
        "agentId": "handoff-demo",
        "targetLayer": "memory",
        "expandIds": [id],
    });
    let response = client
        .trigger(TriggerRequest::new("mem::smart-search", request))
        .await?;
    let results = response["results"]
        .as_array()
        .ok_or("missing search results")?;
    let Some(hit) = results.first() else {
        return Ok(json!({"found": false}));
    };
    let note = &hit["observation"];
    if hit["obsId"] != id || note["agentId"] != "handoff-demo" {
        return Err("unexpected memory".into());
    }
    let (decision, next) = note["narrative"]
        .as_str()
        .and_then(|text| text.split_once("\nNext step: "))
        .ok_or("invalid handoff note")?;
    Ok(json!({"found": true, "id": id, "decision": decision, "next": next}))
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let client = register_worker(
        &env::var("AGENTMEMORY_III_URL")?,
        InitOptions {
            namespace: Some(env::var("AGENTMEMORY_III_NAMESPACE")?),
            ..Default::default()
        },
    );
    let memory = client.clone();
    client.register_function(
        "example::handoff::read",
        RegisterFunction::new_async(move |input: Value| {
            let worker = memory.clone();
            async move { read(&worker, input).await }
        }),
    );
    tokio::signal::ctrl_c().await?;
    client.shutdown();
    Ok(())
}
