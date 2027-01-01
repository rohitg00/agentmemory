use serde_json::{json, Value};

// Node estimates each result independently from compact JSON in UTF-16
// units. Count the encoder output directly instead of allocating a copy.
#[derive(Default)]
struct Units(usize);
impl std::io::Write for Units {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0 += bytes
            .iter()
            .map(|b| match b {
                0x80..=0xbf => 0,
                0xf0.. => 2,
                _ => 1,
            })
            .sum::<usize>();
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn tokens(row: &Value) -> usize {
    let mut size = Units::default();
    serde_json::to_writer(&mut size, row).expect("counting JSON cannot fail");
    size.0.div_ceil(3)
}

pub(crate) fn prefix(text: &str, units: usize, escaped: bool) -> &str {
    let mut used = 0;
    for (i, c) in text.char_indices() {
        used += if escaped {
            match c {
                '"' | '\\' | '\n' | '\t' | '\r' | '\u{08}' | '\u{0c}' => 2,
                '\0'..='\u{1f}' => 6,
                _ => c.len_utf16(),
            }
        } else {
            c.len_utf16()
        };
        if used > units {
            return &text[..i];
        }
    }
    text
}

// Do not treat initials, decimals or short abbreviations as sentence ends.
fn passage<'a>(text: &'a str, scan: &'a str, needle: &str) -> Option<(usize, &'a str)> {
    let bytes = scan.as_bytes();
    let mut offset = 0;
    let mut seen = 0;
    for end in 1..=scan.len() {
        let boundary = end == text.len()
            || bytes[end - 1] == b'\n'
            || (bytes.get(end).is_some_and(u8::is_ascii_whitespace)
                && (matches!(bytes[end - 1], b'?' | b'!')
                    || (bytes[end - 1] == b'.'
                        && end >= 5
                        && bytes[end - 5..end - 1].iter().all(u8::is_ascii_lowercase))));
        if !boundary {
            continue;
        }
        let part = &scan[offset..end];
        if part.to_lowercase().contains(needle) {
            return Some((offset, part));
        }
        if !part.trim().is_empty() {
            seen += 1
        }
        if seen == 12 {
            break;
        }
        offset = end;
    }
    None
}

// Evidence quotes must be complete. Prefer whole notes, then the first matching
// passage. Offsets are in source UTF-16 units, while the compact packet is byte-capped.
pub fn evidence<'a>(
    rows: impl Iterator<Item = &'a Value>,
    query: &str,
    budget: usize,
    capped: bool,
) -> Value {
    let mut packet = json!({"evidence":[]});
    if capped {
        packet["applied_limit"] = json!(100)
    }
    let mut remaining = budget - packet.to_string().len();
    let citations = packet["evidence"].as_array_mut().unwrap();
    let needle = query.to_lowercase();
    for row in rows {
        let (source, raw) = if let Some(sid) = row.get("sessionId") {
            (
                json!({"obsId":row["id"],"sessionId":sid}),
                &row["narrative"],
            )
        } else {
            (row["id"].clone(), &row["content"])
        };
        let text = raw.as_str().unwrap_or_default();
        let scan = prefix(text, 4096, false);
        let mut admit = |offset: usize, quote: &str| {
            let start = offset + quote.len() - quote.trim_start().len();
            let quote = quote.trim();
            if quote.is_empty() || quote.len() > remaining {
                return false;
            }
            let item = json!([source, text[..start].encode_utf16().count(), quote]);
            let size = item.to_string().len() + usize::from(!citations.is_empty());
            if size > remaining {
                return false;
            }
            remaining -= size;
            citations.push(item);
            true
        };
        if scan.len() == text.len() && admit(0, scan) {
            continue;
        }
        if let Some((offset, part)) = passage(text, scan, &needle) {
            admit(offset, part);
        }
    }
    packet
}

