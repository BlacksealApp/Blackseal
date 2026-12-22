use std::{collections::HashSet, fmt::Write, io};

use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use crate::{
    limits,
    store::{random, truthy},
    text,
};

const LIMIT: usize = 16_000;
const LOW: usize = 512;
const KEPT: usize = 12;
const SPARE: usize = 200;
const HINT: &str = "Repeat the same arguments with this cursor to continue.";
const LISTS: [&str; 4] = ["hits", "matches", "messages", "tests"];

pub struct Page {
    signature: String,
    refill: bool,
    pub seen: HashSet<String>,
    pub start: u64,
    pub advance: u64,
}

pub enum Step {
    Paused(Value),
    Search { page: Page, left: usize },
}

pub struct Budget {
    left: usize,
    pending: Vec<(String, Page)>,
}

impl Default for Budget {
    fn default() -> Self {
        Self {
            left: LIMIT,
            pending: Vec::new(),
        }
    }
}

fn refuse<T>(message: &str) -> io::Result<T> {
    Err(io::Error::other(message))
}

fn size(value: &Value) -> usize {
    let mut value = value.clone();
    limits::plain(&mut value);
    text::units(&value.to_string())
}

#[must_use]
pub fn key(row: &Value) -> String {
    let mut parts = Value::from(
        ["file", "line", "id", "n"]
            .map(|name| row.get(name).cloned().unwrap_or(Value::Null))
            .to_vec(),
    );
    limits::plain(&mut parts);
    parts.to_string()
}

fn signature(name: &str, args: &Map<String, Value>) -> String {
    let mut params: Vec<(&String, &Value)> =
        args.iter().filter(|(one, _)| *one != "cursor").collect();
    params.sort_by_key(|(one, _)| *one);
    let mut params = json!([name, params]);
    limits::plain(&mut params);
    Sha256::digest(params.to_string())
        .iter()
        .fold(String::new(), |mut hex, byte| {
            write!(hex, "{byte:02x}").ok();
            hex
        })
}

fn cursor() -> String {
    let hex = format!("{:016x}{:016x}", random(), random());
    let part = |from: usize, to: usize| hex.get(from..to).unwrap_or_default();
    format!(
        "{}-{}-4{}-a{}-{}",
        part(0, 8),
        part(8, 12),
        part(13, 16),
        part(17, 20),
        part(20, 32)
    )
}

impl Budget {
    pub fn begin(&mut self, name: &str, args: &Map<String, Value>) -> io::Result<Step> {
        let signature = signature(name, args);
        let given = args.get("cursor").filter(|given| !given.is_null());
        let mut page = match given {
            None => Page {
                signature,
                refill: false,
                seen: HashSet::new(),
                start: 0,
                advance: 0,
            },
            Some(given) => {
                let at = self.pending.iter().position(|(one, page)| {
                    Some(one.as_str()) == given.as_str() && page.signature == signature
                });
                let Some(at) = at else {
                    return refuse(
                        "Invalid continuation. Repeat the original arguments in the same request.",
                    );
                };
                let page = self.pending.remove(at).1;
                if page.refill {
                    self.left = LIMIT;
                }
                page
            }
        };
        if self.left < LOW {
            return Ok(Step::Paused(self.pause(page)));
        }
        page.advance = 0;
        Ok(Step::Search {
            page,
            left: self.left,
        })
    }

    fn next(&mut self, mut page: Page, mut result: Map<String, Value>, refill: bool) -> Value {
        let cursor = cursor();
        page.refill = refill;
        self.pending.push((cursor.clone(), page));
        if self.pending.len() > KEPT {
            self.pending.remove(0);
        }
        result.insert("cursor".into(), cursor.into());
        result.insert("hint".into(), HINT.into());
        result.into()
    }

    fn pause(&mut self, page: Page) -> Value {
        let paused = Map::from_iter([("paused".to_owned(), Value::Bool(true))]);
        self.next(page, paused, true)
    }

    fn spend(&mut self, cost: usize) {
        self.left = self.left.saturating_sub(cost);
    }

    pub fn finish(&mut self, mut page: Page, result: Value) -> io::Result<Value> {
        let field = LISTS
            .into_iter()
            .find(|name| result.get(name).is_some_and(Value::is_array));
        let (mut items, list) = match (field, result) {
            (Some(field), Value::Object(items)) => (items, field),
            (None, Value::Array(rows)) => (
                Map::from_iter([("conversations".to_owned(), Value::Array(rows))]),
                "conversations",
            ),
            (_, result) => {
                let cost = size(&result);
                if cost > LIMIT {
                    return refuse("Result too large. Request fewer lines.");
                }
                if cost > self.left {
                    return Ok(self.pause(page));
                }
                self.spend(cost);
                return Ok(result);
            }
        };
        let rows = match items.get_mut(list).map(Value::take) {
            Some(Value::Array(rows)) => rows,
            _ => Vec::new(),
        };
        items.insert(list.into(), json!([]));
        let mut room = self.left.checked_sub(size(&items.clone().into()) + SPARE);
        let mut cut = false;
        let mut selected = Vec::new();
        for row in rows {
            let id = row.as_str().map_or_else(|| key(&row), str::to_owned);
            if page.seen.contains(&id) {
                continue;
            }
            room = room.and_then(|room| room.checked_sub(size(&row) + 1));
            if room.is_none() {
                cut = true;
                break;
            }
            selected.push(row);
            page.seen.insert(id);
        }
        if (cut || room.is_none()) && selected.is_empty() {
            if self.left == LIMIT {
                return refuse("Result too large. Narrow the requested range.");
            }
            return Ok(self.pause(page));
        }
        let ends = (field == Some("messages"))
            .then(|| Some((selected.first()?.get("n"), selected.last()?.get("n"))))
            .flatten()
            .map(|(from, to)| [("from", from.cloned()), ("to", to.cloned())]);
        items.insert(list.into(), selected.clone().into());
        for (name, end) in ends.into_iter().flatten() {
            match end {
                Some(end) => items.insert(name.into(), end),
                None => items.shift_remove(name),
            };
        }
        let more = field.is_some() && (truthy(items.get("partial")) || truthy(items.get("more")));
        let out = if cut || more {
            if !cut && page.advance > 0 {
                page.start = page.advance;
                page.advance = 0;
                page.seen.clear();
            }
            self.next(page, items, cut)
        } else if field.is_none() {
            selected.into()
        } else {
            items.into()
        };
        self.spend(size(&out));
        Ok(out)
    }
}
