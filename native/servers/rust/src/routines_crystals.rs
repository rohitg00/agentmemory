use super::*;

// The crystal is the commit point. Plan all affected links before writing any,
// so an interrupted write cannot create a second digest or steal another link.
fn claims<'a>(
    actions: &Rows,
    crystals: &'a Rows,
    args: &Value,
    ids: &[&str],
) -> Option<BTreeMap<&'a str, &'a Value>> {
    let requested = ids.iter().copied().collect::<HashSet<_>>();
    let mut owners = BTreeMap::new();
    for crystal in crystals.data.values() {
        let source = crystal["sourceActionIds"].as_array()?;
        let in_scope = nonempty(args, "project").is_none_or(|p| crystal["project"] == p);
        if ids.is_empty() {
            if !source.iter().any(|id| {
                id.as_str()
                    .and_then(|id| actions.data.get(id))
                    .is_some_and(|row| {
                        let action = &row["action"];
                        (in_scope || action["project"] == args["project"])
                            && action.get("crystallizedInto").is_none()
                    })
            }) {
                continue;
            }
        } else {
            if !source
                .iter()
                .any(|id| id.as_str().is_some_and(|id| requested.contains(id)))
            {
                continue;
            }
            if !in_scope || crystal["sessionId"] != args["sessionId"] || source != ids {
                return None;
            }
        }
        for key in source {
            let key = key.as_str()?;
            let action = &actions.data.get(key)?["action"];
            if action["project"] != crystal["project"]
                || !matches!(attr(action, "status"), "done" | "cancelled")
                || action
                    .get("crystallizedInto")
                    .is_some_and(|id| id != &crystal["id"])
                || owners.insert(key, crystal).is_some()
            {
                return None;
            }
        }
    }
    Some(owners)
}

async fn link(c: &IIIClient, actions: &mut Rows, crystal: &Value) -> Result<(), &'static str> {
    let mut changed = false;
    let source = crystal["sourceActionIds"]
        .as_array()
        .ok_or("invalid crystal")?;
    for id in source {
        let key = id.as_str().ok_or("invalid action id")?;
        let row = actions.data.get(key).ok_or("missing action")?;
        if row["action"]["crystallizedInto"] == crystal["id"] {
            continue;
        }
        let mut row = row.clone();
        row["action"]["crystallizedInto"] = crystal["id"].clone();
        if attr(&row["action"], "updatedAt") < attr(crystal, "createdAt") {
            row["action"]["updatedAt"] = crystal["createdAt"].clone();
        }
        actions.set(c, row).await?;
        changed = true;
    }
    if changed {
        log_audit(c, "crystallize", attr(crystal, "id")).await;
    }
    Ok(())
}

async fn save(
    c: &IIIClient,
    actions: &mut Rows,
    crystals: &mut Rows,
    ids: &[&str],
    args: &Value,
) -> Reply {
    let mut summaries = Vec::new();
    let mut outcomes = Vec::new();
    let mut project = None;
    let mut seen = HashSet::new();
    for key in ids {
        let Some(action) = actions.data.get(*key).map(|r| &r["action"]) else {
            return Ok(json!({"success":false,"error":"action not found"}));
        };
        if !seen.insert(key)
            || action.get("crystallizedInto").is_some()
            || !matches!(attr(action, "status"), "done" | "cancelled")
        {
            return Ok(
                json!({"success":false,"error":"expected distinct uncrystallized terminal actions"}),
            );
        }
        let p = attr(action, "project");
        if project.replace(p).is_some_and(|previous| previous != p)
            || nonempty(args, "project").is_some_and(|scope| scope != p)
        {
            return Ok(json!({"success":false,"error":"project mismatch"}));
        }
        let title = redact(attr(action, "title"));
        summaries.push(format!("{}: {title}", attr(action, "status")));
        outcomes.push(nonempty(action, "result").map(redact).unwrap_or(title));
    }
    let ts = iso(Utc::now());
    let mut crystal = json!({"id":id("crys"),"sourceActionIds":ids,"narrative":summaries.join("\n"),"keyOutcomes":outcomes,"filesAffected":[],"lessons":[],"createdAt":ts});
    if let Some(s) = nonempty(args, "sessionId") {
        crystal["sessionId"] = json!(s);
    }
    if let Some(p) = project.filter(|s| !s.is_empty()) {
        crystal["project"] = json!(p);
    }
    crystals.set(c, crystal.clone()).await?;
    link(c, actions, &crystal).await?;
    Ok(json!({"success":true,"crystal":crystal}))
}

