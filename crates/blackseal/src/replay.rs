use std::{
    collections::HashSet,
    env,
    ffi::OsString,
    fs::{self, File},
    io::{BufRead, BufReader, Read},
    path::{Path, PathBuf},
    process::Command,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use jiff::{Timestamp, Zoned, tz::TimeZone};
use serde_json::{Map, Value, json};

use crate::{
    chat::{Act, Chat, Event, Place, Provider, Setup},
    docket, history,
    limits::{date_seconds, json_number},
    store::{parse, truthy},
    text::units,
    workspace,
    worktree::capture,
};

const MAX_TURNS: usize = 40;
const MAX_BYTES: usize = 3 * 1024 * 1024;
const MAX_FILE: u64 = 200 * 1024 * 1024;
const FIRST_LINE: u64 = 4 * 1024 * 1024 + 65536;
const CODEX_DAYS: i64 = 14;
const LSOF_WAIT: Duration = Duration::from_secs(3);
const ELIDED: &str = "Earlier messages in this session aren't shown";
pub const LSOF: &str = "/usr/sbin/lsof";

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Replay {
    pub events: Vec<Value>,
    pub usage: Option<Value>,
    pub model: Option<String>,
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or_default()
}

fn list<'a>(value: &'a Value, key: &str) -> &'a [Value] {
    value
        .get(key)
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

fn set<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    value.get(key).filter(|found| truthy(Some(found)))
}

fn copy(from: &Value, to: &mut Map<String, Value>, keys: &[(&str, &str)]) {
    for (source, target) in keys {
        if let Some(value) = from.get(source) {
            to.insert((*target).to_owned(), value.clone());
        }
    }
}

fn moment(value: Option<&Value>) -> Option<f64> {
    match value? {
        Value::Number(number) => number.as_f64(),
        Value::String(raw) => {
            date_seconds(raw, &TimeZone::UTC).map(|seconds| (seconds * 1000.0).round())
        }
        _ => None,
    }
}

fn number(value: Option<f64>) -> Value {
    value.map_or(Value::Null, json_number)
}

fn event(kind: &str, value: Value, at: Option<f64>) -> Value {
    let fields = [("kind", kind.into()), ("value", value), ("at", number(at))];
    let fields = fields.into_iter();
    Value::Object(fields.map(|(key, field)| (key.to_owned(), field)).collect())
}

#[derive(Default)]
struct Recorder {
    out: Vec<Value>,
    turn: Option<f64>,
    last: Option<f64>,
}

impl Recorder {
    fn push(&mut self, kind: &str, value: Value, when: Option<f64>) {
        self.last = when.or(self.last);
        self.out.push(event(kind, value, self.last));
    }

    fn user(&mut self, said: &str, when: Option<f64>) {
        self.close(None);
        self.turn = when;
        self.push("user", json!({ "text": said }), when);
    }

    fn close(&mut self, ms: Option<f64>) {
        let Some(turn) = self.turn.take() else {
            return;
        };
        let span = ms.or_else(|| self.last.map(|last| last - turn));
        let at = self.last.unwrap_or(turn);
        self.out
            .push(event("turn", json!({ "ms": number(span) }), Some(at)));
    }
}

#[must_use]
pub fn trim(mut events: Vec<Value>) -> Vec<Value> {
    let starts: Vec<usize> = events
        .iter()
        .enumerate()
        .filter(|(_, event)| text(event, "kind") == "user")
        .map(|(n, _)| n)
        .collect();
    let recent = starts.len().checked_sub(MAX_TURNS + 1);
    let mut from = recent
        .and_then(|before| starts.get(before + 1))
        .copied()
        .unwrap_or(0);
    let mut size = 0;
    for (n, event) in events.iter().enumerate().skip(from).rev() {
        size += units(&event.to_string());
        if size > MAX_BYTES {
            from = starts
                .iter()
                .copied()
                .find(|&start| start > n)
                .unwrap_or(n + 1);
            break;
        }
    }
    if from > 0 {
        let mut kept = events.split_off(from.min(events.len()));
        let at = kept.first().and_then(|first| first.get("at")).cloned();
        kept.insert(0, json!({ "kind": "note", "value": ELIDED, "at": at }));
        return kept;
    }
    events
}

