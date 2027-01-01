use std::{
    collections::HashSet,
    ffi::OsString,
    io,
    path::{Path, PathBuf},
};

use jiff::{Span, Timestamp, civil::Date, tz::TimeZone};
use serde::Serialize;
use serde_json::{Value, json};

use crate::{
    limits::{coerced, date_seconds, float, json_number, maybe_shown, plain, rounded, shown},
    store::{read_json, truthy, write_atomic},
    usage::{self, Provider, QUARTER, Request},
};

const HOUR: i64 = 3_600_000;
const DAY: i64 = 24 * HOUR;
const REPEAT: f64 = 900_000.0;
const MAX_ROWS: usize = 20_000;
pub const KEEP_DAYS: i64 = 14;

#[derive(Debug, PartialEq)]
pub struct Dirs {
    pub claude: PathBuf,
    pub codex: PathBuf,
    pub gemini: Vec<PathBuf>,
}

pub fn dirs(
    var: impl Fn(&str) -> Option<OsString>,
    home: &Path,
    gemini_usage: Option<&Path>,
) -> Dirs {
    let root = |name, folder: &str| {
        var(name)
            .filter(|value| !value.is_empty())
            .map_or_else(|| home.join(folder), PathBuf::from)
    };
    let mut gemini = vec![home.join(".gemini/tmp")];
    if let Some(file) = gemini_usage.filter(|file| !file.as_os_str().is_empty()) {
        gemini.insert(0, file.to_owned());
    }
    Dirs {
        claude: root("CLAUDE_CONFIG_DIR", ".claude").join("projects"),
        codex: root("CODEX_HOME", ".codex").join("sessions"),
        gemini,
    }
}

#[derive(Default)]
pub struct Seen {
    ids: HashSet<String>,
    last: Option<Value>,
}

impl Seen {
    pub fn next_file(&mut self) {
        self.last = None;
    }
}

fn count(usage: &Value, name: &str) -> f64 {
    usage.get(name).and_then(Value::as_f64).unwrap_or(0.0)
}

fn loose(value: &Value, name: &str) -> f64 {
    coerced(value.get(name))
        .filter(|number| !number.is_nan())
        .unwrap_or(0.0)
}

pub fn tokens(provider: Provider, line: &Value, seen: &mut Seen) -> Option<f64> {
    let kind = line.get("type").and_then(Value::as_str);
    match provider {
        Provider::Claude => {
            let message = line.get("message")?;
            let usage = message.get("usage").filter(|v| truthy(Some(v)))?;
            let id = message.get("id").filter(|v| truthy(Some(v)))?;
            if kind != Some("assistant") || !seen.ids.insert(id.to_string()) {
                return None;
            }
            Some(
                [
                    "input_tokens",
                    "cache_read_input_tokens",
                    "cache_creation_input_tokens",
                    "output_tokens",
                ]
                .iter()
                .map(|name| count(usage, name))
                .sum(),
            )
        }
        Provider::Gemini => {
            if line
                .get("id")
                .and_then(Value::as_str)
                .is_some_and(usage::is_gemini_summary)
            {
                return None;
            }
            let id = line
                .get("id")
                .filter(|v| truthy(Some(v)))
                .map(Value::to_string);
            if id.as_ref().is_some_and(|id| seen.ids.contains(id)) {
                return None;
            }
            let nested = line
                .get("tokens")
                .filter(|v| v.is_object() || v.is_array())
                .filter(|_| kind == Some("gemini"));
            let total = if let Some(tokens) = nested {
                loose(tokens, "input") + loose(tokens, "output") + loose(tokens, "thoughts")
            } else if line.get("provider").and_then(Value::as_str) == Some("gemini")
                || line.get("kind").and_then(Value::as_str) == Some("gemini_usage")
            {
                loose(line, "input") + loose(line, "output")
            } else {
                return None;
            };
            if total == 0.0 {
                return None;
            }
            seen.ids.extend(id);
            Some(total)
        }
        Provider::Codex => {
            let payload = line.get("payload")?;
            if kind != Some("event_msg")
                || payload.get("type").and_then(Value::as_str) != Some("token_count")
            {
                return None;
            }
            let info = payload.get("info")?;
            let usage = info.get("last_token_usage").filter(|v| truthy(Some(v)))?;
            let total = info
                .get("total_token_usage")
                .and_then(|total| total.get("total_tokens"));
            if total.is_some_and(|total| !total.is_null()) && total == seen.last.as_ref() {
                return None;
            }
            seen.last = total.cloned();
            Some(count(usage, "input_tokens") + count(usage, "output_tokens"))
        }
    }
}