pub fn format(
    mut results: Vec<Value>,
    format: &str,
    budget: Option<usize>,
    capped: bool,
    query: &str,
) -> Value {
    let matched = results.len();
    let mut used = 0;
    let mut take = 0;
    let mut clipped = false;
    let mut minimum = None;
    for row in &mut results {
        let cost = tokens(row);
        if let Some(budget) = budget.filter(|b| used + cost > *b) {
            if take == 0 {
                let full = format == "full";
                let target = if full {
                    &mut row["observation"]
                } else {
                    &mut *row
                };
                let title = target["title"].take();
                if full {
                    target["facts"] = json!([]);
                    target["files"] = json!([]);
                    target["concepts"] = json!([]);
                }
                let narrative = if format != "compact" {
                    std::mem::replace(&mut target["narrative"], json!(""))
                } else {
                    Value::Null
                };
                target["title"] = json!("");
                row["content_truncated"] = json!(true);
                let mut base = Units::default();
                serde_json::to_writer(&mut base, &row).expect("counting JSON cannot fail");
                let least = base.0.div_ceil(3);
                if least <= budget {
                    let remaining = budget * 3 - base.0;
                    let text = title.as_str().unwrap_or_default();
                    if format != "compact" {
                        let obs = if full {
                            &mut row["observation"]
                        } else {
                            &mut *row
                        };
                        obs["title"] = json!(prefix(prefix(text, 120, false), remaining, true));
                        let mut cost = Units::default();
                        serde_json::to_writer(&mut cost, &obs["title"])
                            .expect("counting JSON cannot fail");
                        let mut story = narrative.as_str().unwrap_or_default();
                        if !full {
                            if let Some((offset, _)) =
                                passage(story, prefix(story, 4096, false), &query.to_lowercase())
                            {
                                story = story[offset..].trim_start();
                            }
                        }
                        obs["narrative"] = json!(prefix(story, remaining - (cost.0 - 2), true));
                    } else {
                        row["title"] = json!(prefix(text, remaining, true));
                    }
                    used = tokens(row);
                    clipped = true;
                    take = 1;
                } else {
                    if full {
                        row["observation"]["title"] = title
                    } else {
                        row["title"] = title
                    }
                    minimum = Some(least.min(cost));
                }
            }
            break;
        }
        used += cost;
        take += 1;
    }
    let excluded = matched - take;
    let omitted = results[take..]
        .iter()
        .take(10)
        .map(|r| {
            let note = r.get("observation").unwrap_or(r);
            let title = prefix(note["title"].as_str().unwrap_or_default(), 120, false);
            json!({"obsId":r["obsId"],"sessionId":r["sessionId"],"title":title})
        })
        .collect::<Vec<_>>();
    results.truncate(take);
    let mut body = json!({"format":format,"tokens_used":used,"truncated":clipped||excluded>0,"matched_count":matched,
        "excluded_by_budget":excluded,"excluded_results":omitted,"excluded_results_truncated":excluded>10});
    if let Some(v) = budget {
        body["tokens_budget"] = json!(v)
    }
    if let Some(v) = minimum {
        body["minimum_budget"] = json!(v)
    }
    if capped {
        body["applied_limit"] = json!(100)
    }
    if format == "narrative" {
        body["text"] = json!(results
            .iter()
            .enumerate()
            .map(|(i, r)| format!(
                "{}. {}\n{}",
                i + 1,
                r["title"].as_str().unwrap_or_default(),
                r["narrative"].as_str().unwrap_or_default()
            ))
            .collect::<Vec<_>>()
            .join("\n\n"));
    }
    body["results"] = Value::Array(results);
    body
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn estimate_and_clip_using_json_utf16_units() {
        let row = json!({"obsId":"obs_a","sessionId":"s","title":"𝄞汉字\n\"\\\t".repeat(40)});
        assert_eq!(
            tokens(&row),
            row.to_string().encode_utf16().count().div_ceil(3)
        );
        let tiny = format(vec![row.clone(); 12], "compact", Some(1), false, "");
        assert_eq!(tiny["matched_count"], 12);
        assert_eq!(tiny["excluded_results"].as_array().unwrap().len(), 10);
        assert_eq!(tiny["excluded_results_truncated"], true);
        let minimum = tiny["minimum_budget"].as_u64().unwrap() as usize;
        for budget in minimum..minimum + 30 {
            let reply = format(vec![row.clone(); 2], "compact", Some(budget), false, "");
            assert_eq!(reply["results"][0]["content_truncated"], true);
            assert_eq!(reply["excluded_by_budget"], 1);
            assert!(tokens(&reply["results"][0]) <= budget);
            assert_eq!(reply["tokens_used"], tokens(&reply["results"][0]));
        }
    }
}
