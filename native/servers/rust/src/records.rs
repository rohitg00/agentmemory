use crate::{
    memory::{nonempty, Reply},
    stored_rows,
};
use chrono::{DateTime, SecondsFormat, Utc};
use iii_sdk::{protocol::TriggerRequest, IIIClient};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use tokio::sync::{Mutex, MutexGuard, OnceCell};
use uuid::Uuid;

pub struct Table {
    scope: &'static str,
    rows: OnceCell<Mutex<Rows>>,
}

pub struct Rows {
    scope: &'static str,
    pub data: BTreeMap<String, Value>,
}

pub fn fields(args: &Value, allowed: &[&str]) -> Result<(), &'static str> {
    if args
        .as_object()
        .is_none_or(|o| o.keys().any(|key| !allowed.contains(&key.as_str())))
    {
        Err("unsupported argument")
    } else {
        Ok(())
    }
}

pub fn strings(args: &Value, names: &[&str]) -> Result<(), &'static str> {
    for name in names {
        if args.get(*name).is_some()
            && nonempty(args, name).is_none_or(|s| s.len() > 4096 || s.contains(char::is_control))
        {
            return Err("invalid string argument");
        }
    }
    Ok(())
}

pub fn id(prefix: &str) -> String {
    format!(
        "{prefix}_{}_{}",
        Utc::now().timestamp_millis(),
        Uuid::new_v4().simple()
    )
}

pub fn iso(ts: DateTime<Utc>) -> String {
    ts.to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub fn expires(now: DateTime<Utc>, ms: &Value) -> Reply {
    let delta = ms
        .as_i64()
        .filter(|n| *n > 0)
        .ok_or("positive integer TTL required")?;
    let expiry = now
        .timestamp_millis()
        .checked_add(delta)
        .and_then(DateTime::from_timestamp_millis)
        .ok_or("invalid expiry")?;
    Ok(json!(iso(expiry)))
}

pub fn active(row: &Value, now: i64) -> bool {
    row.get("expiresAt").is_none_or(|v| {
        v.as_str()
            .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
            .is_some_and(|ts| ts.timestamp_millis() > now)
    })
}

impl Table {
    pub fn new(scope: &'static str) -> Self {
        Self {
            scope,
            rows: OnceCell::new(),
        }
    }

    pub async fn lock(&self, c: &IIIClient) -> Result<MutexGuard<'_, Rows>, &'static str> {
        let rows = self
            .rows
            .get_or_try_init(|| async {
                let scope = self.scope;
                let mut data = BTreeMap::new();
                for row in stored_rows(c, scope, "id")
                    .await
                    .map_err(|_| "storage unavailable")?
                {
                    data.insert(
                        nonempty(&row, "id")
                            .ok_or("invalid stored record")?
                            .to_owned(),
                        row,
                    );
                }
                Ok::<_, &'static str>(Mutex::new(Rows { scope, data }))
            })
            .await?;
        Ok(rows.lock().await)
    }
}

impl Rows {
    pub async fn set(&mut self, c: &IIIClient, row: Value) -> Result<(), &'static str> {
        let key = nonempty(&row, "id").ok_or("invalid record")?;
        c.trigger(TriggerRequest::new(
            "state::set",
            json!({"scope":self.scope,"key":key,"value":row}),
        ))
        .await
        .map_err(|_| "storage unavailable")?;
        self.data.insert(key.to_owned(), row);
        Ok(())
    }

    pub async fn remove(&mut self, c: &IIIClient, key: &str) -> Result<(), &'static str> {
        c.trigger(TriggerRequest::new(
            "state::delete",
            json!({"scope":self.scope,"key":key}),
        ))
        .await
        .map_err(|_| "storage unavailable")?;
        self.data.remove(key);
        Ok(())
    }
}
