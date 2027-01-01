use crate::{
    actions::{linked_ids, unblocked},
    memory::{log_audit, nonempty, Reply},
    records::{expires, fields, id, iso, strings, Rows},
};
use chrono::{DateTime, Utc};
use iii_sdk::IIIClient;
use serde_json::{json, Value};

fn create(actions: &Rows, args: &Value, now: DateTime<Utc>) -> Reply {
    let name = nonempty(args, "name").ok_or("name required")?;
    let kind = nonempty(args, "type").ok_or("type required")?;
    let config = args.get("config").cloned().unwrap_or_else(|| json!({}));
    if !config.is_object() {
        return Err("config must be an object");
    }
    match kind {
        "timer" => {
            expires(now, &config["durationMs"])?;
        }
        "webhook" => {
            nonempty(&config, "path").ok_or("webhook path required")?;
        }
        "custom" | "approval" => (),
        _ => return Err("unsupported sentinel type"),
    }
    let links = linked_ids(actions, args)?;
    let mut row = json!({"id":id("snl"),"status":"watching","name":name,"type":kind,"createdAt":iso(now),"config":config,"linkedActionIds":links});
    if let Some(ttl) = args.get("expiresInMs").filter(|v| **v != 0) {
        row["expiresAt"] = expires(now, ttl)?;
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
fn due(row: &Value, now: i64) -> Result<Option<&'static str>, &'static str> {
    let expiry = row
        .get("expiresAt")
        .map(millis)
        .transpose()?
        .unwrap_or(i64::MAX);
    let timer = if row["type"] == "timer" {
        let ms = row["config"]["durationMs"]
            .as_i64()
            .filter(|n| *n > 0)
            .ok_or("invalid duration")?;
        millis(&row["createdAt"])?
            .checked_add(ms)
            .ok_or("invalid timer")?
    } else {
        i64::MAX
    };
    Ok(if expiry <= timer && expiry <= now {
        Some("expired")
    } else if timer <= now {
        Some("triggered")
    } else {
        None
    })
}

pub async fn refresh(c: &IIIClient, table: &mut Rows, now: DateTime<Utc>) -> Reply {
    let mut checked = 0;
    let mut updates = Vec::new();
    let mut triggered = Vec::new();
    for row in table.data.values().filter(|r| r["status"] == "watching") {
        checked += 1;
        if let Some(status) = due(row, now.timestamp_millis())? {
            let mut changed = row.clone();
            changed["status"] = json!(status);
            changed["triggeredAt"] = json!(iso(now));
            if status == "triggered" {
                changed["result"] =
                    json!({"reason":"timer_elapsed","durationMs":row["config"]["durationMs"]});
                triggered.push(row["id"].clone());
            }
            updates.push(changed);
        }
    }
    for row in updates {
        let key = nonempty(&row, "id").ok_or("invalid sentinel")?.to_owned();
        table.set(c, row).await?;
        log_audit(c, "sentinel_trigger", &key).await;
    }
    Ok(json!({"success":true,"checkedCount":checked,"triggered":triggered}))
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
            "sentinel-check" => &[],
            _ => return Err("unknown sentinel operation"),
        },
    )?;
    strings(args, &["type", "status", "name", "sentinelId"])?;
    let report = refresh(c, table, now).await?;
    if op == "sentinel-check" {
        return Ok(report);
    }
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
        assert_eq!(due(&timer, 4).unwrap(), None);
        assert_eq!(due(&timer, 20).unwrap(), Some("expired"));
        timer["config"]["durationMs"] = json!(4);
        assert_eq!(due(&timer, 20).unwrap(), Some("triggered"));
        timer["config"]["durationMs"] = json!(0);
        assert!(due(&timer, 20).is_err());
        timer["type"] = json!("approval");
        assert_eq!(due(&timer, 20).unwrap(), Some("expired"));
    }
}
