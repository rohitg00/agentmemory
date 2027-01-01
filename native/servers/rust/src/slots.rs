use crate::{
    memory::{log_audit, nonempty, page_number, Reply},
    stored_rows, Store,
};
use chrono::{SecondsFormat, Utc};
use iii_sdk::{protocol::TriggerRequest, Error, IIIClient};
use serde_json::{json, Value};
use std::{collections::BTreeMap, env};
use tokio::sync::RwLock;

pub const DISABLED: &str = "Memory slots not enabled";
const PROJECT: &str = "mem:native:slots";
const GLOBAL: &str = "mem:native:globalSlots";

pub fn enabled() -> bool {
    env::var("AGENTMEMORY_SLOTS").is_ok_and(|v| v == "true")
}

#[derive(Default)]
pub struct Slots {
    project: BTreeMap<String, Value>,
    global: BTreeMap<String, Value>,
}

fn now() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn label(args: &Value) -> Result<&str, &'static str> {
    nonempty(args, "label")
        .filter(|name| {
            name.len() <= 64
                && name.as_bytes()[0].is_ascii_lowercase()
                && name
                    .bytes()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_')
        })
        .ok_or("label required (lowercase, starts with letter, [a-z0-9_])")
}

fn create(args: &Value) -> Reply {
    let name = label(args)?;
    let scope = args
        .get("scope")
        .map_or(Some("project"), Value::as_str)
        .filter(|s| matches!(*s, "project" | "global"))
        .ok_or("invalid slot scope")?;
    let limit = page_number(args, "sizeLimit", 2000)?;
    if !(1..=20000).contains(&limit) {
        return Err("sizeLimit must be an integer between 1 and 20000");
    }
    let content = args
        .get("content")
        .map_or(Some(""), Value::as_str)
        .ok_or("content must be a string")?;
    if content.encode_utf16().count() > limit {
        return Err("content exceeds sizeLimit");
    }
    let description = args
        .get("description")
        .map_or(Some(""), Value::as_str)
        .ok_or("description must be a string")?;
    let pinned = args
        .get("pinned")
        .map_or(Some(true), Value::as_bool)
        .ok_or("pinned must be a boolean")?;
    let ts = now();
    Ok(
        json!({"label":name,"scope":scope,"sizeLimit":limit,"content":content,
        "description":description,"pinned":pinned,"readOnly":false,"createdAt":ts,"updatedAt":ts}),
    )
}

