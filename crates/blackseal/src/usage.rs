mod prices;
pub(crate) use prices::{Costs, Sessions};

use std::{
    collections::{BTreeMap, HashMap},
    fs, io,
    path::{Path, PathBuf},
    process::ExitCode,
};

use memchr::{memchr, memmem::Finder, memrchr};
use serde::{Deserialize, Deserializer, Serialize};

use crate::logs::{Digest, Draft, Found, Kind, Saved, hash, refresh};

const DEPTH: u8 = 4;
pub(crate) const QUARTER: u64 = 900_000;

pub(crate) fn is_gemini_summary(id: &str) -> bool {
    let Some((_, tail)) = id
        .strip_prefix("agy:")
        .and_then(|rest| rest.rsplit_once(':'))
    else {
        return false;
    };
    let Some(digits) = tail.strip_prefix('r') else {
        return false;
    };
    !digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_digit())
}

#[derive(Deserialize)]
pub struct Request {
    pub start: u64,
    pub end: u64,
    pub claude: PathBuf,
    pub codex: PathBuf,
    pub gemini: Vec<PathBuf>,
    pub cache: PathBuf,
}

type Buckets = BTreeMap<u64, [u64; 6]>;

#[derive(Default, Serialize)]
pub struct Totals {
    pub claude: Vec<(u64, [u64; 6])>,
    pub codex: Vec<(u64, [u64; 6])>,
    pub gemini: Vec<(u64, [u64; 6])>,
    #[serde(skip)]
    pub(crate) router: Vec<(u64, [u64; 6])>,
    #[serde(skip)]
    pub(crate) costs: Costs,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Provider {
    Claude,
    Codex,
    Gemini,
}

#[derive(Clone, Copy, Default)]
struct Count(u64);

impl<'de> Deserialize<'de> for Count {
    fn deserialize<D: Deserializer<'de>>(given: D) -> Result<Self, D::Error> {
        let value = serde_json::Value::deserialize(given)?;
        Ok(Self(value.as_u64().unwrap_or(0)))
    }
}

#[derive(Deserialize)]
struct ClaudeLine {
    r#type: String,
    timestamp: jiff::Timestamp,
    message: ClaudeMessage,
}

#[derive(Deserialize)]
struct ClaudeMessage {
    model: Option<String>,
    id: String,
    usage: ClaudeUsage,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ClaudeUsage {
    cache_creation: Option<CacheCreation>,
    #[serde(rename = "input_tokens")]
    input: Count,
    #[serde(rename = "cache_creation_input_tokens")]
    writes: Count,
    #[serde(rename = "cache_read_input_tokens")]
    reads: Count,
    #[serde(rename = "output_tokens")]
    output: Count,
}

#[derive(Deserialize)]
struct CacheCreation {
    ephemeral_1h_input_tokens: Option<Count>,
}

#[derive(Deserialize)]
struct Context {
    r#type: String,
    payload: Model,
}

#[derive(Deserialize)]
struct Model {
    model: Option<String>,
}

#[derive(Deserialize)]
struct CodexLine {
    r#type: String,
    timestamp: jiff::Timestamp,
    payload: CodexPayload,
}

#[derive(Deserialize)]
struct CodexPayload {
    r#type: String,
    info: CodexInfo,
}

#[derive(Deserialize)]
struct CodexInfo {
    last_token_usage: CodexUsage,
    total_token_usage: Option<CodexTotal>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct CodexUsage {
    cache_write_input_tokens: Count,
    #[serde(rename = "input_tokens")]
    input: Count,
    #[serde(rename = "cached_input_tokens")]
    reads: Count,
    #[serde(rename = "output_tokens")]
    output: Count,
}

#[derive(Deserialize)]
struct CodexTotal {
    total_tokens: Option<u64>,
}

#[derive(Deserialize)]
struct GeminiLine {
    model: Option<String>,
    timestamp: jiff::Timestamp,
    id: Option<String>,
    r#type: Option<String>,
    provider: Option<String>,
    kind: Option<String>,
    tokens: Option<GeminiTokens>,
    #[serde(default)]
    input: Count,
    #[serde(default)]
    cached: Count,
    #[serde(default)]
    output: Count,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct GeminiTokens {
    input: Count,
    cached: Option<Count>,
    output: Count,
    thoughts: Count,
}

#[derive(Clone, Default)]
struct Row {
    model: String,
    session: u64,
    hour: u64,
    time: u64,
    key: u64,
    input: u64,
    writes: u64,
    reads: u64,
    output: u64,
}

fn key(id: &str) -> u64 {
    if id.is_empty() {
        0
    } else {
        hash(id.as_bytes()).max(1)
    }
}

impl Provider {
    pub const ALL: [Self; 3] = [Self::Claude, Self::Codex, Self::Gemini];