fn user_text(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(said)) => said.clone(),
        Some(Value::Array(blocks)) => {
            if blocks.iter().any(|b| text(b, "type") == "tool_result") {
                return String::new();
            }
            let texts: Vec<&str> = blocks
                .iter()
                .filter(|b| text(b, "type") == "text")
                .filter_map(|b| b.get("text").and_then(Value::as_str))
                .collect();
            texts.join("\n")
        }
        _ => String::new(),
    }
}

fn emitted(chat: &mut Chat) -> Vec<(String, Value)> {
    let events = chat.take().into_iter().filter_map(|act| {
        let Act::Event(event) = act else {
            return None;
        };
        if let Event::Model(model) = event {
            return Some(("model".to_owned(), Value::String(model)));
        }
        let Ok(Value::Object(mut fields)) = serde_json::to_value(event) else {
            return None;
        };
        let value = fields.shift_remove("value").unwrap_or_default();
        match fields.shift_remove("kind")? {
            Value::String(kind) => Some((kind, value)),
            _ => None,
        }
    });
    events.collect()
}

fn timed(kind: &str, value: &mut Value, when: Option<f64>, prev: Option<f64>) {
    let Some(prev) = prev else {
        return;
    };
    if kind != "think" || !truthy(value.get("done")) {
        return;
    }
    if let Some(fields) = value.as_object_mut() {
        let ms = (when.unwrap_or(0.0) - prev).max(0.0);
        fields.insert("ms".to_owned(), json_number(ms));
    }
}

#[derive(Debug)]
pub struct ClaudeFeeder {
    chat: Chat,
    when: Option<f64>,
    prev: Option<f64>,
    usage: Map<String, Value>,
    used: bool,
    model: Option<String>,
}

impl ClaudeFeeder {
    #[must_use]
    pub fn new(cwd: &str, home: &str, model: Option<&str>) -> Self {
        let setup = Setup {
            place: Place {
                cwd: cwd.to_owned(),
                home: home.to_owned(),
            },
            model: model.map(str::to_owned),
            ..Setup::default()
        };
        Self {
            chat: Chat::open(Provider::Claude, setup),
            when: None,
            prev: None,
            usage: Map::new(),
            used: false,
            model: None,
        }
    }

    #[must_use]
    pub fn usage(&self) -> Option<Value> {
        self.used.then(|| Value::Object(self.usage.clone()))
    }

    #[must_use]
    pub fn model(&self) -> Option<&str> {
        self.model.as_deref()
    }

    pub fn feed(&mut self, record: &Value) -> Vec<Value> {
        let hidden = ["isSidechain", "isMeta", "isCompactSummary"];
        if !record.is_object() || hidden.iter().any(|key| set(record, key).is_some()) {
            return Vec::new();
        }
        let at = moment(record.get("timestamp"));
        self.prev = self.when.or(at);
        self.when = at.or(self.when);
        match text(record, "type") {
            "system" if text(record, "subtype") == "compact_boundary" => self.parse(record),
            "assistant" => {
                let model = record.get("message").map_or("", |m| text(m, "model"));
                if !model.is_empty() && model != "<synthetic>" {
                    self.model = Some(model.to_owned());
                }
                self.parse(record)
            }
            "user" => self.user(record),
            _ => Vec::new(),
        }
    }

    fn user(&mut self, record: &Value) -> Vec<Value> {
        let said = user_text(record.get("message").and_then(|m| m.get("content")));
        if said.is_empty() {
            let mut record = record.clone();
            if let Some(fields) = record.as_object_mut() {
                match fields.get("toolUseResult").cloned() {
                    Some(result) => fields.insert("tool_use_result".to_owned(), result),
                    None => fields.shift_remove("tool_use_result"),
                };
            }
            return self.parse(&record);
        }
        if said.starts_with("[Request interrupted by user") {
            return vec![event("note", "Interrupted".into(), self.when)];
        }
        if history::noise(&said) {
            return Vec::new();
        }
        let said = history::clean(said);
        if said.is_empty() {
            return Vec::new();
        }
        vec![event("user", json!({ "text": said }), self.when)]
    }

    fn parse(&mut self, record: &Value) -> Vec<Value> {
        self.chat.line(record, 0);
        let mut out = Vec::new();
        for (kind, mut value) in emitted(&mut self.chat) {
            match kind.as_str() {
                "usage" => self.merge(value),
                "model" => self.model = value.as_str().map(str::to_owned),
                "text" | "think" | "tool" | "todos" | "note" => {
                    timed(&kind, &mut value, self.when, self.prev);
                    out.push(event(&kind, value, self.when));
                }
                _ => {}
            }
        }
        out
    }

