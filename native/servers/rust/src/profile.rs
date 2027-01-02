use crate::{
    memory::{nonempty, string_list, visible, Reply},
    sessions::History,
    Store,
};
use chrono::{SecondsFormat, Utc};
use serde_json::{json, Value};
use std::{
    cmp::Reverse,
    collections::{BTreeMap, HashSet},
};

fn field<'a>(v: &'a Value, name: &str) -> &'a str {
    v[name].as_str().unwrap_or_default()
}

fn sessions<'a>(history: &'a History, project: &str, excluding: &str) -> Vec<&'a Value> {
    let mut rows: Vec<_> = history
        .sessions()
        .filter(|s| (project.is_empty() || s["project"] == project) && s["id"] != excluding)
        .collect();
    rows.sort_unstable_by_key(|s| Reverse((field(s, "startedAt"), field(s, "id"))));
    rows
}

fn likely_file(raw: &str, cwds: &HashSet<&str>) -> bool {
    let path = raw.trim().trim_end_matches(['/', '\\']);
    if cwds.contains(path)
        || path.contains(['*', '?', '{', '}', '[', ']'])
        || path
            .as_bytes()
            .windows(2)
            .any(|pair| pair.iter().all(u8::is_ascii_whitespace))
    {
        return false;
    }
    let name = path.rsplit(['/', '\\']).next().unwrap_or_default();
    matches!(
        name,
        "Makefile"
            | "Dockerfile"
            | "Containerfile"
            | "Procfile"
            | "Gemfile"
            | "Rakefile"
            | "Jenkinsfile"
            | "Vagrantfile"
            | "Justfile"
            | "LICENSE"
            | "README"
    ) || name.rsplit_once('.').is_some_and(|(_, ext)| {
        (1..=12).contains(&ext.len())
            && ext
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
    })
}

type Counts = BTreeMap<String, usize>;

fn tally(counts: &mut Counts, values: &Value) {
    for item in values
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        *counts.entry(item.to_owned()).or_default() += 1;
    }
}

fn top(counts: Counts, key: &str) -> Vec<Value> {
    let mut ranked: Vec<_> = counts.into_iter().collect();
    ranked.sort_by_key(|(_, count)| Reverse(*count));
    ranked
        .into_iter()
        .take(15)
        .map(|(value, count)| json!({(key):value,"frequency":count}))
        .collect()
}

fn conventions(files: &[Value], concepts: &[Value]) -> Vec<String> {
    let mut result = Vec::new();
    let names = files.iter().map(|row| field(row, "file"));
    if names.clone().filter(|f| f.ends_with(".ts")).count()
        > names.clone().filter(|f| f.ends_with(".js")).count()
    {
        result.push("TypeScript project".into());
    }
    if names.clone().filter(|f| f.contains("/src/")).count() * 2 > files.len() {
        result.push("Standard src/ directory structure".into());
    }
    if names
        .clone()
        .any(|f| f.contains("test") || f.contains("spec"))
    {
        result.push("Has test files".into());
    }
    for entry in concepts.iter().take(5) {
        if entry["frequency"].as_u64().unwrap_or_default() >= 3 {
            result.push(format!("Frequently uses: {}", field(entry, "concept")));
        }
    }
    result
}

