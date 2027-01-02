use super::*;
use crate::workspace::redact;
#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::{
    env,
    fs::{self, OpenOptions},
    io::{Read, Write},
    path::Path,
};

const DENIED: &str = "file outside configured private directory or file unavailable";
const CONFLICT: &str = "existing file differs; move it before regenerating";
const LIMIT: u64 = 262144;

fn private_dir(dir: &str) -> bool {
    #[cfg(unix)]
    {
        let Ok(meta) = fs::symlink_metadata(dir) else {
            return false;
        };
        meta.is_dir()
            && meta.mode() & 0o077 == 0
            && fs::canonicalize(dir).is_ok_and(|p| p.as_os_str() == dir)
    }
    #[cfg(not(unix))]
    {
        false
    }
}

pub(super) fn read(path: &str) -> Option<String> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    if !fs::symlink_metadata(path).ok()?.is_file() {
        return None;
    }
    let file = options.open(path).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > LIMIT {
        return None;
    }
    #[cfg(unix)]
    if meta.nlink() != 1 {
        return None;
    }
    let mut text = String::new();
    file.take(LIMIT + 1).read_to_string(&mut text).ok()?;
    (text.len() as u64 == meta.len()).then_some(text)
}

// Staging and link are both in an operator-owned private directory. A concurrent
// creator wins, and a different existing inode is never replaced by an export.
fn publish(path: &str, text: &str, original: Option<&str>) -> Result<bool, &'static str> {
    if text.len() as u64 > LIMIT {
        return Err("file too large");
    }
    if original.is_none() && Path::new(path).symlink_metadata().is_ok() {
        return if read(path).as_deref() == Some(text) {
            Ok(false)
        } else {
            Err(CONFLICT)
        };
    }
    let stage = format!("{}.{}.tmp", path, uuid::Uuid::new_v4().simple());
    let mut options = OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    options.mode(0o600);
    let mut file = options.open(&stage).map_err(|_| DENIED)?;
    let result = (|| {
        file.write_all(text.as_bytes())
            .and_then(|_| file.sync_all())
            .map_err(|_| DENIED)?;
        if let Some(before) = original {
            if read(path).as_deref() != Some(before) {
                return Err("source changed during compression");
            }
            fs::rename(&stage, path).map_err(|_| DENIED)?;
        } else {
            fs::hard_link(&stage, path).map_err(|_| CONFLICT)?;
        }
        Ok(true)
    })();
    let _ = fs::remove_file(stage);
    result
}

fn compress(root: &str, args: &Value) -> Reply {
    fields(args, &["filePath"])?;
    let path = format!("{root}/NOTES.md");
    if args["filePath"] != path {
        return Err(DENIED);
    }
    let pin = env::var("AGENTMEMORY_NATIVE_MARKDOWN_SHA256").map_err(|_| DENIED)?;
    let original = read(&path).filter(|s| hash(s) == pin).ok_or(DENIED)?;
    if original.contains('\r') || original.contains('\0') {
        return Err("unsupported Markdown encoding");
    }
    // Restrict changes to excess blank lines outside fenced blocks.
    // Stop editing for the rest of the document on an ambiguous fence.
    let mut lines = Vec::new();
    let mut blank = false;
    let mut fence = "";
    for line in original.split('\n') {
        let trimmed = line.trim();
        if !fence.is_empty() {
            if trimmed == fence {
                fence = "";
            }
        } else if trimmed.contains("```") || trimmed.contains("~~~") {
            fence = if trimmed.starts_with("```") && !trimmed.starts_with("````") {
                "```"
            } else if trimmed.starts_with("~~~") && !trimmed.starts_with("~~~~") {
                "~~~"
            } else {
                "\0"
            };
        }
        if fence.is_empty() && line.is_empty() && blank {
            continue;
        }
        blank = fence.is_empty() && line.is_empty();
        lines.push(line)
    }
    let compact = lines.join("\n");
    if compact == original || compact.trim().is_empty() {
        return Ok(json!({"success":true,"skipped":true,"reason":"no redundant blank lines"}));
    }
    let backup = format!("{root}/NOTES.original.md");
    if !publish(&backup, &original, None)? {
        return Err("backup file already exists");
    }
    publish(&path, &compact, Some(&original))?;
    Ok(
        json!({"success":true,"filePath":path,"backupPath":backup,"originalChars":original.encode_utf16().count(),"compressedChars":compact.encode_utf16().count(),"method":"markdown-whitespace"}),
    )
}