    #[must_use]
    pub fn name(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Gemini => "gemini",
        }
    }

    fn needle(self) -> Finder<'static> {
        Finder::new(match self {
            Self::Claude => "\"usage\"",
            Self::Codex => "\"token_count\"",
            Self::Gemini => "\"timestamp\"",
        })
    }

    fn row(self, line: &[u8], last: &mut Option<u64>) -> Option<Row> {
        let time = |at: jiff::Timestamp| u64::try_from(at.as_millisecond()).ok();
        match self {
            Self::Claude => {
                let line: ClaudeLine = serde_json::from_slice(line).ok()?;
                let usage = line.message.usage;
                (line.r#type == "assistant" && !line.message.id.is_empty()).then_some(Row {
                    time: time(line.timestamp)?,
                    key: key(&line.message.id),
                    model: line.message.model.unwrap_or_default(),
                    hour: usage
                        .cache_creation
                        .and_then(|c| c.ephemeral_1h_input_tokens)
                        .unwrap_or_default()
                        .0,
                    session: 0,
                    input: usage.input.0,
                    writes: usage.writes.0,
                    reads: usage.reads.0,
                    output: usage.output.0,
                })
            }
            Self::Codex => {
                let line: CodexLine = serde_json::from_slice(line).ok()?;
                if line.r#type != "event_msg" || line.payload.r#type != "token_count" {
                    return None;
                }
                let info = line.payload.info;
                let total = info.total_token_usage.and_then(|total| total.total_tokens);
                if total.is_some() && total == *last {
                    return None;
                }
                *last = total;
                Some(Row {
                    time: time(line.timestamp)?,
                    key: 0,
                    input: info.last_token_usage.input.0,
                    writes: info.last_token_usage.cache_write_input_tokens.0,
                    reads: info.last_token_usage.reads.0,
                    output: info.last_token_usage.output.0,
                    ..Row::default()
                })
            }
            Self::Gemini => {
                let line: GeminiLine = serde_json::from_slice(line).ok()?;
                if line.id.as_deref().is_some_and(is_gemini_summary) {
                    return None;
                }
                let ours = line.provider.as_deref() == Some("gemini")
                    || line.kind.as_deref() == Some("gemini_usage");
                let (input, cached, output) = match line.tokens {
                    Some(tokens) if line.r#type.as_deref() == Some("gemini") => (
                        tokens.input.0,
                        tokens.cached.unwrap_or(line.cached).0,
                        tokens.output.0.saturating_add(tokens.thoughts.0),
                    ),
                    _ if ours => (line.input.0, line.cached.0, line.output.0),
                    _ => return None,
                };
                (input > 0 || output > 0).then_some(Row {
                    time: time(line.timestamp)?,
                    key: key(line.id.as_deref().unwrap_or_default()),
                    model: line.model.unwrap_or_default(),
                    session: line
                        .id
                        .as_deref()
                        .and_then(|id| id.strip_prefix("agy:")?.rsplit_once(':'))
                        .map_or(0, |(id, _)| key(id)),
                    hour: 0,
                    input,
                    writes: 0,
                    reads: cached,
                    output,
                })
            }
        }
    }

    fn fuller(self, row: &Row, prior: &Row) -> bool {
        self == Self::Claude && !row.model.is_empty() && self.total(row) > self.total(prior)
    }

    fn total(self, row: &Row) -> u64 {
        let direct = row.input.saturating_add(row.output);
        match self {
            Self::Claude => direct.saturating_add(row.writes).saturating_add(row.reads),
            Self::Codex | Self::Gemini => direct,
        }
    }
}