#[derive(Debug, PartialEq, Serialize)]
pub struct GeminiWindow {
    pub window_minutes: u32,
    #[serde(serialize_with = "shown")]
    pub used_percent: f64,
    #[serde(serialize_with = "maybe_shown")]
    pub resets_at: Option<f64>,
}

#[derive(Debug, PartialEq, Serialize)]
pub struct GeminiLimits {
    pub primary: Option<GeminiWindow>,
    pub secondary: Option<GeminiWindow>,
    #[serde(serialize_with = "shown")]
    pub at: f64,
}

fn text_of<'a>(value: &'a Value, name: &str) -> &'a str {
    value.get(name).and_then(Value::as_str).unwrap_or_default()
}

#[must_use]
pub fn parse_gemini_limits(payload: &Value, now: f64, zone: &TimeZone) -> Option<GeminiLimits> {
    let groups = payload.pointer("/command/data/groups")?.as_array()?;
    let group = groups
        .iter()
        .find(|group| {
            text_of(group, "name")
                .to_ascii_lowercase()
                .contains("gemini")
        })
        .or_else(|| groups.first())?;
    let buckets = group
        .get("buckets")
        .and_then(Value::as_array)
        .map_or_default(Vec::as_slice);
    let pick = |windows: &[&str], part: &str, minutes| {
        let bucket = buckets.iter().find(|bucket| {
            windows.contains(&text_of(bucket, "window"))
                || text_of(bucket, "id").to_ascii_lowercase().contains(part)
        })?;
        let left = coerced(bucket.get("remaining_fraction")).filter(|left| left.is_finite())?;
        let reset = match bucket.get("reset_time") {
            Some(Value::String(raw)) => date_seconds(raw, zone),
            other => coerced(other),
        }
        .filter(|reset| reset.is_finite());
        let fresh = reset.is_some_and(|reset| reset * 1000.0 < now);
        Some(GeminiWindow {
            window_minutes: minutes,
            used_percent: if fresh {
                0.0
            } else {
                rounded((1.0 - left.clamp(0.0, 1.0)) * 1000.0) / 10.0
            },
            resets_at: reset.filter(|_| !fresh),
        })
    };
    let primary = pick(&["5h"], "5h", 300);
    let secondary = pick(&["weekly", "7d"], "week", 10080);
    (primary.is_some() || secondary.is_some()).then_some(GeminiLimits {
        primary,
        secondary,
        at: now,
    })
}

fn windows(stats: &Value) -> impl Iterator<Item = (Provider, &Value)> {
    Provider::ALL.into_iter().flat_map(move |provider| {
        let limits = stats
            .get(provider.name())
            .and_then(|stats| stats.get("limits"));
        ["primary", "secondary"]
            .into_iter()
            .filter_map(move |name| Some((provider, limits?.get(name)?)))
    })
}

fn from_provider(row: &Value, provider: Provider) -> bool {
    row.get("provider").and_then(Value::as_str) == Some(provider.name())
}

pub struct LimitLog {
    file: PathBuf,
    keep_days: i64,
    rows: Vec<Value>,
    dirty: bool,
}

impl LimitLog {
    #[must_use]
    pub fn open(file: &Path, keep_days: i64) -> Self {
        let rows = match read_json(file) {
            Ok(Some(Value::Array(rows))) => rows
                .into_iter()
                .filter(|row| row.is_object() || row.is_array())
                .collect(),
            _ => Vec::new(),
        };
        Self {
            file: file.to_owned(),
            keep_days,
            rows,
            dirty: false,
        }
    }

    #[must_use]
    pub fn rows(&self) -> &[Value] {
        &self.rows
    }