fn bridge_read(path: &str) -> Reply {
    if !Path::new(path).try_exists().map_err(|_| DENIED)?
        && Path::new(path).symlink_metadata().is_err()
    {
        return Ok(json!({"success":true,"content":"","parsed":false}));
    }
    let text = read(path).ok_or(DENIED)?;
    let mut sections = BTreeMap::new();
    let mut section = "";
    let mut lines = vec![];
    for line in text.split('\n').chain(std::iter::once("## ")) {
        if let Some(header) = line.strip_prefix("## ") {
            if !section.is_empty() {
                sections.insert(section, lines.join("\n").trim().to_owned());
            }
            lines.clear();
            section = header.trim()
        } else {
            lines.push(line)
        }
    }
    Ok(json!({"success":true,"content":text,"sections":sections}))
}

fn scoped<'a>(index: &'a Index, project: &str) -> Vec<&'a Value> {
    let args = json!({"project":project});
    let now = Utc::now().timestamp_millis();
    let mut rows: Vec<_> = index
        .rows
        .values()
        .filter(|r| r.get("sessionId").is_none() && crate::memory::visible(r, &args, now))
        .map(|r| r.as_ref())
        .collect();
    let strength = |r: &Value| r["strength"].as_f64().unwrap_or_default();
    rows.sort_unstable_by(|a, b| {
        strength(b)
            .total_cmp(&strength(a))
            .then_with(|| a["id"].as_str().cmp(&b["id"].as_str()))
    });
    rows
}

fn bridge_write(index: &Index, project: &str, path: &str) -> Reply {
    let mut lines = vec![
        "# Agent Memory (exported by agentmemory)".to_owned(),
        "".into(),
        "## Key Memories".into(),
        "".into(),
    ];
    for row in scoped(index, project) {
        if lines.len() >= 198 {
            break;
        }
        let title = redact(nonempty(row, "title").unwrap_or("Memory"));
        lines.push(format!("### {}", title.lines().next().unwrap_or("Memory")));
        let body = redact(nonempty(row, "content").unwrap_or(""));
        for line in body.split('\n').take(199 - lines.len()) {
            lines.push(line.to_owned())
        }
        lines.push(String::new());
    }
    let changed = publish(path, &lines.join("\n"), None)?;
    Ok(json!({"success":true,"path":path,"lines":lines.len(),"changed":changed}))
}

pub(super) async fn execute(c: &IIIClient, store: &Store, op: &str, args: &Value) -> Reply {
    let root = env::var("AGENTMEMORY_NATIVE_FILES").unwrap_or_default();
    let project = env::var("AGENTMEMORY_NATIVE_PROJECT").unwrap_or_default();
    if !root.starts_with('/')
        || root == "/"
        || !private_dir(&root)
        || project.trim().is_empty()
        || project.trim() != project
        || project == "*"
    {
        return Err(if op.starts_with("claude-bridge") {
            "Claude bridge not enabled"
        } else {
            DENIED
        });
    }
    let result = match op {
        "graph/import-graphify" => graphify::execute(c, store, &root, &project, args).await?,
        "compress-file" => compress(&root, args)?,
        "obsidian/export" => vault(c, store, &root, &project, args).await?,
        _ => {
            let read = if op == "claude-bridge-mcp" {
                fields(args, &["direction"])?;
                match args.get("direction") {
                    None => false,
                    Some(v) if v == "write" => false,
                    Some(v) if v == "read" => true,
                    _ => return Err("invalid direction"),
                }
            } else {
                fields(args, &[])?;
                op == "claude-bridge/read"
            };
            let path = format!("{root}/MEMORY.md");
            if read {
                bridge_read(&path)?
            } else {
                let index = store.memories.read().await;
                bridge_write(&index, &project, &path)?
            }
        }
    };
    log_audit(c, op, "native-files").await;
    Ok(result)
}

