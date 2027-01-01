use crate::{
    actions::{linked_ids, unblocked},
    memory::{log_audit, nonempty, Reply},
    records::{fields, id, iso, strings, Rows},
    Store,
};
use chrono::{DateTime, Utc};
use iii_sdk::{protocol::TriggerRequest, IIIClient};
use serde_json::{json, Value};
use std::time::Duration;

// Both native servers support timestamps representable as signed nanoseconds.
fn after(start: i64, duration: &Value) -> Result<i64, &'static str> {
    let ms = duration
        .as_f64()
        .filter(|d| *d > 0.0)
        .ok_or("positive duration required")?;
    start
        .checked_add(ms.ceil() as i64)
        .filter(|end| *end <= i64::MAX / 1_000_000)
        .ok_or("invalid timer")
}

fn pattern(config: &Value) -> Result<regex::Regex, &'static str> {
    let expr = config["pattern"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 256)
        .ok_or("pattern required (256 bytes max)")?;
    regex::RegexBuilder::new(expr)
        .case_insensitive(true)
        .size_limit(256 * 1024)
        .build()
        .map_err(|_| "unsupported or invalid pattern")
}

fn conditional(row: &Value) -> bool {
    matches!(row["type"].as_str(), Some("pattern" | "threshold"))
}

fn valid_threshold(config: &Value) -> bool {
    nonempty(config, "metric").is_some_and(|id| id.len() <= 256 && !id.contains(char::is_control))
        && matches!(config["operator"].as_str(), Some("gt" | "lt" | "eq"))
        && config["value"].is_number()
}

async fn evaluate(
    c: &IIIClient,
    store: &Store,
    row: &Value,
) -> Result<Option<Value>, &'static str> {
    let cfg = &row["config"];
    if row["type"] == "threshold" && valid_threshold(cfg) {
        let metric = c
            .trigger(TriggerRequest::new(
                "state::get",
                json!({"scope":"mem:metrics","key":cfg["metric"]}),
            ))
            .await
            .map_err(|_| "metrics unavailable")?;
        let Some(current) = metric["totalCalls"].as_u64() else {
            return Ok(None);
        };
        let value = cfg["value"].as_f64().ok_or("invalid threshold")?;
        let matched = match cfg["operator"].as_str() {
            Some("gt") => current as f64 > value,
            Some("lt") => (current as f64) < value,
            _ => current as f64 == value,
        };
        if matched {
            return Ok(Some(
                json!({"reason":"threshold_crossed","metric":cfg["metric"],"operator":cfg["operator"],"threshold":cfg["value"],"currentValue":current}),
            ));
        }
    } else if row["type"] == "pattern" {
        let (Ok(re), Ok(since)) = (pattern(cfg), millis(&row["createdAt"])) else {
            return Ok(None);
        };
        let history = store.sessions.read().await;
        let found = history
            .observations()
            .filter_map(|obs| {
                let at = millis(&obs["timestamp"]).ok()?;
                let title = obs["title"].as_str()?;
                let id = obs["id"].as_str()?;
                (at >= since && title.len() <= 4096 && re.is_match(title))
                    .then_some((at, id, title))
            })
            .min();
        if let Some((_, id, title)) = found {
            return Ok(Some(
                json!({"reason":"pattern_matched","pattern":cfg["pattern"],"matchedObservationId":id,"matchedTitle":title}),
            ));
        }
    }
    Ok(None)
}