pub async fn profile(store: &Store, project: &str) -> Reply {
    let project = project.trim();
    if project.is_empty() {
        return Err("project is required");
    }
    let mut concepts = Counts::new();
    let mut files = Counts::new();
    let mut errors = Vec::new();
    let mut recent = Vec::new();
    let mut total = 0;
    let count;
    {
        let history = store.sessions.read().await;
        let rows = sessions(&history, project, "");
        count = rows.len();
        if count == 0 {
            return Ok(json!({"profile":null,"reason":"no_sessions"}));
        }
        let cwds: HashSet<_> = rows
            .iter()
            .map(|s| field(s, "cwd").trim_end_matches(['/', '\\']))
            .collect();
        let mut groups: BTreeMap<_, Vec<_>> = rows
            .iter()
            .take(20)
            .map(|s| (field(s, "id"), Vec::new()))
            .collect();
        for obs in history.observations() {
            if let Some(group) = groups.get_mut(field(obs, "sessionId")) {
                group.push(obs);
            }
        }
        for session in rows.iter().take(20) {
            let Some(group) = groups.get_mut(field(session, "id")) else {
                continue;
            };
            total += group.len();
            group.sort_unstable_by_key(|o| Reverse((field(o, "timestamp"), field(o, "id"))));
            let mut best = 6;
            let mut title = None;
            for obs in group {
                tally(&mut concepts, &obs["concepts"]);
                tally(&mut files, &obs["files"]);
                if obs["type"] == "error" && errors.len() < 10 && !errors.contains(&obs["title"]) {
                    errors.push(obs["title"].clone());
                }
                let importance = obs["importance"].as_i64().unwrap_or_default();
                if importance > best {
                    best = importance;
                    title = Some(field(obs, "title"));
                }
            }
            if let Some(t) = title.filter(|_| recent.len() < 10) {
                recent.push(format!("[{:.10}] {t}", field(session, "startedAt")));
            }
        }
        files.retain(|f, _| likely_file(f, &cwds));
    }
    let now = Utc::now();
    let args = json!({"project":project});
    for memory in store.memories.read().await.rows.values() {
        if memory["project"] == project
            && memory.get("sessionId").is_none()
            && visible(memory, &args, now.timestamp_millis())
        {
            tally(&mut concepts, &memory["concepts"]);
        }
    }
    let files = top(files, "file");
    let concepts = top(concepts, "concept");
    Ok(
        json!({"cached":false,"profile":{"project":project,"updatedAt":now.to_rfc3339_opts(SecondsFormat::Millis,true),
        "sessionCount":count,"totalObservations":total,"topFiles":files,"topConcepts":concepts,
        "commonErrors":errors,"recentActivity":recent,"conventions":conventions(&files,&concepts)}}),
    )
}

// Normalize paths lexically. A worker can run on a different OS from its
// client. Never resolve a client path against the worker's filesystem.
fn normalize(raw: &str, cwd: Option<&str>) -> Option<(String, bool)> {
    let mut path = raw.replace('\\', "/");
    if path
        .get(..7)
        .is_some_and(|s| s.eq_ignore_ascii_case("file://"))
    {
        let encoded = path[7..].split(['?', '#']).next()?;
        if encoded.to_ascii_lowercase().contains("%2f")
            || encoded.to_ascii_lowercase().contains("%5c")
        {
            return None;
        }
        let decoded = crate::decode_component(encoded).ok()?;
        path = if let Some(local) = decoded.strip_prefix("localhost/") {
            format!("/{local}")
        } else if decoded.starts_with('/') {
            decoded
        } else {
            format!("//{decoded}")
        };
        if path.starts_with('/') && drive(&path[1..]) {
            path.remove(0);
        }
    }
    if path.is_empty() || path.contains(char::is_control) {
        return None;
    }
    if !path.starts_with('/')
        && !drive(&path)
        && !path.starts_with("~/")
        && path.as_bytes().get(1) != Some(&b':')
    {
        if let Some(base) = cwd {
            path = format!("{}/{}", base.replace('\\', "/").trim_end_matches('/'), path)
        }
    }
    let unc = path.starts_with("//") && !path.starts_with("///");
    let win = unc || drive(&path);
    if win {
        path = path.to_lowercase()
    }
    let absolute = win || path.starts_with('/');
    let floor = if unc { 2 } else { usize::from(win) };
    let mut parts: Vec<&str> = Vec::new();
    for token in path.split('/') {
        match token {
            "" | "." => {}
            ".." if parts.len() > floor && parts.last() != Some(&"..") => {
                parts.pop();
            }
            ".." if absolute => {}
            _ => parts.push(token),
        }
    }
    let prefix = if unc {
        "//"
    } else if path.starts_with('/') {
        "/"
    } else {
        ""
    };
    if parts.len() <= floor {
        return None;
    }
    Some((format!("{prefix}{}", parts.join("/")), absolute))
}
fn drive(s: &str) -> bool {
    let b = s.as_bytes();
    b.first().is_some_and(u8::is_ascii_alphabetic) && b.get(1..3) == Some(b":/")
}
fn path_match(wanted: &(String, bool), file: &str, cwd: Option<&str>) -> bool {
    let Some((path, absolute)) = normalize(file, if wanted.1 { cwd } else { None }) else {
        return false;
    };
    if wanted.1 {
        return absolute && wanted.0 == path;
    }
    let suffix = |full: &str, short: &str| {
        full.strip_suffix(short)
            .is_some_and(|prefix| prefix.ends_with('/'))
    };
    path == wanted.0 || suffix(&path, &wanted.0) || suffix(&wanted.0, &path)
}

