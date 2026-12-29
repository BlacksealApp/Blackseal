use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs::{self, File},
    io::{self, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

use jiff::{Timestamp, tz::TimeZone};
use serde::Serialize;
use serde_json::Value;

use crate::{
    limits::{coerced, date_seconds, float, shown},
    store::{parse, truthy},
    usage::Provider,
};

const MAX_IDS: usize = 5000;
const TAIL: u64 = 4 * 1024 * 1024;
const DAY: i64 = 86_400_000;

#[derive(Debug, PartialEq, Serialize)]
pub struct RateLimits {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub primary: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub secondary: Option<Value>,
    #[serde(serialize_with = "shown")]
    pub at: f64,
}

#[derive(Debug, Default, PartialEq, Serialize)]
pub struct Bucket {
    #[serde(serialize_with = "shown")]
    pub input: f64,
    #[serde(serialize_with = "shown")]
    pub cached: f64,
    #[serde(serialize_with = "shown")]
    pub output: f64,
    pub calls: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limits: Option<RateLimits>,
}

#[derive(Debug, Default, PartialEq, Serialize)]
pub struct Stats {
    pub since: i64,
    pub codex: Bucket,
    pub claude: Bucket,
    pub gemini: Bucket,
}

pub struct Sources {
    pub claude: PathBuf,
    pub codex: PathBuf,
    pub gemini: PathBuf,
    pub gemini_file: Option<PathBuf>,
}

#[derive(Default)]
struct Cursor {
    position: u64,
    rest: Vec<u8>,
    drop_first: bool,
    last: Option<Value>,
}

#[derive(Default)]
struct Ids {
    known: HashSet<String>,
    order: VecDeque<String>,
}

impl Ids {
    fn remember(&mut self, key: String) {
        if self.known.insert(key.clone()) {
            self.order.push_back(key);
        }
        if self.known.len() > MAX_IDS
            && let Some(oldest) = self.order.pop_front()
        {
            self.known.remove(&oldest);
        }
    }
}

pub struct Meter {
    stats: Stats,
    ids: Ids,
    cursors: HashMap<PathBuf, Cursor>,
}

fn count(usage: &Value, name: &str) -> f64 {
    usage.get(name).and_then(Value::as_f64).unwrap_or(0.0)
}

fn loose(value: &Value, name: &str) -> f64 {
    coerced(value.get(name))
        .filter(|number| !number.is_nan())
        .unwrap_or(0.0)
}

fn plain_id(id: &Value) -> String {
    id.as_str().map_or_else(|| id.to_string(), str::to_owned)
}

fn listed(dir: &Path) -> Vec<fs::DirEntry> {
    let mut entries: Vec<_> = fs::read_dir(dir).into_iter().flatten().flatten().collect();
    entries.sort_by_key(fs::DirEntry::file_name);
    entries
}

fn folders(dir: &Path) -> impl Iterator<Item = PathBuf> {
    listed(dir)
        .into_iter()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .map(|entry| entry.path())
}

fn logs(dir: &Path) -> impl Iterator<Item = PathBuf> {
    listed(dir)
        .into_iter()
        .filter(|entry| entry.file_name().to_string_lossy().ends_with(".jsonl"))
        .map(|entry| entry.path())
}

fn day(at: i64, zone: &TimeZone) -> Option<String> {
    let date = Timestamp::from_millisecond(at)
        .ok()?
        .to_zoned(zone.clone())
        .date();
    Some(format!(
        "{}/{:02}/{:02}",
        date.year(),
        date.month(),
        date.day()
    ))
}

impl Meter {
    #[must_use]
    pub fn new(started: i64) -> Self {
        Self {
            stats: Stats {
                since: started,
                ..Stats::default()
            },
            ids: Ids::default(),
            cursors: HashMap::new(),
        }
    }

    #[must_use]
    pub fn stats(&self) -> &Stats {
        &self.stats
    }

    pub fn ingest(
        &mut self,
        provider: Provider,
        line: &Value,
        last: &mut Option<Value>,
        zone: &TimeZone,
    ) {
        let Some(at) = line
            .get("timestamp")
            .and_then(Value::as_str)
            .and_then(|raw| date_seconds(raw, zone))
            .map(|seconds| (seconds * 1000.0).round())
            .filter(|at| *at >= float(self.stats.since))
        else {
            return;
        };
        let kind = line.get("type").and_then(Value::as_str);
        match provider {
            Provider::Codex => {
                if kind == Some("event_msg") {
                    self.codex(line, last, at);
                }
            }
            Provider::Claude => self.claude(line),
            Provider::Gemini => self.gemini(line),
        }
    }

    fn codex(&mut self, line: &Value, last: &mut Option<Value>, at: f64) {
        let Some(payload) = line
            .get("payload")
            .filter(|p| p.get("type").and_then(Value::as_str) == Some("token_count"))
        else {
            return;
        };
        let bucket = &mut self.stats.codex;
        if let Some(limits) = payload.get("rate_limits")
            && truthy(limits.get("primary"))
        {
            bucket.limits = Some(RateLimits {
                primary: limits.get("primary").cloned(),
                secondary: limits.get("secondary").cloned(),
                at,
            });
        }
        let info = payload.get("info");
        let total = info.and_then(|info| info.get("total_token_usage")?.get("total_tokens"));
        let Some(usage) = info
            .and_then(|info| info.get("last_token_usage"))
            .filter(|usage| truthy(Some(usage)))
        else {
            return;
        };
        if total.is_some_and(|total| !total.is_null()) && total == last.as_ref() {
            return;
        }
        *last = total.cloned();
        bucket.input += count(usage, "input_tokens");
        bucket.cached += count(usage, "cached_input_tokens");
        bucket.output += count(usage, "output_tokens");
        bucket.calls += 1;
    }

    fn claude(&mut self, line: &Value) {
        let message = line.get("message");
        let usage = message
            .and_then(|m| m.get("usage"))
            .filter(|usage| truthy(Some(usage)));
        let id = message
            .and_then(|m| m.get("id"))
            .filter(|id| truthy(Some(id)));
        let (Some(usage), Some(id)) = (usage, id) else {
            return;
        };
        let key = id.to_string();
        if line.get("type").and_then(Value::as_str) != Some("assistant")
            || self.ids.known.contains(&key)
        {
            return;
        }
        self.ids.remember(key);
        let reads = count(usage, "cache_read_input_tokens");
        let bucket = &mut self.stats.claude;
        bucket.input +=
            count(usage, "input_tokens") + reads + count(usage, "cache_creation_input_tokens");
        bucket.cached += reads;
        bucket.output += count(usage, "output_tokens");
        bucket.calls += 1;
    }

    fn gemini(&mut self, line: &Value) {
        let raw_id = line
            .get("id")
            .filter(|id| truthy(Some(id)))
            .map(plain_id);
        if raw_id
            .as_deref()
            .is_some_and(crate::usage::is_gemini_summary)
        {
            return;
        }
        let key = raw_id.map(|id| Value::from(format!("g:{id}")).to_string());
        if key.as_ref().is_some_and(|key| self.ids.known.contains(key)) {
            return;
        }
        let kind = line.get("type").and_then(Value::as_str);
        let tokens = line
            .get("tokens")
            .filter(|tokens| tokens.is_object() || tokens.is_array());
        let (input, cached, output) = match tokens {
            Some(tokens) if kind == Some("gemini") => (
                loose(tokens, "input"),
                loose(tokens, "cached"),
                loose(tokens, "output") + loose(tokens, "thoughts"),
            ),
            _ if line.get("provider").and_then(Value::as_str) == Some("gemini")
                || line.get("kind").and_then(Value::as_str) == Some("gemini_usage") =>
            {
                (
                    loose(line, "input"),
                    loose(line, "cached"),
                    loose(line, "output"),
                )
            }
            _ => return,
        };
        if input == 0.0 && output == 0.0 {
            return;
        }
        if let Some(key) = key {
            self.ids.remember(key);
        }
        let bucket = &mut self.stats.gemini;
        bucket.input += input;
        bucket.cached += cached.min(input);
        bucket.output += output;
        bucket.calls += 1;
    }

    fn scan(
        &mut self,
        file: PathBuf,
        provider: Provider,
        zone: &TimeZone,
        seen: &mut HashSet<PathBuf>,
    ) -> io::Result<()> {
        let data = fs::metadata(&file)?;
        let modified = data.modified()?.duration_since(UNIX_EPOCH);
        let started = u128::try_from(self.stats.since).unwrap_or(0);
        if modified.map_or(0, |age| age.as_nanos()) < started * 1_000_000 {
            return Ok(());
        }
        seen.insert(file.clone());
        let size = data.len();
        let mut cursor = self.cursors.remove(&file).unwrap_or_else(|| {
            let position = size.saturating_sub(TAIL);
            Cursor {
                position,
                drop_first: position > 0,
                ..Cursor::default()
            }
        });
        if size < cursor.position {
            cursor = Cursor::default();
        }
        let read = self.read(&file, size, &mut cursor, provider, zone);
        self.cursors.insert(file, cursor);
        read
    }

    fn read(
        &mut self,
        file: &Path,
        size: u64,
        cursor: &mut Cursor,
        provider: Provider,
        zone: &TimeZone,
    ) -> io::Result<()> {
        if size <= cursor.position {
            return Ok(());
        }
        let mut source = File::open(file)?;
        source.seek(SeekFrom::Start(cursor.position))?;
        let mut text = std::mem::take(&mut cursor.rest);
        let read = source
            .take(TAIL.min(size - cursor.position))
            .read_to_end(&mut text)?;
        cursor.position += u64::try_from(read).unwrap_or(0);
        let mut rows: Vec<&[u8]> = text.split(|byte| *byte == b'\n').collect();
        cursor.rest = rows.pop().unwrap_or_default().to_vec();
        let skipped = usize::from(cursor.drop_first && !rows.is_empty());
        cursor.drop_first = false;
        for row in rows.into_iter().skip(skipped) {
            if let Ok(Some(line)) = parse(&String::from_utf8_lossy(row)) {
                self.ingest(provider, &line, &mut cursor.last, zone);
            }
        }
        Ok(())
    }

    pub fn tick(&mut self, sources: &Sources, now: i64, zone: &TimeZone) -> &Stats {
        let mut files = Vec::new();
        let mut days: Vec<String> = Vec::new();
        for at in [now, now - DAY, now + DAY] {
            if let Some(day) = day(at, zone)
                && !days.contains(&day)
            {
                days.push(day);
            }
        }
        for day in days {
            files.extend(logs(&sources.codex.join(day)).map(|file| (file, Provider::Codex)));
        }
        for dir in folders(&sources.claude) {
            files.extend(logs(&dir).map(|file| (file, Provider::Claude)));
        }
        files.extend(
            sources
                .gemini_file
                .iter()
                .map(|file| (file.clone(), Provider::Gemini)),
        );
        for dir in folders(&sources.gemini) {
            files.extend(logs(&dir.join("chats")).map(|file| (file, Provider::Gemini)));
        }
        let mut seen = HashSet::new();
        for (file, provider) in files {
            self.scan(file, provider, zone, &mut seen).ok();
        }
        self.cursors.retain(|file, _| seen.contains(file));
        &self.stats
    }
}
