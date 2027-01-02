use super::*;

fn phase(row: &Value, now: i64) -> &'static str {
    if row.get("completedAt").is_some() {
        "completed"
    } else if row.get("cancelledAt").is_some() {
        "cancelled"
    } else if number(row, "expiresAt") <= now {
        "expired"
    } else if number(row, "runAt") > now {
        "scheduled"
    } else if number(&row["lease"], "until") > now {
        "leased"
    } else {
        "due"
    }
}
fn step(row: &Value) -> i64 {
    row["checkpoint"]["step"]
        .as_i64()
        .unwrap_or_else(|| number(row, "finalStep"))
}
fn view(row: &Value) -> Value {
    let mut v = json!({"id":row["id"],"author":row["author"],"content":row["content"],"revision":row["revision"],"requirements":row["requirements"],"step":step(row),"attempt":row["attempts"],"leaseUntil":row["lease"]["until"],"expiresAt":row["expiresAt"]});
    if let Some(c) = row.get("checkpoint") {
        v["checkpoint"] = c.clone();
    }
    v
}
fn repeated(args: &Value, field: &str) -> bool {
    let mut seen = HashSet::new();
    args[field].as_array().is_some_and(|items| {
        items
            .iter()
            .any(|x| !seen.insert(x.as_str().unwrap_or_else(|| text(x, "name"))))
    })
}