    fn merge(&mut self, value: Value) {
        let Value::Object(fields) = value else {
            return;
        };
        let cost_only = fields.contains_key("cost");
        self.used = true;
        for (key, value) in fields {
            if !(cost_only && value.is_null()) {
                self.usage.insert(key, value);
            }
        }
    }
}

#[must_use]
pub fn claude_events(records: &[Value], cwd: &str, home: &str, model: Option<&str>) -> Replay {
    let mut feeder = ClaudeFeeder::new(cwd, home, model);
    let mut recorder = Recorder::default();
    for record in records {
        for event in feeder.feed(record) {
            let when = event.get("at").and_then(Value::as_f64);
            let value = event.get("value").cloned().unwrap_or_default();
            match text(&event, "kind") {
                "user" => recorder.user(text(&value, "text"), when),
                kind => recorder.push(kind, value, when),
            }
        }
    }
    recorder.close(None);
    Replay {
        events: trim(recorder.out),
        usage: feeder.usage(),
        model: feeder.model,
    }
}

fn codex_action(action: &Value) -> Value {
    let kind = match text(action, "type") {
        "list_files" => "listFiles",
        kind @ ("read" | "search") => kind,
        _ => "unknown",
    };
    let mut out = Map::new();
    out.insert("type".to_owned(), kind.into());
    if let Some(path) = set(action, "path").or_else(|| action.get("name")) {
        out.insert("path".to_owned(), path.clone());
    }
    copy(action, &mut out, &[("cmd", "command")]);
    Value::Object(out)
}

