use crate::{response, Store};
use iii_sdk::{
    channel::{ChannelWriter, StreamChannelRef},
    IIIClient,
};
use serde_json::{json, Value};
use std::{
    env,
    sync::{Arc, LazyLock},
    time::Duration,
};
use tokio::sync::{watch, Semaphore};
use tokio::time::{sleep, timeout};

static UPDATES: LazyLock<watch::Sender<()>> = LazyLock::new(|| watch::channel(()).0);
static LIMIT: Semaphore = Semaphore::const_new(32);

// Only the explicitly configured, data-free shell is public. The browser sends
// the bearer separately, just as it would for a remote Node viewer.
pub fn page(params: &Value) -> Option<Value> {
    let path = std::path::PathBuf::from(env::var_os("AGENTMEMORY_NATIVE_VIEWER_HTML")?);
    if params["asset"] == "icon" {
        let body = std::fs::read_to_string(path.with_file_name("favicon.svg")).ok()?;
        return Some(
            json!({"status_code":200,"body":body,"headers":{"Content-Type":"image/svg+xml","Content-Security-Policy":"default-src 'none'; sandbox"}}),
        );
    }
    let html = std::fs::read_to_string(path).ok()?;
    if !html.contains("__AGENTMEMORY_VIEWER_NONCE__") {
        return None;
    }
    let nonce = uuid::Uuid::new_v4().simple().to_string();
    let body = html
        .replace("/favicon.svg", "?asset=icon")
        .replace("__AGENTMEMORY_VIEWER_NONCE__", &nonce)
        .replace("__AGENTMEMORY_VERSION__", env!("CARGO_PKG_VERSION"));
    let csp = format!("default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; script-src 'nonce-{nonce}'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self'; font-src 'self'");
    Some(
        json!({"status_code":200,"body":body,"headers":{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store","Content-Security-Policy":csp}}),
    )
}

pub fn changed() {
    if let Some(tx) = LazyLock::get(&UPDATES) {
        let _ = tx.send(());
    }
}

pub async fn subscribe(client: &IIIClient, store: &Arc<Store>, req: &Value) -> Value {
    let Ok(channel) = serde_json::from_value::<StreamChannelRef>(req["response"].clone()) else {
        return response(503, json!({"error":"stream unavailable"}));
    };
    let Ok(permit) = LIMIT.try_acquire() else {
        return response(503, json!({"error":"viewer subscriber limit"}));
    };
    let writer = ChannelWriter::new(&env::var("III_ENGINE_URL").unwrap_or_default(), &channel);
    let mut updates = UPDATES.subscribe();
    let start = async {
        writer
            .send_message(r#"{"type":"set_status","status_code":200}"#)
            .await?;
        writer.send_message(r#"{"type":"set_headers","headers":{"content-type":"text/event-stream","cache-control":"no-store","x-accel-buffering":"no"}}"#).await?;
        writer.write(b": connected\n\n").await
    };
    if !matches!(timeout(Duration::from_secs(3), start).await, Ok(Ok(()))) {
        return response(503, json!({"error":"viewer connection failed"}));
    }
    let (c, state) = (client.clone(), store.clone());
    tokio::spawn(async move {
        let _permit = permit;
        loop {
            updates.borrow_and_update();
            let Ok(data) = crate::diagnostics::execute(&c, &state, "counts", &json!({})).await
            else {
                break;
            };
            let id = uuid::Uuid::new_v4();
            let event = json!({"id":id.to_string(),"type":"counts.changed","data":data});
            let mut frame = format!("id: {id}\nevent: counts.changed\ndata: {event}\n\n");
            loop {
                if !matches!(
                    timeout(Duration::from_secs(3), writer.write(frame.as_bytes())).await,
                    Ok(Ok(()))
                ) {
                    return;
                }
                tokio::select! {
                    _ = updates.changed() => break,
                    _ = sleep(Duration::from_secs(15)) => frame = ": ping\n\n".into(),
                }
            }
            // Coalesce write bursts. No timers run without a subscriber.
            sleep(Duration::from_millis(200)).await;
        }
        let _ = writer.close().await;
    });
    Value::Null
}