fn create(actions: &Rows, args: &Value, now: DateTime<Utc>) -> Reply {
    let name = nonempty(args, "name").ok_or("name required")?;
    let kind = nonempty(args, "type").ok_or("type required")?;
    let config = args.get("config").cloned().unwrap_or_else(|| json!({}));
    if !config.is_object() {
        return Err("config must be an object");
    }
    match kind {
        "timer" => {
            after(now.timestamp_millis(), &config["durationMs"])?;
        }
        "webhook" => {
            nonempty(&config, "path").ok_or("webhook path required")?;
        }
        "pattern" => {
            pattern(&config)?;
        }
        "threshold" if valid_threshold(&config) => (),
        "custom" | "approval" => (),
        _ => return Err("unsupported sentinel type"),
    }
    let links = linked_ids(actions, args)?;
    let mut row = json!({"id":id("snl"),"status":"watching","name":name,"type":kind,"createdAt":iso(now),"config":config,"linkedActionIds":links});
    if let Some(ttl) = args.get("expiresInMs").filter(|v| v.as_f64() != Some(0.0)) {
        let expiry = after(now.timestamp_millis(), ttl)?;
        row["expiresAt"] = json!(iso(
            DateTime::from_timestamp_millis(expiry).ok_or("invalid expiry")?
        ));
    }
    Ok(row)
}

fn millis(value: &Value) -> Result<i64, &'static str> {
    value
        .as_str()
        .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
        .map(|d| d.timestamp_millis())
        .ok_or("invalid sentinel timestamp")
}

// Compare original deadlines so a cold restart cannot reverse the outcome.
// Expiration wins a tie.
fn deadline(row: &Value) -> Result<(i64, &'static str), &'static str> {
    let expiry = row
        .get("expiresAt")
        .map(millis)
        .transpose()?
        .unwrap_or(i64::MAX);
    if row["type"] == "timer" {
        let timer = after(millis(&row["createdAt"])?, &row["config"]["durationMs"])?;
        if timer < expiry {
            return Ok((timer, "triggered"));
        }
    }
    Ok((expiry, "expired"))
}

// Compute the next wake under the same lock as the durable transitions. The
// notification retains a permit across the interval between unlock and wait.
pub async fn run(c: &IIIClient, store: &Store) {
    loop {
        let wake = async {
            let mut rows = store.sentinels.lock(c).await?;
            sweep(c, &mut rows, Utc::now(), true, None).await
        }
        .await;
        let delay = match wake {
            Ok((_, i64::MAX)) => {
                store.sentinel_changed.notified().await;
                continue;
            }
            Ok((_, at)) => Duration::from_millis(
                at.saturating_sub(Utc::now().timestamp_millis())
                    .clamp(0, 86_400_000) as u64,
            ),
            Err(_) => Duration::from_secs(30),
        };
        tokio::select! {
            _ = tokio::time::sleep(delay) => {}
            _ = store.sentinel_changed.notified() => {}
        }
    }
}

pub async fn refresh(c: &IIIClient, table: &mut Rows, now: DateTime<Utc>) -> Reply {
    Ok(sweep(c, table, now, false, None).await?.0)
}

pub async fn check(c: &IIIClient, store: &Store, table: &mut Rows, now: DateTime<Utc>) -> Reply {
    Ok(sweep(c, table, now, false, Some(store)).await?.0)
}

async fn sweep(
    c: &IIIClient,
    table: &mut Rows,
    now: DateTime<Utc>,
    timers_only: bool,
    check: Option<&Store>,
) -> Result<(Value, i64), &'static str> {
    let mut checked = 0;
    let mut probes = 0;
    let mut next = i64::MAX;
    let mut updates = Vec::new();
    let mut triggered = Vec::new();
    for row in table.data.values().filter(|r| r["status"] == "watching") {
        if timers_only && row["type"] != "timer" {
            continue;
        }
        checked += 1;
        let Ok((at, status)) = deadline(row) else {
            continue;
        };
        if row["type"] == "timer" && !row["linkedActionIds"].is_array() {
            continue;
        }
        let result = if at > now.timestamp_millis() {
            next = next.min(at);
            let Some(store) = check.filter(|_| conditional(row)) else {
                continue;
            };
            probes += 1;
            if probes > 32 {
                return Err("too many active pattern or threshold sentinels");
            }
            let Some(result) = evaluate(c, store, row).await? else {
                continue;
            };
            Some(result)
        } else if status == "triggered" {
            Some(json!({"reason":"timer_elapsed","durationMs":row["config"]["durationMs"]}))
        } else {
            None
        };
        let mut changed = row.clone();
        changed["triggeredAt"] = json!(iso(now));
        changed["status"] = json!(if result.is_some() {
            "triggered"
        } else {
            "expired"
        });
        if let Some(result) = result {
            changed["result"] = result;
            triggered.push(row["id"].clone());
        }
        updates.push(changed);
    }
    for row in updates {
        let key = nonempty(&row, "id").ok_or("invalid sentinel")?.to_owned();
        table.set(c, row).await?;
        log_audit(c, "sentinel_trigger", &key).await;
    }
    Ok((
        json!({"success":true,"checkedCount":checked,"triggered":triggered}),
        next,
    ))
}