fn word(value: &Value) -> String {
    match value {
        Value::String(word) => word.clone(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

fn command_line(command: Option<&Value>) -> String {
    match command {
        Some(Value::Array(words)) => match words.as_slice() {
            [shell, _, script] if word(shell).ends_with("sh") => word(script),
            words => words.iter().map(word).collect::<Vec<_>>().join(" "),
        },
        other => other
            .filter(|value| truthy(Some(value)))
            .map_or_else(String::new, word),
    }
}

fn change(path: &str, change: &Value) -> Value {
    let diff = set(change, "unified_diff").cloned().unwrap_or_else(|| {
        let content = set(change, "content").map_or_else(String::new, word);
        let content = content.strip_suffix('\n').unwrap_or(&content);
        let sign = if text(change, "type") == "delete" {
            '-'
        } else {
            '+'
        };
        let lines: Vec<String> = content
            .split('\n')
            .map(|line| format!("{sign}{line}"))
            .collect();
        lines.join("\n").into()
    });
    let mut kind = Map::new();
    copy(change, &mut kind, &[("type", "type")]);
    json!({ "path": path, "kind": kind, "diff": diff })
}

fn codex_item(item: &Value) -> Option<Value> {
    let or = |key, empty: Value| set(item, key).cloned().unwrap_or(empty);
    let mut out = Map::new();
    let kind = match text(item, "type") {
        "AgentMessage" => {
            let said: String = list(item, "content")
                .iter()
                .map(|part| text(part, "text"))
                .collect();
            out.insert("text".to_owned(), said.into());
            "agentMessage"
        }
        "Reasoning" => {
            out.insert("summary".to_owned(), or("summary_text", json!([])));
            out.insert("content".to_owned(), or("raw_content", json!([])));
            "reasoning"
        }
        "CommandExecution" => {
            let actions: Vec<Value> = list(item, "parsed_cmd").iter().map(codex_action).collect();
            let exit = item.get("exit_code").cloned().unwrap_or_default();
            out.insert(
                "command".to_owned(),
                command_line(item.get("command")).into(),
            );
            out.insert("commandActions".to_owned(), actions.into());
            out.insert(
                "aggregatedOutput".to_owned(),
                or("aggregated_output", "".into()),
            );
            out.insert("exitCode".to_owned(), exit);
            copy(item, &mut out, &[("status", "status")]);
            "commandExecution"
        }
        "FileChange" => {
            let changes: Vec<Value> = item
                .get("changes")
                .and_then(Value::as_object)
                .into_iter()
                .flatten()
                .map(|(path, entry)| change(path, entry))
                .collect();
            copy(item, &mut out, &[("status", "status")]);
            out.insert("changes".to_owned(), changes.into());
            "fileChange"
        }
        "McpToolCall" => {
            let keys = ["server", "tool", "arguments", "status", "result", "error"];
            copy(item, &mut out, &keys.map(|key| (key, key)));
            "mcpToolCall"
        }
        "WebSearch" => {
            copy(item, &mut out, &[("query", "query")]);
            "webSearch"
        }
        "ContextCompaction" => "contextCompaction",
        _ => return None,
    };
    out.insert("type".to_owned(), kind.into());
    copy(item, &mut out, &[("id", "id")]);
    Some(Value::Object(out))
}

fn duration(payload: &Value) -> Option<f64> {
    let ms = match payload.get("duration_ms")? {
        Value::Number(ms) => ms.as_f64(),
        Value::String(ms) => docket::number(ms),
        _ => None,
    };
    ms.filter(|ms| ms.is_finite() && *ms != 0.0)
}

struct Codex {
    chat: Chat,
    recorder: Recorder,
    when: Option<f64>,
    prev: Option<f64>,
    usage: Option<Value>,
    model: Option<String>,
    window: Option<i64>,
    items: usize,
}

impl Codex {
    fn item(&mut self, payload: &Value, at: Option<f64>) {
        self.prev = self.when.or(at);
        self.when = at.or(self.when);
        self.items += 1;
        let item = payload.get("item").unwrap_or(&Value::Null);
        if text(item, "type") == "UserMessage" {
            let said: Vec<&str> = list(item, "content")
                .iter()
                .filter(|part| text(part, "type") == "text")
                .map(|part| text(part, "text"))
                .collect();
            let said = history::clean(said.join("\n"));
            if !said.is_empty() && !history::noise(&said) && !said.starts_with("# AGENTS.md") {
                self.recorder.user(&said, self.when);
            }
            return;
        }
        let Some(item) = codex_item(item) else {
            return;
        };
        self.chat.item(&item, 0);
        for (kind, mut value) in emitted(&mut self.chat) {
            if matches!(kind.as_str(), "text" | "think" | "tool" | "note") {
                timed(&kind, &mut value, self.when, self.prev);
                self.recorder.push(&kind, value, self.when);
            }
        }
    }

    fn record(&mut self, record: &Value) {
        let payload = record.get("payload").unwrap_or(&Value::Null);
        let at = moment(record.get("timestamp"));
        match (text(record, "type"), text(payload, "type")) {
            ("event_msg", "item_completed") => self.item(payload, at),
            ("event_msg", "task_complete") => self.recorder.close(duration(payload)),
            ("event_msg", "turn_aborted") => {
                self.recorder.push("note", "Interrupted".into(), at);
                self.recorder.close(duration(payload));
            }
            ("event_msg", "token_count") => {
                if let Some(info) = set(payload, "info") {
                    self.window = info
                        .get("model_context_window")
                        .and_then(Value::as_i64)
                        .filter(|size| *size > 0)
                        .or(self.window);
                    self.usage = Some(tokens(info, self.window));
                }
            }
            ("event_msg", "thread_settings_applied") => {
                let model = payload
                    .get("thread_settings")
                    .map_or("", |s| text(s, "model"));
                if !model.is_empty() && self.model.as_deref() != Some(model) {
                    self.window = None;
                    self.model = Some(model.to_owned());
                }
            }
            ("response_item", "function_call") if text(payload, "name") == "update_plan" => {
                if let Some(todos) = plan(text(payload, "arguments")) {
                    self.recorder.push("todos", todos, at);
                }
            }
            _ => {}
        }
    }
}

fn tokens(info: &Value, window: Option<i64>) -> Value {
    let mut usage = Map::new();
    if let Some(last) = info.get("last_token_usage") {
        copy(last, &mut usage, &[("total_tokens", "used")]);
    }
    if let Some(size) = window {
        usage.insert("window".into(), size.into());
    }
    Value::Object(usage)
}

fn plan(arguments: &str) -> Option<Value> {
    let given = parse(arguments).ok()??;
    let steps = given.get("plan")?.as_array()?;
    let todos = steps.iter().map(|step| {
        (!step.is_null()).then(|| {
            let mut todo = Map::new();
            let said = set(step, "step").map_or_else(String::new, word);
            todo.insert("text".to_owned(), said.into());
            copy(step, &mut todo, &[("status", "status")]);
            Value::Object(todo)
        })
    });
    todos.collect::<Option<Vec<_>>>().map(Value::Array)
}

fn old_events(records: &[Value]) -> Vec<Value> {
    let mut recorder = Recorder::default();
    let messages = records
        .iter()
        .filter_map(|record| history::codex_message(record.to_string().as_bytes()));
    for (n, message) in messages.enumerate() {
        let at = moment(message.at.map(Value::String).as_ref());
        if message.user {
            recorder.user(&message.text, at);
        } else {
            let value = json!({ "id": format!("m{n}"), "text": message.text });
            recorder.push("text", value, at);
        }
    }
    recorder.close(None);
    recorder.out
}

#[must_use]
pub fn codex_events(records: &[Value], cwd: &str, home: &str) -> Replay {
    let setup = Setup {
        place: Place {
            cwd: cwd.to_owned(),
            home: home.to_owned(),
        },
        ..Setup::default()
    };
    let mut codex = Codex {
        chat: Chat::open(Provider::Codex, setup),
        recorder: Recorder::default(),
        when: None,
        prev: None,
        usage: None,
        model: None,
        window: None,
        items: 0,
    };
    drop(codex.chat.take());
    for record in records {
        codex.record(record);
    }
    codex.recorder.close(None);
    let events = if codex.items == 0 {
        old_events(records)
    } else {
        codex.recorder.out
    };
    Replay {
        events: trim(events),
        usage: codex.usage,
        model: codex.model,
    }
}

#[must_use]
pub fn lines(file: &Path) -> Vec<Value> {
    if fs::metadata(file).map_or(true, |found| found.len() > MAX_FILE) {
        return Vec::new();
    }
    let Ok(bytes) = fs::read(file) else {
        return Vec::new();
    };
    String::from_utf8_lossy(&bytes)
        .split('\n')
        .filter_map(|line| parse(line).ok().flatten())
        .filter(Value::is_object)
        .collect()
}

#[must_use]
pub fn events(
    provider: Provider,
    file: &Path,
    cwd: &str,
    home: &str,
    model: Option<&str>,
) -> Replay {
    let records = lines(file);
    match provider {
        Provider::Antigravity => Replay {
            events: trim(records),
            ..Replay::default()
        },
        Provider::Claude => claude_events(&records, cwd, home, model),
        Provider::Codex => codex_events(&records, cwd, home),
    }
}

#[derive(Clone, Debug, Default)]
pub struct Dirs {
    pub claude: PathBuf,
    pub codex: PathBuf,
    pub antigravity: Option<PathBuf>,
}

impl Dirs {
    #[must_use]
    pub fn new(home: &Path, env: impl Fn(&str) -> Option<OsString>) -> Self {
        let dir = |name, fallback| {
            env(name)
                .filter(|value| !value.is_empty())
                .map_or_else(|| home.join(fallback), PathBuf::from)
        };
        Self {
            claude: dir("CLAUDE_CONFIG_DIR", ".claude"),
            codex: dir("CODEX_HOME", ".codex"),
            antigravity: None,
        }
    }

    #[must_use]
    pub fn from_env(home: &Path) -> Self {
        Self::new(home, |name| env::var_os(name))
    }
}

fn name_of(provider: Provider) -> &'static str {
    match provider {
        Provider::Claude => "claude",
        Provider::Codex => "codex",
        Provider::Antigravity => "antigravity",
    }
}

fn slug(cwd: &str) -> String {
    cwd.chars()
        .flat_map(|c| {
            let kept = c.is_ascii_alphanumeric();
            std::iter::repeat_n(
                if kept { c } else { '-' },
                if kept { 1 } else { c.len_utf16() },
            )
        })
        .collect()
}

fn entries(dir: &Path) -> Vec<fs::DirEntry> {
    let Ok(found) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut found: Vec<_> = found.flatten().collect();
    found.sort_by_key(fs::DirEntry::file_name);
    found
}

fn newest_first(dir: &Path) -> Vec<PathBuf> {
    let folders = entries(dir)
        .into_iter()
        .rev()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .map(|entry| entry.path());
    folders.collect()
}

fn rollout(id: &str, codex: &Path) -> Option<PathBuf> {
    let ending = format!("-{id}.jsonl");
    newest_first(&codex.join("sessions"))
        .into_iter()
        .flat_map(|year| newest_first(&year))
        .flat_map(|month| newest_first(&month))
        .find_map(|day| {
            entries(&day)
                .into_iter()
                .find(|entry| entry.file_name().to_string_lossy().ends_with(&ending))
                .map(|entry| entry.path())
        })
}

fn millis(time: SystemTime) -> f64 {
    time.duration_since(UNIX_EPOCH)
        .map_or(0.0, |since| since.as_secs_f64() * 1000.0)
}

#[derive(Clone, Debug, PartialEq)]
pub struct Located {
    pub file: PathBuf,
    pub updated: f64,
}

fn session_id(id: &str) -> bool {
    (8..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

#[must_use]
pub fn locate(provider: Provider, session: &str, cwd: &str, dirs: &Dirs) -> Option<Located> {
    if !session_id(session) {
        return None;
    }
    let name = format!("{session}.jsonl");
    let file = match provider {
        Provider::Claude => dirs.claude.join("projects").join(slug(cwd)).join(name),
        Provider::Antigravity => dirs.antigravity.as_ref()?.join(name),
        Provider::Codex => rollout(session, &dirs.codex)?,
    };
    let found = fs::metadata(&file).ok()?;
    let updated = millis(found.modified().ok()?);
    (found.len() <= MAX_FILE).then_some(Located { file, updated })
}

#[derive(Clone, Copy, Debug)]
pub struct Saved<'a> {
    pub provider: Provider,
    pub session: &'a str,
    pub cwd: &'a str,
    pub model: Option<&'a str>,
}

#[must_use]
pub fn load(chat: Saved, home: &str, dirs: &Dirs) -> Option<(f64, Replay)> {
    let found = locate(chat.provider, chat.session, chat.cwd, dirs)?;
    let replay = events(chat.provider, &found.file, chat.cwd, home, chat.model);
    Some((found.updated, replay))
}

fn rollout_id(output: &str) -> Option<&str> {
    output.split('\n').find_map(|line| {
        let (_, rest) = line.split_once("rollout-")?;
        let ends: Vec<_> = rest.match_indices(".jsonl").collect();
        ends.into_iter().rev().find_map(|(end, _)| {
            let before = rest.get(..end)?;
            let id = before.get(before.len().checked_sub(36)?..)?;
            let dashed = before.get(..before.len() - 36)?.ends_with('-');
            (dashed && is_uuid_like(id)).then_some(id)
        })
    })
}

fn is_uuid_like(id: &str) -> bool {
    id.bytes()
        .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f' | b'-'))
}

#[must_use]
pub fn live_session(provider: Provider, pid: u32, dirs: &Dirs, lsof: &Path) -> Option<String> {
    match provider {
        Provider::Claude => {
            let file = dirs.claude.join("sessions").join(format!("{pid}.json"));
            let found = parse(&fs::read_to_string(file).ok()?).ok()??;
            let id = text(&found, "sessionId");
            (!id.is_empty()).then(|| id.to_owned())
        }
        Provider::Codex => {
            let mut command = Command::new(lsof);
            command.args(["-p", &pid.to_string(), "-Fn"]);
            let output = capture(&mut command, Some(LSOF_WAIT)).ok()?;
            if output.problem("lsof").is_some() {
                return None;
            }
            rollout_id(&String::from_utf8_lossy(&output.stdout)).map(str::to_owned)
        }
        Provider::Antigravity => None,
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Candidate {
    pub provider: Provider,
    pub id: String,
    pub file: PathBuf,
    pub cwd: String,
    pub updated: f64,
}

fn first_line(file: &Path) -> Option<Value> {
    let mut line = Vec::new();
    BufReader::new(File::open(file).ok()?.take(FIRST_LINE))
        .read_until(b'\n', &mut line)
        .ok()?;
    parse(&String::from_utf8_lossy(&line)).ok()?
}

fn rollout_name(name: &str) -> Option<&str> {
    let stem = name.strip_prefix("rollout-")?.strip_suffix(".jsonl")?;
    let cut = stem.len().checked_sub(36)?;
    let id = stem.get(cut..)?;
    (stem.get(..cut)?.ends_with('-') && is_uuid_like(id)).then_some(id)
}

fn codex_days(codex: &Path, now: &Zoned) -> Vec<PathBuf> {
    (0..CODEX_DAYS)
        .filter_map(|back| {
            let then =
                Timestamp::from_millisecond(now.timestamp().as_millisecond() - back * 86_400_000)
                    .ok()?;
            let date = then.to_zoned(now.time_zone().clone()).date();
            Some(
                codex
                    .join("sessions")
                    .join(date.year().to_string())
                    .join(format!("{:02}", date.month()))
                    .join(format!("{:02}", date.day())),
            )
        })
        .collect()
}

fn found(provider: Provider, folder: &str, dirs: &Dirs, now: &Zoned) -> Vec<(String, PathBuf)> {
    match provider {
        Provider::Claude => entries(&dirs.claude.join("projects").join(slug(folder)))
            .into_iter()
            .filter_map(|entry| {
                let id = entry
                    .file_name()
                    .to_str()?
                    .strip_suffix(".jsonl")?
                    .to_owned();
                Some((id, entry.path()))
            })
            .collect(),
        Provider::Codex => codex_days(&dirs.codex, now)
            .iter()
            .flat_map(|day| entries(day))
            .filter_map(|entry| {
                let id = rollout_name(entry.file_name().to_str()?)?.to_owned();
                let meta = first_line(&entry.path())?;
                let ours = text(&meta, "type") == "session_meta"
                    && meta.get("payload").map_or("", |p| text(p, "cwd")) == folder;
                ours.then(|| (id, entry.path()))
            })
            .collect(),
        Provider::Antigravity => Vec::new(),
    }
}

#[must_use]
pub fn candidates(provider: Provider, cwd: &str, dirs: &Dirs, now: &Zoned) -> Vec<Candidate> {
    let mut list: Vec<(SystemTime, Candidate)> = found(provider, cwd, dirs, now)
        .into_iter()
        .filter_map(|(id, file)| {
            let stat = fs::symlink_metadata(&file).ok()?;
            if !stat.is_file() || stat.len() > MAX_FILE {
                return None;
            }
            let modified = stat.modified().ok()?;
            let candidate = Candidate {
                provider,
                id,
                file,
                cwd: cwd.to_owned(),
                updated: millis(modified),
            };
            Some((modified, candidate))
        })
        .collect();
    list.sort_by_key(|found| std::cmp::Reverse(found.0));
    list.into_iter().map(|(_, candidate)| candidate).collect()
}

#[derive(Clone, Debug)]
pub struct Job {
    pub pane: String,
    pub provider: Provider,
    pub cwd: Option<String>,
    pub session: Option<String>,
}

#[derive(Clone, Copy, Debug)]
pub struct Want<'a> {
    pub agent: &'a str,
    pub provider: Provider,
    pub cwd: &'a str,
}

fn shared(state: &Map<String, Value>, jobs: &[Job], want: Want) -> bool {
    let panes = state.get("panes").and_then(Value::as_array);
    panes.into_iter().flatten().any(|pane| {
        let id = text(pane, "id");
        if id == want.agent || text(pane, "provider") != name_of(want.provider) {
            return false;
        }
        let working = jobs
            .iter()
            .find(|job| job.pane == id)
            .and_then(|job| job.cwd.as_deref())
            .filter(|cwd| !cwd.is_empty());
        match working {
            Some(cwd) => cwd == want.cwd,
            None => workspace::folder(state, pane).path == want.cwd,
        }
    })
}

#[must_use]
pub fn find(
    state: &Map<String, Value>,
    jobs: &[Job],
    want: Want,
    dirs: &Dirs,
    now: &Zoned,
) -> Vec<Candidate> {
    let busy: HashSet<&str> = jobs
        .iter()
        .filter(|job| job.pane != want.agent && job.provider == want.provider)
        .filter_map(|job| job.session.as_deref())
        .collect();
    let mut list = candidates(want.provider, want.cwd, dirs, now);
    list.retain(|c| !busy.contains(c.id.as_str()));
    let record = |id: &str| state.get("sessions").and_then(|all| all.get(id));
    let owned = |id: &str| {
        record(id)
            .and_then(|r| r.get("agentId"))
            .and_then(Value::as_str)
            == Some(want.agent)
    };
    let resumed = state
        .get("lastSessionById")
        .and_then(|all| all.get(want.agent))
        .filter(|last| text(last, "provider") == name_of(want.provider))
        .map(|last| text(last, "id"));
    let shared = shared(state, jobs, want);
    let mut out: Vec<Candidate> = Vec::new();
    let ordered = list
        .iter()
        .filter(|c| Some(c.id.as_str()) == resumed)
        .chain(list.iter().filter(|c| owned(&c.id)))
        .chain(list.iter().filter(|c| !shared && !truthy(record(&c.id))));
    for candidate in ordered {
        if !out.iter().any(|kept| kept.file == candidate.file) {
            out.push(candidate.clone());
        }
    }
    out
}
