use std::{
    collections::{BTreeMap, HashMap, HashSet},
    ffi::OsStr,
    fs::{self, File, Metadata, OpenOptions},
    io::{self, Read, Seek, SeekFrom, Write},
    os::unix::{
        ffi::OsStrExt,
        fs::{FileExt, MetadataExt, OpenOptionsExt},
    },
    path::{Path, PathBuf},
    process::ExitCode,
    sync::{
        Mutex, PoisonError,
        atomic::{AtomicUsize, Ordering},
    },
    thread,
};

use memchr::{memchr, memmem::Finder, memrchr};
use serde::{Deserialize, Deserializer, Serialize};

const MAGIC: &[u8] = b"BSUSAGE1";
const CHUNK: u64 = 1 << 20;
const MARK: u64 = 64;
const SAVE_AFTER: u64 = 4 << 20;
const DEPTH: u8 = 4;
const QUARTER: u64 = 900_000;
const THREADS: usize = 8;

#[derive(Deserialize)]
struct Request {
    start: u64,
    end: u64,
    claude: PathBuf,
    codex: PathBuf,
    gemini: Vec<PathBuf>,
    cache: PathBuf,
}

type Buckets = BTreeMap<u64, [u64; 6]>;

#[derive(Default, Serialize)]
struct Totals {
    claude: Vec<(u64, [u64; 6])>,
    codex: Vec<(u64, [u64; 6])>,
    gemini: Vec<(u64, [u64; 6])>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Provider {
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
    id: String,
    usage: ClaudeUsage,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ClaudeUsage {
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

#[derive(Clone, Copy)]
struct Row {
    time: u64,
    key: u64,
    input: u64,
    writes: u64,
    reads: u64,
    output: u64,
}

fn hash(bytes: &[u8]) -> u64 {
    bytes.iter().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(*byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

fn key(id: &str) -> u64 {
    if id.is_empty() {
        0
    } else {
        hash(id.as_bytes()).max(1)
    }
}

impl Provider {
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
                    writes: 0,
                    reads: info.last_token_usage.reads.0,
                    output: info.last_token_usage.output.0,
                })
            }
            Self::Gemini => {
                let line: GeminiLine = serde_json::from_slice(line).ok()?;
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
                    input,
                    writes: 0,
                    reads: cached,
                    output,
                })
            }
        }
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
struct Log {
    inode: u64,
    modified: u64,
    offset: u64,
    mark: u64,
    last: Option<u64>,
    rows: Vec<Row>,
}

struct Found {
    provider: Provider,
    path: PathBuf,
    meta: Metadata,
}

struct Reading {
    log: Log,
    unfinished: Option<Row>,
    read: u64,
}

fn modified(meta: &Metadata) -> u64 {
    u64::try_from(meta.mtime())
        .unwrap_or(0)
        .saturating_mul(1_000_000_000)
        .saturating_add(u64::try_from(meta.mtime_nsec()).unwrap_or(0))
}

fn mark(file: &File, offset: u64) -> io::Result<u64> {
    let mut before = vec![0; usize::try_from(offset.min(MARK)).unwrap_or(0)];
    file.read_exact_at(&mut before, offset.saturating_sub(MARK))?;
    Ok(hash(&before))
}

struct Reader<'a> {
    provider: Provider,
    needle: &'a Finder<'a>,
    seen: HashSet<u64>,
}

impl Reader<'_> {
    fn line(&mut self, line: &[u8], last: &mut Option<u64>) -> Option<Row> {
        self.provider
            .row(line, last)
            .filter(|row| row.key == 0 || self.seen.insert(row.key))
    }

    fn lines(&mut self, mut text: &[u8], log: &mut Log) {
        while let Some(hit) = self.needle.find(text) {
            let (before, after) = text.split_at(hit);
            let from = memrchr(b'\n', before).map_or(0, |end| end + 1);
            let to = hit + memchr(b'\n', after).unwrap_or(after.len());
            let row = self.line(text.get(from..to).unwrap_or_default(), &mut log.last);
            log.rows.extend(row);
            text = text.get(to..).unwrap_or_default();
        }
    }
}

