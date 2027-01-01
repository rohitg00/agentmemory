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

pub fn format(mut results: Vec<Value>, format: &str, budget: Option<usize>, capped: bool) -> Value {
    let matched = results.len();
    let mut used = 0;
    let mut take = 0;
    let mut clipped = false;
    let mut minimum = None;
    for row in &mut results {
        let cost = tokens(row);
        if let Some(budget) = budget.filter(|b| used + cost > *b) {
            if take == 0 {
                let title = row["title"].take();
                row["title"] = json!("");
                row["content_truncated"] = json!(true);
                let mut base = Units::default();
                serde_json::to_writer(&mut base, &row).expect("counting JSON cannot fail");
                let least = base.0.div_ceil(3);
                if least <= budget {
                    row["title"] = json!(prefix(
                        title.as_str().unwrap_or_default(),
                        budget * 3 - base.0,
                        true
                    ));
                    used = tokens(row);
                    clipped = true;
                    take = 1;
                } else {
                    row["title"] = title;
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
            let title = prefix(r["title"].as_str().unwrap_or_default(), 120, false);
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
        let tiny = format(vec![row.clone(); 12], "compact", Some(1), false);
        assert_eq!(tiny["matched_count"], 12);
        assert_eq!(tiny["excluded_results"].as_array().unwrap().len(), 10);
        assert_eq!(tiny["excluded_results_truncated"], true);
        let minimum = tiny["minimum_budget"].as_u64().unwrap() as usize;
        for budget in minimum..minimum + 30 {
            let reply = format(vec![row.clone(); 2], "compact", Some(budget), false);
            assert_eq!(reply["results"][0]["content_truncated"], true);
            assert_eq!(reply["excluded_by_budget"], 1);
            assert!(tokens(&reply["results"][0]) <= budget);
            assert_eq!(reply["tokens_used"], tokens(&reply["results"][0]));
        }
    }
}