async fn vault(c: &IIIClient, store: &Store, root: &str, project: &str, args: &Value) -> Reply {
    fields(args, &["vaultDir", "types", "project", "principles"])?;
    let dir = format!("{root}/vault");
    if args.get("vaultDir").is_some_and(|path| path != &dir) {
        return Err(DENIED);
    }
    let principles = args["principles"] == true;
    if args.get("principles").is_some_and(|v| !v.is_boolean())
        || (principles && (args["project"] != project || args.get("types").is_some()))
        || (!principles && args.get("project").is_some())
    {
        return Err("principles require the configured project and no types");
    }
    let keys = ["memories", "sessions", "lessons", "crystals"];
    let types = string_list(args.get("types"))?;
    if args.get("types").is_some()
        && (!args["types"].is_string()
            || types.is_empty()
            || types.iter().any(|k| !keys.contains(k)))
    {
        return Err("unsupported types");
    }
    let select = |t: &str| {
        if principles {
            t == "lessons"
        } else {
            types.is_empty() || types.contains(&t)
        }
    };
    let mut notes = BTreeMap::new();
    let mut bytes = 0;
    let mut add = |key: &str, row: &Value, body: &str| -> Result<(), &'static str> {
        if row["project"] != project || row["deleted"] == true {
            return Ok(());
        }
        let id = nonempty(row, "id").ok_or("invalid note id")?;
        let stem = format!("{}-{}", key, &hash(id)[..32]);
        let project = json!(project);
        let id = json!(id);
        let mut note = format!("---\nid: {id}\nproject: {project}\ntype: {key}\n");
        if principles {
            note.push_str("status: unverified\n")
        }
        note.push_str("---\n\n");
        let text = redact(body);
        for line in text.split('\n') {
            note.push_str("    ");
            note.push_str(line);
            note.push('\n')
        }
        if principles {
            note.push_str("\n## Verification\n\n- Check file or command\n- Counterexample\n- Date (YYYY-MM-DD)\n- Outcome\n")
        }
        bytes += note.len();
        if bytes > MAX_BYTES || notes.len() >= 1024 {
            return Err("vault export too large");
        }
        notes.insert(stem, (key.to_owned(), note));
        Ok(())
    };
    if select("memories") {
        let index = store.memories.read().await;
        for row in scoped(&index, project) {
            add("memories", row, nonempty(row, "content").unwrap_or(""))?;
        }
    }
    if select("sessions") {
        let h = store.sessions.read().await;
        for row in h.sessions() {
            add(
                "sessions",
                row,
                &format!(
                    "{} · {} observations",
                    nonempty(row, "status").unwrap_or_default(),
                    row["observationCount"]
                ),
            )?;
        }
    }
    if select("lessons") {
        let lessons = store
            .lessons
            .get_or_try_init(|| crate::lessons::load(c))
            .await?
            .read()
            .await;
        for row in lessons.rows.values() {
            add(
                if principles { "principles" } else { "lessons" },
                row,
                nonempty(row, "content").unwrap_or(""),
            )?;
        }
    }
    if select("crystals") {
        let table = store.crystals.lock(c).await?;
        for row in table.data.values() {
            add("crystals", row, nonempty(row, "narrative").unwrap_or(""))?;
        }
    }
    #[cfg(unix)]
    if !Path::new(&dir).exists() {
        fs::DirBuilder::new()
            .mode(0o700)
            .create(&dir)
            .map_err(|_| DENIED)?;
    }
    if !private_dir(&dir) {
        return Err(DENIED);
    }
    let mut stats = if principles {
        json!({"principles":0})
    } else {
        json!({"memories":0,"sessions":0,"lessons":0,"crystals":0})
    };
    let mut moc = if principles {
        "# Project principles\n\n".to_string()
    } else {
        "# agentmemory vault\n\n".to_string()
    };
    let mut preserved = 0;
    for (stem, (key, text)) in notes {
        let path = format!("{dir}/{stem}.md");
        if principles && read(&path).is_some() {
            preserved += 1;
        } else {
            publish(&path, &text, None)?;
            stats[&key] = json!(stats[&key].as_u64().unwrap_or(0) + 1);
        }
        moc.push_str(&format!("- [[{stem}]]\n"));
    }
    let file = if principles {
        format!("principles-index-{}", &hash(&moc)[..32])
    } else if read(&format!("{dir}/MOC.md")).is_some_and(|current| current != moc) {
        format!("MOC-{}", &hash(&moc)[..32])
    } else {
        "MOC".to_owned()
    };
    let index_path = format!("{dir}/{file}.md");
    publish(&index_path, &moc, None)?;
    Ok(
        json!({"success":true,"vaultDir":dir,"project":project,"indexPath":index_path,"exported":stats,"preserved":preserved}),
    )
}
