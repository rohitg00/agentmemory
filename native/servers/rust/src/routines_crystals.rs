use super::*;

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
    if ids.is_empty() || ids.len() > 128 {
        return Err("expected 1 to 128 actions");
    }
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
    for key in ids {
        let mut row = actions.data[*key].clone();
        row["action"]["crystallizedInto"] = crystal["id"].clone();
        row["action"]["updatedAt"] = json!(ts);
        actions.set(c, row).await?;
    }
    log_audit(c, "crystallize", attr(&crystal, "id")).await;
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
    let cutoff = Utc::now().timestamp_millis() - days * 86_400_000;
    let mut groups = BTreeMap::<_, Vec<String>>::new();
    for row in actions.data.values() {
        let action = &row["action"];
        if action["status"] != "done"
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
        if items.len() > 128 {
            return Err("too many actions in group");
        }
    }
    let mut result = json!({"success":true,"groupCount":groups.len(),"crystalIds":[]});
    if dry {
        result["dryRun"] = json!(true);
        result["groups"]=json!(groups.iter().map(|((_,key),items)|json!({"groupKey":key,"actionCount":items.len(),"actionIds":items})).collect::<Vec<_>>());
    } else {
        let mut ids = Vec::new();
        for items in groups.values() {
            let keys = items.iter().map(String::as_str).collect::<Vec<_>>();
            let reply = save(c, &mut actions, &mut crystals, &keys, args).await?;
            ids.push(reply["crystal"]["id"].clone());
        }
        result["crystalIds"] = json!(ids);
    }
    Ok(result)
}