fn edit(slot: &Value, op: &str, args: &Value) -> Reply {
    let old = slot["content"].as_str().ok_or("invalid stored slot")?;
    let append = op == "slot-append";
    let text = if append {
        args["text"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("text required")?
    } else {
        args["content"]
            .as_str()
            .ok_or("content required (string)")?
    };
    let sep = if !old.is_empty() && !old.ends_with('\n') {
        "\n"
    } else {
        ""
    };
    let previous = old.encode_utf16().count();
    let size = text.encode_utf16().count() + if append { previous + sep.len() } else { 0 };
    if size as u64
        > slot["sizeLimit"]
            .as_u64()
            .ok_or("invalid stored sizeLimit")?
    {
        return Ok(
            json!({"success":false,"error":if append {"append would exceed sizeLimit"} else {"content exceeds sizeLimit"},
            "sizeLimit":slot["sizeLimit"],"currentSize":previous}),
        );
    }
    let mut updated = slot.clone();
    updated["content"] = if append {
        json!(format!("{old}{sep}{text}"))
    } else {
        json!(text)
    };
    updated["updatedAt"] = json!(now());
    Ok(json!({"success":true,"slot":updated,"size":size}))
}

async fn persist(c: &IIIClient, scope: &str, row: &Value) -> Result<(), Error> {
    c.trigger(TriggerRequest::new(
        "state::set",
        json!({"scope":scope,"key":row["label"],"value":row}),
    ))
    .await?;
    Ok(())
}

impl Slots {
    pub async fn load(c: &IIIClient) -> Result<Option<RwLock<Self>>, Error> {
        if !enabled() {
            return Ok(None);
        }
        let mut slots = Self::default();
        for (scope, kind, map) in [
            (GLOBAL, "global", &mut slots.global),
            (PROJECT, "project", &mut slots.project),
        ] {
            for row in stored_rows(c, scope, "label").await? {
                let key = label(&row)?;
                if row["scope"] != kind
                    || !row["content"].is_string()
                    || !row["sizeLimit"]
                        .as_u64()
                        .is_some_and(|n| (1..=20000).contains(&n))
                {
                    return Err("invalid stored slot".into());
                }
                map.insert(key.to_owned(), row);
            }
            for &(name, default_scope, limit, pinned, description) in DEFAULTS {
                if kind != default_scope || map.contains_key(name) {
                    continue;
                }
                let row = create(
                    &json!({"label":name,"scope":kind,"sizeLimit":limit,"pinned":pinned,"description":description}),
                )?;
                persist(c, scope, &row).await?;
                map.insert(name.to_owned(), row);
            }
        }
        Ok(Some(RwLock::new(slots)))
    }

    fn merged(&self) -> BTreeMap<&str, &Value> {
        self.global
            .iter()
            .chain(&self.project)
            .map(|(k, v)| (k.as_str(), v))
            .collect()
    }

    pub(crate) async fn reflect(
        &mut self,
        c: &IIIClient,
        name: &str,
        lines: &[String],
    ) -> Result<bool, &'static str> {
        let (map, scope) = if self.project.contains_key(name) {
            (&mut self.project, PROJECT)
        } else {
            (&mut self.global, GLOBAL)
        };
        let Some(slot) = map.get_mut(name) else {
            return Ok(false);
        };
        if slot["readOnly"] != false {
            return Ok(false);
        }
        let prior = slot["content"].as_str().ok_or("invalid slot")?;
        let mut next = if name == "session_patterns" {
            String::new()
        } else {
            prior.to_owned()
        };
        let max = slot["sizeLimit"].as_u64().ok_or("invalid slot")? as usize;
        for line in lines {
            if next.lines().any(|s| s == line) {
                continue;
            }
            if next.encode_utf16().count()
                + line.encode_utf16().count()
                + usize::from(!next.is_empty())
                > max
            {
                continue;
            }
            if !next.is_empty() && !next.ends_with('\n') {
                next.push('\n');
            }
            next.push_str(line);
        }
        if next.is_empty() || next == prior {
            return Ok(false);
        }
        let updated = edit(slot, "slot-replace", &json!({"content":next}))?;
        let row = updated.get("slot").ok_or("slot content too large")?;
        persist(c, scope, row)
            .await
            .map_err(|_| "storage unavailable")?;
        *slot = row.clone();
        Ok(true)
    }

    pub fn context(&self) -> String {
        let mut text = String::new();
        for (name, slot) in self.merged() {
            let Some(content) = nonempty(slot, "content").filter(|_| slot["pinned"] == true) else {
                continue;
            };
            if text.is_empty() {
                text.push_str("# agentmemory pinned slots\n");
            }
            let escaped = content
                .replace('&', "&amp;")
                .replace('<', "&lt;")
                .replace('>', "&gt;");
            text.push_str(&format!("\n## {name}\n{escaped}\n"));
        }
        text
    }
}

