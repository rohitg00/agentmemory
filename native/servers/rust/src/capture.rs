use crate::{
    memory::{nonempty, page_number, Reply},
    records::{fields, strings},
    Store,
};
use iii_sdk::IIIClient;
use serde_json::{json, Value};

pub(crate) async fn prepare(
    c: &IIIClient,
    store: &Store,
    session: &Value,
    args: &Value,
    row: &Value,
    event: &str,
) -> Result<(), &'static str> {
    let mut data = json!({});
    if let Some(name) = nonempty(&args["data"], "tool_name") {
        data["tool_name"] = json!(name);
        if let Some(path) = row["files"][0].as_str() {
            data["tool_input"] = json!({"file_path":path});
        }
    }
    let mut payload = json!({"hookType":args["hookType"],"eventId":event,"sessionId":session["id"],"project":session["project"],"cwd":session["cwd"],"timestamp":row["timestamp"],"data":data});
    for k in ["agentId", "repositoryId"] {
        if let Some(value) = session.get(k) {
            payload[k] = value.clone();
        }
    }
    let mut queue = store.inbox.lock(c).await?;
    if let Some(prior) = queue.data.get(event) {
        if prior["payload"] != payload || prior["startedAt"] != session["startedAt"] {
            return Err(crate::sessions::CONFLICT);
        }
        return Ok(());
    }
    if queue.data.len() >= 500 {
        return Err("storage unavailable");
    }
    queue
        .set(
            c,
            json!({"id":event,"startedAt":session["startedAt"],"payload":payload}),
        )
        .await
}

pub async fn execute(c: &IIIClient, store: &Store, op: &str, args: &Value) -> Reply {
    let compression = op.starts_with("compression");
    let inspect = matches!(op, "compression" | "capture");
    match op {
        "capture" => {
            fields(args, &["status", "limit"])?;
            if args.get("status").is_some()
                && !matches!(
                    nonempty(args, "status"),
                    Some("pending" | "retrying" | "dead")
                )
            {
                return Err("invalid status");
            }
        }
        "capture/retry" => {
            fields(args, &["eventId", "all"])?;
            if (args["all"] == true) == nonempty(args, "eventId").is_some() {
                return Err("pass eventId or all: true");
            }
        }
        "capture/drain" => fields(args, &[])?,
        _ => {
            fields(
                args,
                &["sessionId", "project", "agentId", "limit", "cursor"],
            )?;
            strings(args, &["sessionId", "project", "agentId"])?;
            if args.get("sessionId").is_none() && args.get("project").is_none() {
                return Err("specify sessionId or project");
            }
        }
    }
    let limit = page_number(args, "limit", if compression { 10 } else { 500 })?;
    if limit == 0 || limit > if compression { 100 } else { 500 } {
        return Err("invalid limit");
    }
    // Never keep the inbox lock while replaying an event. The write path
    // verifies the session generation again under its own exclusive lock.
    let queue = store.inbox.lock(c).await?;
    let total = queue.data.len();
    let mut pending = Vec::new();
    let mut more = false;
    let mut matched = 0;
    // A successful retry removes its receipt. Resume by sorted ID, not by lookup.
    let after = args.get("cursor").map(|v| v.as_str().unwrap_or_default());
    if after.is_some_and(|s| {
        !(8..=128).contains(&s.len())
            || !s
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_:.-".contains(&b))
    }) {
        return Err("invalid cursor");
    }
    for (key, receipt) in &queue.data {
        if ["sessionId", "project", "agentId"]
            .iter()
            .any(|k| nonempty(args, k).is_some_and(|s| receipt["payload"][k] != s))
            || nonempty(args, "eventId").is_some_and(|s| s != key)
            || nonempty(args, "status").is_some_and(|s| s != "pending")
        {
            continue;
        }
        if after.is_some_and(|cursor| key.as_str() <= cursor) {
            continue;
        }
        matched += 1;
        if pending.len() == limit {
            more = true;
            continue;
        }
        pending.push(receipt.clone());
    }
    drop(queue);
    let mut items = Vec::new();
    let mut recovered = 0;
    let mut duplicates = 0;
    let mut failed = 0;
    for receipt in &pending {
        let key = nonempty(receipt, "id").ok_or("invalid receipt")?;
        let payload = &receipt["payload"];
        let mut item = json!({"sessionId":payload["sessionId"],"observationId":format!("obs_{key}"),"eventId":key,"status":"pending","attempts":1,"retryable":true,"truncated":false,"inFlight":false});
        if !inspect {
            match crate::sessions::retry(c, store, receipt).await {
                Ok(result) => {
                    if result["status"] == "duplicate" {
                        duplicates += 1;
                    } else {
                        recovered += 1;
                    }
                    item["outcome"] = json!("recovered");
                }
                Err(_) => {
                    failed += 1;
                    item["outcome"] = json!("failed");
                }
            }
        }
        items.push(item);
    }
    let attempts = pending.len();
    if compression {
        let history = store.sessions.read().await;
        let mut count = 0;
        let mut observations = 0;
        for session in history.sessions() {
            if ["sessionId", "project", "agentId"].iter().any(|k| {
                nonempty(args, k)
                    .is_some_and(|s| session[if *k == "sessionId" { "id" } else { k }] != s)
            }) {
                continue;
            }
            count += 1;
            observations += session["observationCount"].as_u64().unwrap_or_default();
        }
        let outstanding = if inspect { attempts } else { failed };
        let mut reply = json!({"success":failed==0,"items":items,"dryRun":inspect,"scannedSessions":count,"scannedObservations":observations+outstanding as u64,"attempted":if inspect{0}else{attempts},"recovered":recovered+duplicates,"failed":failed});
        if more {
            reply["nextCursor"] = pending.last().unwrap()["id"].clone();
        }
        return Ok(reply);
    }
    if inspect {
        let history = store.sessions.read().await;
        return Ok(
            json!({"capture":{"mode":"metadata","inbox":{"pending":total,"dead":0,"retrying":0,"lastError":null,"nextAttemptAt":null,"oldestAcceptedAt":null},"sinceStart":{"accepted":history.accepted,"completed":history.accepted,"duplicates":history.duplicates,"recovered":history.recovered},"spool":[]},"total":matched,"items":items}),
        );
    }
    if op == "capture/drain" {
        return Ok(
            json!({"claimed":attempts,"delivered":recovered,"duplicates":duplicates,"remaining":store.inbox.lock(c).await?.data.len(),"rejected":failed,"expired":0,"corrupt":0,"unreadable":0}),
        );
    }
    Ok(json!({"matched":attempts,"recovered":recovered+duplicates,"dead":0,"waiting":failed}))
}