pub(super) async fn run(
    c: &IIIClient,
    scope: &str,
    actor: &str,
    op: &str,
    args: &Value,
) -> Result<Value> {
    if repeated(args, "checks") || repeated(args, "requirements") {
        return Err(invalid());
    }
    let conflict = |s: &str| err(409, s);
    if op == "schedule" {
        let id = format!("job_{}", event_hash(scope, actor, text(args, "eventId")));
        let prior = get(c, scope, &id).await?;
        let now = Utc::now().timestamp_millis();
        let content = redact(text(args, "content"));
        let req = args
            .get("requirements")
            .cloned()
            .unwrap_or_else(|| json!([]));
        let run = number(args, "runAt");
        let expires = number(args, "expiresAt");
        let fingerprint = hash(&json!([content, run, expires, req]).to_string());
        if !prior.is_null() {
            if prior["fingerprint"] != fingerprint
                && (NODE_KEYS.get() != Some(&true)
                    || prior["fingerprint"]
                        != hash(&json!([args["content"], run, expires, req]).to_string()))
            {
                return Err(conflict("Conflicting job event"));
            }
            return Ok(response(
                200,
                json!({"id":id,"replay":true,"state":phase(&prior,now)}),
            ));
        }
        if expires <= run.max(now) {
            return Err(invalid());
        }
        let job = json!({"id":id,"author":actor,"fingerprint":fingerprint,"content":content,"requirements":req,"revision":1,"runAt":run,"expiresAt":expires,"attempts":0,"createdAt":crate::records::iso(Utc::now())});
        let result = json!({"id":id,"replay":false,"state":phase(&job,now)});
        put(c, scope, actor, op, job).await?;
        return Ok(response(201, result));
    }
    let duration = args["leaseSeconds"].as_i64().unwrap_or(60) * 1000;
    if op == "claim" {
        let all = rows(c, scope).await?;
        let now = Utc::now().timestamp_millis();
        let Some(mut job) = all
            .into_iter()
            .filter(|j| phase(j, now) == "due")
            .min_by(|a, b| {
                (number(a, "runAt"), text(a, "id")).cmp(&(number(b, "runAt"), text(b, "id")))
            })
        else {
            return Ok(response(200, json!({"job":null})));
        };
        let until = number(&job, "expiresAt").min(now + duration);
        let receipt = Uuid::new_v4().to_string();
        job["lease"] = json!({"worker":actor,"receipt":receipt,"until":until});
        job["attempts"] = json!(number(&job, "attempts") + 1);
        let mut reply = view(&job);
        reply["receipt"] = json!(receipt);
        put(c, scope, actor, op, job).await?;
        if until <= Utc::now().timestamp_millis() {
            return Err(conflict("Lease expired during delivery"));
        }
        return Ok(response(200, json!({"job":reply})));
    }
    let id = text(args, "id");
    let mut job = get(c, scope, id).await?;
    if job.is_null() {
        return Err(err(404, "Job not found"));
    }
    let now = Utc::now().timestamp_millis();
    let status = phase(&job, now);
    let revision = number(&job, "revision");
    let n = step(&job);
    let closed = matches!(status, "cancelled" | "completed" | "expired");
    if op == "status" {
        let mut out = json!({"id":id,"state":status,"runAt":job["runAt"],"expiresAt":job["expiresAt"],"revision":revision,"step":n,"attempts":job["attempts"]});
        for k in ["completedAt", "cancelledAt"] {
            if let Some(t) = job.get(k) {
                out[k] = t.clone();
            }
        }
        return Ok(response(200, out));
    }
    if op == "steer" {
        if closed || number(args, "revision") != revision {
            return Err(conflict("Stale instructions"));
        }
        job["content"] = json!(redact(text(args, "content")));
        job["revision"] = json!(revision + 1);
        if let Some(req) = args.get("requirements") {
            job["requirements"] = req.clone();
        }
        let result = json!({"id":id,"revision":revision+1,"expiresAt":job["expiresAt"]});
        put(c, scope, actor, op, job).await?;
        return Ok(response(200, result));
    }
    if op == "cancel" {
        if status == "cancelled" {
            return Ok(response(200, json!({"id":id,"replay":true})));
        }
        if closed {
            return Err(conflict("Job already closed"));
        }
        job.as_object_mut().ok_or_else(unavailable)?.remove("lease");
        job["cancelledAt"] = json!(now);
    } else {
        let receipt = text(args, "receipt");
        let lease = &job["lease"];
        let matches = if let Some(digest) = lease["receiptSha256"].as_str() {
            digest.as_bytes().ct_eq(hash(receipt).as_bytes())
        } else {
            text(lease, "receipt").as_bytes().ct_eq(receipt.as_bytes())
        };
        if lease["worker"] != actor || !bool::from(matches) {
            return Err(conflict("No matching lease"));
        }
        if op == "ack"
            && status == "completed"
            && revision == number(args, "revision")
            && n == number(args, "step")
        {
            return Ok(response(200, json!({"id":id,"replay":true})));
        }
        if status != "leased" {
            return Err(conflict("Lease no longer active"));
        }
        if op == "check" {
            return Ok(response(200, json!({"job":view(&job)})));
        }
        if revision != number(args, "revision") {
            return Err(conflict("Instructions changed"));
        }
        if op == "renew" {
            let until =
                number(&job, "expiresAt").min(number(&job["lease"], "until").max(now + duration));
            job["lease"]["until"] = json!(until);
            put(c, scope, actor, op, job).await?;
            if until <= Utc::now().timestamp_millis() {
                return Err(conflict("Lease expired during delivery"));
            }
            return Ok(response(200, json!({"id":id,"leaseUntil":until})));
        }
        if n != number(args, "step") {
            return Err(conflict("Stale checkpoint"));
        }
        if op == "checkpoint" {
            let mut checks = args["checks"].clone();
            for item in checks.as_array_mut().ok_or_else(invalid)? {
                item["evidence"] = json!(redact(text(item, "evidence")));
            }
            job["checkpoint"] = json!({"step":n+1,"revision":revision,"worker":actor,"savedAt":now,"progress":redact(text(args,"progress")),"next":redact(text(args,"next")),"checks":checks});
            put(c, scope, actor, op, job).await?;
            return Ok(response(200, json!({"id":id,"step":n+1})));
        }
        let cp = &job["checkpoint"];
        let checks = cp["checks"].as_array().map(Vec::as_slice).unwrap_or(&[]);
        if op != "ack"
            || (!cp.is_null() && number(cp, "revision") != revision)
            || checks.iter().any(|x| x["passed"] != true)
            || job["requirements"]
                .as_array()
                .ok_or_else(unavailable)?
                .iter()
                .any(|name| !checks.iter().any(|x| x["name"] == *name))
        {
            return Err(conflict("Current checks incomplete"));
        }
        job["completedAt"] = json!(now);
    }
    job["finalStep"] = json!(n);
    for key in ["content", "checkpoint"] {
        job.as_object_mut().ok_or_else(unavailable)?.remove(key);
    }
    let final_state = phase(&job, now);
    put(c, scope, actor, op, job).await?;
    Ok(response(200, json!({"id":id,"state":final_state})))
}