pub async fn execute(c: &IIIClient, store: &Store, op: &str, args: &Value) -> Reply {
    let slots = store.slots.as_ref().ok_or(DISABLED)?;
    let allowed: &[&str] = match op {
        "slot-list" => &[],
        "slot-get" | "slot-delete" => &["label"],
        "slot-create" => &[
            "label",
            "scope",
            "content",
            "description",
            "pinned",
            "sizeLimit",
        ],
        "slot-append" => &["label", "text"],
        "slot-replace" => &["label", "content"],
        _ => return Err("unsupported slot operation"),
    };
    crate::records::fields(args, allowed)?;
    if op == "slot-list" {
        let slots = slots.read().await;
        return Ok(
            json!({"success":true,"slots":slots.merged().into_values().collect::<Vec<_>>()}),
        );
    }
    let name = label(args)?;
    let mut slots = slots.write().await;
    let project = if op == "slot-create" {
        args["scope"] != "global"
    } else {
        slots.project.contains_key(name)
    };
    let (scope, map) = if project {
        (PROJECT, &mut slots.project)
    } else {
        (GLOBAL, &mut slots.global)
    };
    let result = if op == "slot-create" {
        let row = create(args)?;
        if map.contains_key(name) {
            return Err(if project {
                "slot already exists in project scope"
            } else {
                "slot already exists in global scope"
            });
        }
        json!({"success":true,"slot":row})
    } else {
        let slot = map.get(name).ok_or("slot not found")?;
        if op == "slot-get" {
            return Ok(json!({"success":true,"slot":slot,"scope":slot["scope"]}));
        }
        if slot["readOnly"] == true {
            return Err("slot is read-only");
        }
        if op == "slot-delete" {
            c.trigger(TriggerRequest::new(
                "state::delete",
                json!({"scope":scope,"key":name}),
            ))
            .await
            .map_err(|_| "storage unavailable")?;
            map.remove(name);
            json!({"success":true})
        } else {
            edit(slot, op, args)?
        }
    };
    if result["success"] == false {
        return Ok(result);
    }
    if let Some(row) = result.get("slot") {
        persist(c, scope, row)
            .await
            .map_err(|_| "storage unavailable")?;
        map.insert(name.to_string(), row.clone());
    }
    drop(slots);
    log_audit(c, &op.replace('-', "_"), name).await;
    Ok(result)
}

const DEFAULTS: &[(&str,&str,usize,bool,&str)] = &[
    ("persona","global",1000,true,"How the agent should see itself: role, tone, behavioural guidelines."),
    ("user_preferences","global",2000,true,"Coding style, tool preferences, naming conventions, and other habits the user wants preserved across sessions."),
    ("tool_guidelines","global",1500,true,"Rules the agent should follow when picking or sequencing tools (e.g. prefer X over Y, never run Z without confirmation)."),
    ("project_context","project",3000,true,"Architecture decisions, codebase conventions, build/test commands, and cross-cutting constraints for the current project."),
    ("guidance","project",1500,true,"Active advice for the next session: what to focus on, what to avoid, open risks."),
    ("pending_items","project",2000,true,"Unfinished work, explicit TODOs, and promises made but not yet delivered."),
    ("session_patterns","project",1500,false,"Recurring behaviours and common struggles observed across recent sessions."),
    ("self_notes","project",1500,false,"Free-form notes the agent keeps for itself: hypotheses, dead ends, things to revisit."),
];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn size_and_shadowing() {
        let slot = create(&json!({"label":"note","content":"a","sizeLimit":4})).unwrap();
        let after = edit(&slot, "slot-append", &json!({"text":"🍵"})).unwrap();
        assert_eq!(after["size"], 4);
        assert_eq!(after["slot"]["content"], "a\n🍵");
        assert_eq!(
            edit(&slot, "slot-append", &json!({"text":"🍵!"})).unwrap()["success"],
            false
        );
        let mut slots = Slots::default();
        slots.global.insert("note".into(), slot);
        slots
            .project
            .insert("note".into(), json!({"content":"<x&>","pinned":true}));
        assert_eq!(
            slots.context(),
            "# agentmemory pinned slots\n\n## note\n&lt;x&amp;&gt;\n"
        );
        slots.project.get_mut("note").unwrap()["pinned"] = json!(false);
        assert!(slots.context().is_empty());
        slots.project.clear();
        assert!(slots.context().ends_with("\na\n"));
    }

    #[test]
    fn validate_slot_options() {
        for args in [
            json!({"label":"a:b"}),
            json!({"label":"a","sizeLimit":0}),
            json!({"label":"a","pinned":"false"}),
            json!({"label":"a","scope":"private"}),
        ] {
            assert!(create(&args).is_err());
        }
    }
}