#[derive(Clone, Default)]
pub struct Spent {
    last: Option<u64>,
    rows: Vec<Row>,
    seen: HashMap<u64, usize>,
    model: String,
}

impl Digest for Spent {
    fn open(&mut self) {
        self.seen = self
            .rows
            .iter()
            .enumerate()
            .filter(|(_, row)| row.key != 0)
            .map(|(i, row)| (row.key, i))
            .collect();
    }

    fn save(&self, draft: &mut Draft) {
        draft.word(self.last.map_or(0, |last| last.saturating_add(1)));
        draft.bytes(self.model.as_bytes());
        draft.list(&self.rows, |draft, row| {
            draft.bytes(row.model.as_bytes());
            draft.word(row.session);
            draft.word(row.hour);
            draft.word(row.time);
            draft.word(row.key);
            draft.word(row.input);
            draft.word(row.writes);
            draft.word(row.reads);
            draft.word(row.output);
        });
    }

    fn load(saved: &mut Saved) -> Option<Self> {
        Some(Self {
            last: saved.word()?.checked_sub(1),
            model: String::from_utf8(saved.bytes()?.to_vec()).ok()?,
            rows: saved.list(|saved| {
                Some(Row {
                    model: String::from_utf8(saved.bytes()?.to_vec()).ok()?,
                    session: saved.word()?,
                    hour: saved.word()?,
                    time: saved.word()?,
                    key: saved.word()?,
                    input: saved.word()?,
                    writes: saved.word()?,
                    reads: saved.word()?,
                    output: saved.word()?,
                })
            })?,
            seen: HashMap::new(),
        })
    }
}

impl Kind for Provider {
    const MAGIC: &'static [u8] = b"BSUSAGE4";
    type Digest = Spent;

    fn block(self, digest: &mut Spent, mut text: &[u8], _: u64) {
        let needle = self.needle();
        let context = Finder::new(r#""turn_context""#);
        if self == Self::Codex {
            for line in text.split(|b| *b == b'\n') {
                if context.find(line).is_some()
                    && let Ok(ctx) = serde_json::from_slice::<Context>(line)
                    && ctx.r#type == "turn_context"
                {
                    digest.model = ctx.payload.model.unwrap_or_default();
                } else if needle.find(line).is_some()
                    && let Some(mut row) = self.row(line, &mut digest.last)
                {
                    row.model.clone_from(&digest.model);
                    digest.rows.push(row);
                }
            }
            return;
        }
        while let Some(hit) = needle.find(text) {
            let (before, after) = text.split_at(hit);
            let from = memrchr(b'\n', before).map_or(0, |end| end + 1);
            let to = hit + memchr(b'\n', after).unwrap_or(after.len());
            let line = text.get(from..to).unwrap_or_default();
            if let Some(row) = self.row(line, &mut digest.last) {
                if let Some(prior) = digest
                    .seen
                    .get(&row.key)
                    .and_then(|i| digest.rows.get_mut(*i))
                {
                    if self.fuller(&row, prior) {
                        *prior = row;
                    }
                } else {
                    if row.key != 0 {
                        digest.seen.insert(row.key, digest.rows.len());
                    }
                    digest.rows.push(row);
                }
            }
            text = text.get(to..).unwrap_or_default();
        }
    }
}

fn find(root: &Path, depth: u8, provider: Provider, found: &mut Vec<Found<Provider>>) {
    let mut entries: Vec<_> = fs::read_dir(root).into_iter().flatten().flatten().collect();
    entries.sort_by_key(fs::DirEntry::file_name);
    for entry in entries {
        if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            if depth > 0 {
                find(&entry.path(), depth - 1, provider, found);
            }
        } else {
            found.extend(Found::at(provider, entry.path()));
        }
    }
}

#[must_use]
pub fn scan(request: &Request) -> Totals {
    scan_linked(request, &Sessions::default(), |_| None)
}

fn file_session(path: &Path, provider: Provider) -> u64 {
    let Some(stem) = path.file_stem().and_then(|name| name.to_str()) else {
        return 0;
    };
    match provider {
        Provider::Claude
            if path
                .parent()
                .and_then(Path::file_name)
                .is_some_and(|dir| dir == "subagents") =>
        {
            path.ancestors()
                .nth(2)
                .and_then(Path::file_name)
                .and_then(|v| v.to_str())
                .map_or(0, key)
        }
        Provider::Codex if stem.starts_with("rollout-") => {
            stem.get(stem.len().saturating_sub(36)..).map_or(0, key)
        }
        _ => key(stem),
    }
}