    pub fn record(&mut self, stats: &Value, now: i64) {
        let at = float(now);
        for (provider, window) in windows(stats) {
            let used = coerced(window.get("used_percent")).filter(|used| used.is_finite());
            let minutes = coerced(window.get("window_minutes"))
                .filter(|minutes| *minutes != 0.0 && !minutes.is_nan());
            let (Some(used), Some(minutes)) = (used, minutes) else {
                continue;
            };
            let number = |row: &Value, name| row.get(name).and_then(Value::as_f64);
            let last =
                self.rows.iter().rev().find(|row| {
                    from_provider(row, provider) && number(row, "window") == Some(minutes)
                });
            if last.is_some_and(|last| {
                number(last, "used") == Some(used)
                    && coerced(last.get("t")).is_some_and(|t| at - t < REPEAT)
            }) {
                continue;
            }
            self.rows.push(json!({
                "t": now,
                "provider": provider.name(),
                "window": json_number(minutes),
                "used": json_number(used),
                "resets": window.get("resets_at"),
            }));
            self.dirty = true;
        }
        let cut = float(now - self.keep_days * DAY);
        let old = |row: &Value| coerced(row.get("t"));
        if self
            .rows
            .first()
            .is_some_and(|row| old(row).is_some_and(|t| t < cut))
        {
            self.rows.retain(|row| old(row).is_some_and(|t| t >= cut));
            self.dirty = true;
        }
        if self.rows.len() > MAX_ROWS {
            self.rows.drain(..self.rows.len() - MAX_ROWS);
            self.dirty = true;
        }
    }

    pub fn save(&mut self) -> io::Result<()> {
        if !self.dirty {
            return Ok(());
        }
        let mut rows = Value::Array(self.rows.clone());
        plain(&mut rows);
        write_atomic(&self.file, &rows.to_string())?;
        self.dirty = false;
        Ok(())
    }
}

#[derive(Debug, Default, PartialEq, Serialize)]
pub struct Hours {
    pub claude: Vec<u64>,
    pub codex: Vec<u64>,
    pub gemini: Vec<u64>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub openrouter: Vec<u64>,
}

#[derive(Debug, Default, PartialEq, Serialize)]
pub struct ClaudeHours {
    pub input: Vec<u64>,
    pub writes: Vec<u64>,
    pub reads: Vec<u64>,
    pub output: Vec<u64>,
}

#[derive(Debug, Default, PartialEq, Serialize)]
pub struct Trend {
    pub start: i64,
    pub days: u32,
    pub hours: Hours,
    #[serde(rename = "claudeUsage")]
    pub claude_usage: ClaudeHours,
    pub reread: Hours,
    #[serde(skip)]
    pub(crate) costs: usage::Costs,
}

fn local(at: i64, zone: &TimeZone) -> Option<jiff::Zoned> {
    Some(Timestamp::from_millisecond(at).ok()?.to_zoned(zone.clone()))
}

fn moment(date: Date, hour: i8, zone: &TimeZone) -> Option<i64> {
    let at = zone.to_zoned(date.at(hour, 0, 0, 0)).ok()?;
    Some(at.timestamp().as_millisecond())
}

fn add(slots: &mut [u64], index: usize, amount: u64) {
    if let Some(slot) = slots.get_mut(index) {
        *slot = slot.saturating_add(amount);
    }
}

#[must_use]
pub fn scan(days: u32, now: i64, zone: &TimeZone, dirs: Dirs, cache: PathBuf) -> Option<Trend> {
    scan_linked(days, now, zone, dirs, cache, &usage::Sessions::default())
}

pub(crate) fn scan_linked(
    days: u32,
    now: i64,
    zone: &TimeZone,
    dirs: Dirs,
    cache: PathBuf,
    sessions: &usage::Sessions,
) -> Option<Trend> {
    let back = Span::new().try_days(i64::from(days) - 1).ok()?;
    let first = local(now, zone)?.date().checked_sub(back).ok()?;
    let start = moment(first, 0, zone)?;
    let length = usize::try_from(days).ok()?.checked_mul(24)?;
    let slot = |quarter: u64| {
        let at = local(i64::try_from(quarter.checked_mul(QUARTER)?).ok()?, zone)?;
        let midnight = moment(at.date(), 0, zone)?;
        let day = (midnight - start + DAY / 2).div_euclid(DAY);
        usize::try_from(day * 24 + i64::from(at.hour()))
            .ok()
            .filter(|index| *index < length)
    };
    let totals = usage::scan_linked(
        &Request {
            start: u64::try_from(start).unwrap_or(0),
            end: u64::try_from(now).unwrap_or(0),
            claude: dirs.claude,
            codex: dirs.codex,
            gemini: dirs.gemini,
            cache,
        },
        sessions,
        |quarter| slot(quarter).map(|i| i / 24),
    );
    let zeros = || vec![0; length];
    let each = || Hours {
        claude: zeros(),
        codex: zeros(),
        gemini: zeros(),
        openrouter: if totals.router.is_empty() {
            Vec::new()
        } else {
            zeros()
        },
    };
    let mut trend = Trend {
        start,
        days,
        hours: each(),
        claude_usage: ClaudeHours {
            input: zeros(),
            writes: zeros(),
            reads: zeros(),
            output: zeros(),
        },
        reread: each(),
        costs: totals.costs,
    };
    for (rows, hours, reread) in [
        (
            &totals.router,
            &mut trend.hours.openrouter,
            &mut trend.reread.openrouter,
        ),
        (
            &totals.claude,
            &mut trend.hours.claude,
            &mut trend.reread.claude,
        ),
        (
            &totals.codex,
            &mut trend.hours.codex,
            &mut trend.reread.codex,
        ),
        (
            &totals.gemini,
            &mut trend.hours.gemini,
            &mut trend.reread.gemini,
        ),
    ] {
        for (quarter, [total, again, ..]) in rows {
            if let Some(index) = slot(*quarter) {
                add(hours, index, *total);
                add(reread, index, *again);
            }
        }
    }
    let claude = &mut trend.claude_usage;
    for (quarter, [_, _, input, writes, reads, output]) in &totals.claude {
        if let Some(index) = slot(*quarter) {
            add(&mut claude.input, index, *input);
            add(&mut claude.writes, index, *writes);
            add(&mut claude.reads, index, *reads);
            add(&mut claude.output, index, *output);
        }
    }
    Some(trend)
}