fn read(found: &Found, known: Option<Log>) -> io::Result<Reading> {
    let mut file = File::open(&found.path)?;
    let mut log = known
        .filter(|log| log.inode == found.meta.ino() && log.offset <= found.meta.size())
        .filter(|log| mark(&file, log.offset).is_ok_and(|mark| mark == log.mark))
        .unwrap_or_default();
    log.inode = found.meta.ino();
    log.modified = modified(&found.meta);
    file.seek(SeekFrom::Start(log.offset))?;
    let needle = found.provider.needle();
    let mut reader = Reader {
        provider: found.provider,
        needle: &needle,
        seen: log.rows.iter().map(|row| row.key).collect(),
    };
    let (mut buffer, mut read) = (Vec::new(), 0);
    loop {
        let held = buffer.len();
        let got = (&file).take(CHUNK).read_to_end(&mut buffer)?;
        if got == 0 {
            break;
        }
        read += u64::try_from(got).unwrap_or(0);
        let fresh = buffer.get(held..).unwrap_or_default();
        let Some(end) = memrchr(b'\n', fresh).map(|end| held + end + 1) else {
            continue;
        };
        reader.lines(buffer.get(..end).unwrap_or_default(), &mut log);
        log.offset += u64::try_from(end).unwrap_or(0);
        buffer.drain(..end);
    }
    log.mark = mark(&file, log.offset)?;
    let unfinished = reader.line(&buffer, &mut log.last.clone());
    Ok(Reading {
        log,
        unfinished,
        read,
    })
}

fn find(root: &Path, since: u64, depth: u8, provider: Provider, found: &mut Vec<Found>) {
    let recent = |meta: &Metadata| modified(meta) / 1_000_000 >= since;
    let mut entries: Vec<_> = fs::read_dir(root).into_iter().flatten().flatten().collect();
    entries.sort_by_key(fs::DirEntry::file_name);
    for entry in entries {
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        let path = entry.path();
        if kind.is_dir() && depth > 0 {
            find(&path, since, depth - 1, provider, found);
        } else if kind.is_file()
            && path.as_os_str().as_bytes().ends_with(b".jsonl")
            && let Ok(meta) = entry.metadata()
            && recent(&meta)
        {
            found.push(Found {
                provider,
                path,
                meta,
            });
        }
    }
    if let Ok(meta) = fs::metadata(root)
        && meta.is_file()
        && root.as_os_str().as_bytes().ends_with(b".jsonl")
        && recent(&meta)
    {
        found.push(Found {
            provider,
            path: root.to_path_buf(),
            meta,
        });
    }
}

type Cache = HashMap<PathBuf, Log>;

struct Saved<'a>(&'a [u8]);

impl<'a> Saved<'a> {
    fn take(&mut self, size: usize) -> Option<&'a [u8]> {
        let (taken, rest) = self.0.split_at_checked(size)?;
        self.0 = rest;
        Some(taken)
    }

    fn word(&mut self) -> Option<u64> {
        let (word, rest) = self.0.split_first_chunk()?;
        self.0 = rest;
        Some(u64::from_le_bytes(*word))
    }

    fn size(&mut self) -> Option<usize> {
        usize::try_from(self.word()?).ok()
    }

    fn row(&mut self) -> Option<Row> {
        Some(Row {
            time: self.word()?,
            key: self.word()?,
            input: self.word()?,
            writes: self.word()?,
            reads: self.word()?,
            output: self.word()?,
        })
    }

    fn cache(mut self) -> Option<Cache> {
        let mut cache = Cache::new();
        if self.take(MAGIC.len())? != MAGIC {
            return None;
        }
        while !self.0.is_empty() {
            let size = self.size()?;
            let path = PathBuf::from(OsStr::from_bytes(self.take(size)?));
            let log = Log {
                inode: self.word()?,
                modified: self.word()?,
                offset: self.word()?,
                mark: self.word()?,
                last: self.word()?.checked_sub(1),
                rows: (0..self.size()?)
                    .map(|_| self.row())
                    .collect::<Option<_>>()?,
            };
            cache.insert(path, log);
        }
        Some(cache)
    }
}