pub(crate) fn scan_linked(
    request: &Request,
    sessions: &Sessions,
    day: impl Fn(u64) -> Option<usize>,
) -> Totals {
    let mut found = Vec::new();
    let roots = [
        (Provider::Claude, &request.claude),
        (Provider::Codex, &request.codex),
    ];
    let gemini = request.gemini.iter().map(|root| (Provider::Gemini, root));
    for (provider, root) in roots.into_iter().chain(gemini) {
        if let Some(file) = fs::canonicalize(root)
            .ok()
            .and_then(|root| Found::at(provider, root))
        {
            found.push(file);
        } else {
            find(root, DEPTH, provider, &mut found);
        }
    }
    found.retain(|found| found.modified() / 1_000_000 >= request.start);
    let logs = refresh(|| found, &request.cache);
    let mut costs = Costs::default();
    let mut router = Buckets::new();
    let mut total = |provider: Provider| {
        let mut buckets = Buckets::new();
        let mut unique = HashMap::new();
        let mut rows: Vec<(&Row, u64)> = Vec::new();
        for (found, reading) in logs.iter().filter(|(f, _)| f.kind == provider) {
            let session = file_session(&found.path, provider);
            for row in &reading.digest().rows {
                if let Some(prior) = unique.get(&row.key).and_then(|i: &usize| rows.get_mut(*i)) {
                    if provider.fuller(row, prior.0) {
                        *prior = (row, session);
                    }
                } else {
                    if row.key != 0 {
                        unique.insert(row.key, rows.len());
                    }
                    rows.push((row, session));
                }
            }
        }
        for (row, session) in rows {
            if row.time < request.start || row.time > request.end {
                continue;
            }
            let quarter = row.time / QUARTER;
            let via_endpoint =
                day(quarter).is_some_and(|day| costs.record(day, provider, row, sessions, session));
            let total = provider.total(row);
            let bucket = if via_endpoint { &mut router } else { &mut buckets }
                .entry(quarter)
                .or_default();
            let parts = [
                total,
                row.reads.min(total),
                row.input,
                row.writes,
                row.reads,
                row.output,
            ];
            for (sum, part) in bucket.iter_mut().zip(parts) {
                *sum = sum.saturating_add(part);
            }
        }
        buckets.into_iter().collect()
    };
    Totals {
        claude: total(Provider::Claude),
        codex: total(Provider::Codex),
        gemini: total(Provider::Gemini),
        router: router.into_iter().collect(),
        costs,
    }
}

pub fn run() -> ExitCode {
    let answer = serde_json::from_reader(io::stdin().lock())
        .map(|request| scan(&request))
        .and_then(|totals| serde_json::to_writer(io::stdout().lock(), &totals));
    match answer {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{Provider, is_gemini_summary};

    #[test]
    fn gemini_summary_ids_are_detected_and_skipped() {
        assert!(is_gemini_summary("agy:fa7708b6-5bf6:r1"));
        assert!(is_gemini_summary("agy:conv:r12"));
        assert!(!is_gemini_summary("agy:fa7708b6-5bf6:2617"));
        assert!(!is_gemini_summary("agy:r1"));
        assert!(!is_gemini_summary("agy:conv:r"));
        assert!(!is_gemini_summary("agy:conv:rx1"));
        let mut last = None;
        let summary = br#"{"timestamp":"2026-12-29T02:06:13.951Z","kind":"gemini_usage","provider":"gemini","id":"agy:c1:r1","input":268027133,"cached":259419521,"output":1068466}"#;
        let step = br#"{"timestamp":"2026-12-29T02:06:14.000Z","kind":"gemini_usage","provider":"gemini","id":"agy:c1:2617","input":510933,"cached":508550,"output":167}"#;
        assert!(Provider::Gemini.row(summary, &mut last).is_none());
        assert!(Provider::Gemini.row(step, &mut last).is_some());
    }
}