pub async fn file_context(store: &Store, args: &Value) -> Reply {
    let files = string_list(args.get("files"))?;
    if files.is_empty() || files.len() > 64 {
        return Err("expected 1 to 64 paths");
    }
    let mut requested = Vec::new();
    for file in files {
        let file = file.trim();
        if file.len() > 4096 || file.contains(char::is_control) {
            return Err("invalid file path");
        }
        requested.push((
            file,
            normalize(file, None).ok_or("invalid file path")?,
            Vec::<&Value>::new(),
        ))
    }
    let history = store.sessions.read().await;
    let owners = sessions(
        &history,
        nonempty(args, "project").unwrap_or_default(),
        nonempty(args, "sessionId").unwrap_or_default(),
    )
    .into_iter()
    .take(15)
    .map(|s| field(s, "id"))
    .collect::<HashSet<_>>();
    fn order(o: &Value) -> (u64, &str, &str) {
        (
            o["importance"].as_u64().unwrap_or_default(),
            field(o, "timestamp"),
            field(o, "id"),
        )
    }
    for obs in history.observations() {
        if !owners.contains(field(obs, "sessionId")) || order(obs).0 < 4 {
            continue;
        }
        let Some(paths) = obs["files"].as_array() else {
            continue;
        };
        let cwd = history.file_cwd(field(obs, "id"));
        for (_, wanted, best) in &mut requested {
            let pos = best.partition_point(|v| order(v) > order(obs));
            if pos >= 5
                || !paths
                    .iter()
                    .filter_map(Value::as_str)
                    .any(|path| path_match(wanted, path, cwd))
            {
                continue;
            }
            best.insert(pos, obs);
            best.truncate(5);
        }
    }
    let mut results = Vec::new();
    let mut context = String::new();
    for (file, _, matches) in requested {
        if matches.is_empty() {
            continue;
        }
        if context.is_empty() {
            context.push_str("<agentmemory-file-context>")
        }
        context.push_str(&format!("\n## {file}"));
        let mut observations = Vec::new();
        for obs in matches {
            context.push_str(&format!(
                "\n- [{}] {}: {}",
                field(obs, "type"),
                field(obs, "title"),
                field(obs, "narrative")
            ));
            observations.push(json!({"sessionId":obs["sessionId"],"obsId":obs["id"],"type":obs["type"],"title":obs["title"],"narrative":obs["narrative"],"importance":obs["importance"],"timestamp":obs["timestamp"]}));
        }
        results.push(json!({"file":file,"observations":observations}))
    }
    if !context.is_empty() {
        context.push_str("\n</agentmemory-file-context>")
    }
    Ok(json!({"context":context,"files":results}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn absolute_history_requires_the_original_directory() {
        let path = normalize("file:///tmp/a%20b/src/file.ts", None).unwrap();
        assert!(path_match(&path, "src/file.ts", Some("/tmp/a b")));
        assert!(!path_match(&path, "src/file.ts", None));
        assert!(!path_match(&path, "src/file.ts", Some("/tmp/other")));
        assert!(path_match(
            &normalize("file.ts", None).unwrap(),
            "src/file.ts",
            None
        ));
        assert!(!path_match(
            &normalize("file.ts", None).unwrap(),
            "profile.ts",
            None
        ));
        assert!(normalize("file:///tmp/%xx/file.ts", None).is_none());
    }
    #[test]
    fn client_windows_paths_work_on_unix() {
        let drive = normalize("file:///C:/Project/src/File.ts", None).unwrap();
        assert!(path_match(
            &drive,
            "../src/file.ts",
            Some(r"c:\project\lib")
        ));
        let unc = normalize("file://host/share/path/name.txt", None).unwrap();
        assert!(path_match(&unc, r"\\HOST\share\path\name.TXT", None));
        assert!(!path_match(&unc, r"\\other\share\path\name.TXT", None));
    }
}