#[derive(Debug, PartialEq, Serialize)]
pub struct Limit {
    pub provider: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub window: Option<Value>,
    pub label: String,
    #[serde(serialize_with = "shown")]
    pub used: f64,
    #[serde(serialize_with = "shown")]
    pub left: f64,
    pub resets: Value,
    pub series: Vec<[Value; 2]>,
}

#[derive(Debug, PartialEq, Serialize)]
pub struct Summary {
    pub start: i64,
    pub heatmap: Vec<Vec<u64>>,
    pub daily: Vec<u64>,
    pub labels: Vec<String>,
    pub limits: Vec<Limit>,
    pub at: i64,
}

fn same(left: Option<&Value>, right: Option<&Value>) -> bool {
    match (left, right) {
        (None, None) => true,
        (Some(Value::Number(left)), Some(Value::Number(right))) => left.as_f64() == right.as_f64(),
        (Some(Value::Array(_) | Value::Object(_)), _) => false,
        (left, right) => left == right,
    }
}

fn label(window: Option<&Value>) -> String {
    let minutes = coerced(window).unwrap_or(f64::NAN);
    let (amount, unit) = if minutes >= 1440.0 {
        (rounded(minutes / 1440.0), "-day")
    } else {
        (minutes / 60.0, "h")
    };
    format!("{amount}{unit}")
}

#[must_use]
pub fn summarize(
    trend: &Trend,
    samples: &[Value],
    stats: &Value,
    now: i64,
    zone: &TimeZone,
) -> Summary {
    let mut heatmap = Vec::new();
    let mut daily = Vec::new();
    let mut labels = Vec::new();
    let first = local(trend.start, zone).map(|at| at.date());
    let mut date = first;
    for day in 0..usize::try_from(trend.days).unwrap_or(0) {
        let row: Vec<u64> = (day * 24..(day + 1) * 24)
            .map(|index| {
                [
                    &trend.hours.claude,
                    &trend.hours.codex,
                    &trend.hours.gemini,
                    &trend.hours.openrouter,
                ]
                .iter()
                .filter_map(|hours| hours.get(index))
                .sum()
            })
            .collect();
        daily.push(row.iter().sum());
        heatmap.push(row);
        if let Some(shown) = date
            .and_then(|date| moment(date, 12, zone))
            .and_then(|noon| local(noon, zone))
        {
            labels.push(format!(
                "{:02}-{:02}-{:02}",
                shown.year(),
                shown.month(),
                shown.day()
            ));
        }
        date = date.and_then(|date| date.tomorrow().ok());
    }
    let limits = windows(stats)
        .filter(|(_, limit)| truthy(Some(limit)))
        .map(|(provider, limit)| {
            let window = limit.get("window_minutes");
            let used = loose(limit, "used_percent");
            Limit {
                provider: provider.name(),
                window: window.cloned(),
                label: label(window),
                used,
                left: (100.0 - used).max(0.0),
                resets: limit.get("resets_at").cloned().unwrap_or_default(),
                series: samples
                    .iter()
                    .filter(|row| from_provider(row, provider) && same(row.get("window"), window))
                    .map(|row| ["t", "used"].map(|name| row.get(name).cloned().unwrap_or_default()))
                    .collect(),
            }
        })
        .collect();
    Summary {
        start: trend.start,
        heatmap,
        daily,
        labels,
        limits,
        at: now,
    }
}