fn save(file: &Path, logs: &[(Found, Reading)]) -> io::Result<()> {
    let mut out = MAGIC.to_vec();
    for (found, Reading { log, .. }) in logs {
        let path = found.path.as_os_str().as_bytes();
        let length = |size: usize| u64::try_from(size).unwrap_or(u64::MAX);
        let mut word = |word: u64| out.extend(word.to_le_bytes());
        word(length(path.len()));
        out.extend(path);
        let mut word = |word: u64| out.extend(word.to_le_bytes());
        word(log.inode);
        word(log.modified);
        word(log.offset);
        word(log.mark);
        word(log.last.map_or(0, |last| last.saturating_add(1)));
        word(length(log.rows.len()));
        for row in &log.rows {
            word(row.time);
            word(row.key);
            word(row.input);
            word(row.writes);
            word(row.reads);
            word(row.output);
        }
    }
    let draft = file.with_extension(format!("{}.tmp", std::process::id()));
    let written = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&draft)
        .and_then(|mut draft| draft.write_all(&out))
        .and_then(|()| fs::rename(&draft, file));
    if written.is_err() {
        let _ = fs::remove_file(&draft);
    }
    written
}

fn read_all(found: Vec<Found>, cache: &mut Cache) -> Vec<(Found, Reading)> {
    let (mut done, mut changed) = (Vec::new(), Vec::new());
    for (order, found) in found.into_iter().enumerate() {
        match cache.remove(&found.path) {
            Some(log)
                if log.inode == found.meta.ino()
                    && log.offset == found.meta.size()
                    && log.modified == modified(&found.meta) =>
            {
                let reading = Reading {
                    log,
                    unfinished: None,
                    read: 0,
                };
                done.push((order, (found, reading)));
            }
            known => changed.push(Mutex::new(Some((order, found, known)))),
        }
    }
    changed.sort_by_cached_key(|job| {
        let job = job.lock().unwrap_or_else(PoisonError::into_inner);
        job.as_ref().map(|(_, found, known)| {
            let offset = known.as_ref().map_or(0, |log| log.offset);
            std::cmp::Reverse(found.meta.size().saturating_sub(offset))
        })
    });
    let (next, finished) = (AtomicUsize::new(0), Mutex::new(done));
    let work = || {
        while let Some(job) = changed.get(next.fetch_add(1, Ordering::Relaxed)) {
            let job = job.lock().unwrap_or_else(PoisonError::into_inner).take();
            if let Some((order, found, known)) = job
                && let Ok(reading) = read(&found, known)
            {
                let mut finished = finished.lock().unwrap_or_else(PoisonError::into_inner);
                finished.push((order, (found, reading)));
            }
        }
    };
    thread::scope(|scope| {
        for _ in 1..changed.len().min(THREADS) {
            scope.spawn(work);
        }
        work();
    });
    let mut done = finished
        .into_inner()
        .unwrap_or_else(PoisonError::into_inner);
    done.sort_by_key(|(order, _)| *order);
    done.into_iter().map(|(_, reading)| reading).collect()
}

fn scan(request: &Request) -> Totals {
    let mut found = Vec::new();
    let roots = [
        (Provider::Claude, &request.claude),
        (Provider::Codex, &request.codex),
    ];
    let gemini = request.gemini.iter().map(|root| (Provider::Gemini, root));
    for (provider, root) in roots.into_iter().chain(gemini) {
        find(root, request.start, DEPTH, provider, &mut found);
    }
    let saved = fs::read(&request.cache).ok();
    let cache = saved.as_deref().and_then(|bytes| Saved(bytes).cache());
    let known = cache.is_some();
    let logs = read_all(found, &mut cache.unwrap_or_default());
    let read: u64 = logs.iter().map(|(_, reading)| reading.read).sum();
    if (!known || read > SAVE_AFTER)
        && let Err(error) = save(&request.cache, &logs)
    {
        eprintln!("The usage cache was not saved: {error}");
    }
    let total = |provider: Provider| {
        let (mut buckets, mut seen) = (Buckets::new(), HashSet::new());
        let rows = logs
            .iter()
            .filter(|(found, _)| found.provider == provider)
            .flat_map(|(_, reading)| reading.log.rows.iter().chain(&reading.unfinished));
        for row in rows {
            let first = row.key == 0 || seen.insert(row.key);
            if !first || row.time < request.start || row.time > request.end {
                continue;
            }
            let total = provider.total(row);
            let bucket = buckets.entry(row.time / QUARTER).or_default();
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