pub async fn execute(
    c: &IIIClient,
    actions: &Rows,
    checks: &Rows,
    table: &mut Rows,
    op: &str,
    args: &Value,
    now: DateTime<Utc>,
) -> Reply {
    fields(
        args,
        match op {
            "sentinel-create" => &["name", "type", "config", "linkedActionIds", "expiresInMs"],
            "sentinel-trigger" => &["sentinelId", "result"],
            "sentinel-list" => &["status", "type"],
            "sentinel-cancel" => &["sentinelId"],
            _ => return Err("unknown sentinel operation"),
        },
    )?;
    strings(args, &["type", "status", "name", "sentinelId"])?;
    refresh(c, table, now).await?;
    if op == "sentinel-list" {
        let mut rows = table
            .data
            .values()
            .filter(|r| {
                ["status", "type"]
                    .iter()
                    .all(|k| args.get(*k).is_none_or(|v| r[*k] == *v))
            })
            .collect::<Vec<_>>();
        rows.sort_unstable_by_key(|r| {
            std::cmp::Reverse((r["createdAt"].as_str(), r["id"].as_str()))
        });
        return Ok(json!({"success":true,"sentinels":rows}));
    }
    let mut count = None;
    let row = if op == "sentinel-create" {
        if conditional(args)
            && table
                .data
                .values()
                .filter(|row| row["status"] == "watching" && conditional(row))
                .count()
                >= 32
        {
            return Err("too many active pattern or threshold sentinels");
        }
        create(actions, args, now)?
    } else {
        let key = nonempty(args, "sentinelId").ok_or("sentinelId required")?;
        let Some(mut row) = table.data.get(key).cloned() else {
            return Ok(json!({"success":false,"error":"sentinel not found"}));
        };
        if row["status"] != "watching" {
            return Ok(json!({"success":false,"error":"sentinel is not watching"}));
        }
        if op == "sentinel-cancel" {
            row["status"] = json!("cancelled");
        } else {
            row["status"] = json!("triggered");
            row["triggeredAt"] = json!(iso(now));
            if let Some(result) = args.get("result") {
                row["result"] = result.clone();
            }
            count = Some(unblocked(
                &row,
                actions,
                checks,
                table,
                now.timestamp_millis(),
            ));
        }
        row
    };
    table.set(c, row.clone()).await?;
    let event = if op == "sentinel-create" {
        "sentinel_create"
    } else {
        "sentinel_trigger"
    };
    log_audit(c, event, nonempty(&row, "id").ok_or("invalid sentinel id")?).await;
    let mut reply = json!({"success":true,"sentinel":row});
    if let Some(n) = count {
        reply["unblockedCount"] = json!(n);
    }
    Ok(reply)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn restart_preserves_timer_order_and_expiry_ties() {
        let mut timer = json!({"type":"timer","config":{"durationMs":5},"createdAt":"1970-01-01T00:00:00.000Z","expiresAt":"1970-01-01T00:00:00.005Z"});
        assert_eq!(deadline(&timer).unwrap(), (5, "expired"));
        timer["config"]["durationMs"] = json!(4);
        assert_eq!(deadline(&timer).unwrap(), (4, "triggered"));
        timer["config"]["durationMs"] = json!(4.2);
        assert_eq!(deadline(&timer).unwrap(), (5, "expired"));
        timer["config"]["durationMs"] = json!(0);
        assert!(deadline(&timer).is_err());
        timer["type"] = json!("approval");
        assert_eq!(deadline(&timer).unwrap(), (5, "expired"));
    }
}