pub(super) async fn execute(c: &IIIClient, store: &Store, op: &str, args: &Value) -> Reply {
    if op == "crystals" {
        fields(args, &["limit", "project", "sessionId", "crystalId"])?;
        let limit = page_number(args, "limit", 20)?;
        if !(1..=500).contains(&limit) {
            return Err("invalid limit");
        }
        let table = store.crystals.lock(c).await?;
        let mut selected = table
            .data
            .values()
            .filter(|v| {
                ["project", "sessionId"]
                    .iter()
                    .all(|k| args.get(k).is_none_or(|value| v[*k] == *value))
                    && args.get("crystalId").is_none_or(|s| v["id"] == *s)
            })
            .collect::<Vec<_>>();
        selected.sort_unstable_by_key(|r| std::cmp::Reverse((attr(r, "createdAt"), attr(r, "id"))));
        selected.truncate(limit);
        return Ok(json!({"success":true,"crystals":selected}));
    }
    let mut actions = store.action_rows(c).await?;
    let mut crystals = store.crystals.lock(c).await?;
    if op == "crystals/create" {
        fields(args, &["actionIds", "project", "sessionId"])?;
        let ids = string_list(args.get("actionIds"))?;
        if ids.is_empty() || ids.len() > 128 {
            return Err("expected 1 to 128 actions");
        }
        let Some(owners) = claims(&actions, &crystals, args, &ids) else {
            return Ok(json!({"success":false,"error":"conflicting crystal"}));
        };
        if let Some(crystal) = owners.get(ids[0]) {
            link(c, &mut actions, crystal).await?;
            return Ok(json!({"success":true,"crystal":crystal}));
        }
        return save(c, &mut actions, &mut crystals, &ids, args).await;
    }
    fields(args, &["olderThanDays", "project", "dryRun"])?;
    let days = args
        .get("olderThanDays")
        .map_or(Some(7), Value::as_i64)
        .filter(|v| (0..=36500).contains(v))
        .ok_or("invalid olderThanDays")?;
    let dry = args
        .get("dryRun")
        .map_or(Some(false), Value::as_bool)
        .ok_or("invalid dryRun")?;
    let owners = claims(&actions, &crystals, args, &[]).ok_or("conflicting crystal")?;
    let cutoff = Utc::now().timestamp_millis() - days * 86_400_000;
    let mut groups = BTreeMap::<_, Vec<String>>::new();
    for row in actions.data.values() {
        let action = &row["action"];
        if action["status"] != "done"
            || owners.contains_key(attr(action, "id"))
            || action.get("crystallizedInto").is_some()
            || args.get("project").is_some_and(|p| p != &action["project"])
        {
            continue;
        }
        let created = DateTime::parse_from_rfc3339(attr(action, "createdAt"))
            .map_err(|_| "invalid action date")?;
        if created.timestamp_millis() >= cutoff {
            continue;
        }
        let project = attr(action, "project");
        let group = nonempty(action, "parentId")
            .or_else(|| nonempty(action, "project"))
            .unwrap_or("_ungrouped");
        let items = groups
            .entry((project.to_owned(), group.to_owned()))
            .or_default();
        items.push(attr(action, "id").to_owned());
    }
    // Rows is ordered by action ID. Preview and commit use identical chunks.
    let mut previews = Vec::new();
    let mut created = Vec::new();
    if !dry {
        let mut seen = HashSet::new();
        for crystal in owners.into_values() {
            if seen.insert(attr(crystal, "id")) {
                link(c, &mut actions, crystal).await?;
            }
        }
    }
    for ((_, group), items) in groups {
        for batch in items.chunks(128) {
            if dry {
                previews
                    .push(json!({"groupKey":group,"actionCount":batch.len(),"actionIds":batch}));
            } else {
                let keys = batch.iter().map(String::as_str).collect::<Vec<_>>();
                let reply = save(c, &mut actions, &mut crystals, &keys, args).await?;
                if reply["success"] != true {
                    return Ok(reply);
                }
                created.push(reply["crystal"]["id"].clone());
            }
        }
    }
    if dry {
        Ok(
            json!({"success":true,"groupCount":previews.len(),"dryRun":true,"groups":previews,"crystalIds":[]}),
        )
    } else {
        Ok(json!({"success":true,"groupCount":created.len(),"crystalIds":created}))
    }
}
