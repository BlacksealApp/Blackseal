use std::{
    collections::{BTreeMap, HashMap},
    sync::LazyLock,
};

use regex::Regex;
use serde_json::{Value, json};

use super::{
    Base, Event, Message, Part, Place, Request, Setup, Status, Thought, Todo, Tool, Usage,
    diff_from_edit,
    rows::{
        clip, count, count_lines, diff_from_hunks, field, list, one_line, receipt, result_text, set,
    },
    same_ask, test_summary, tool_name,
};
use crate::{text, transcript::string};

const DELEGATE: &str = "mcp__blackseal__delegate";
const REJECTED: &str = "The provider rejected this turn.";

static SESSION: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"^[a-fA-F0-9-]{32,36}$").ok());
static MODEL: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_.:\[\]-]{1,80}$").ok());
static LONG: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"\[1[mM]\]|-1[mM](?:[^A-Za-z0-9_]|$)").ok());

fn matches(pattern: &LazyLock<Option<Regex>>, text: &str) -> bool {
    pattern
        .as_ref()
        .is_some_and(|pattern| pattern.is_match(text))
}

pub(crate) fn window(model: &str) -> i64 {
    if matches(&LONG, model) || model.eq_ignore_ascii_case("claude-opus-5-6") {
        1_000_000
    } else {
        200_000
    }
}

#[derive(Debug)]
struct Block {
    id: String,
    thinking: bool,
    at: i64,
    ms: Option<i64>,
}

#[derive(Debug)]
struct Running {
    name: String,
    input: Option<Value>,
}

#[derive(Debug, Default)]
struct Turn {
    blocks: BTreeMap<Option<i64>, Block>,
    counts: HashMap<String, usize>,
    finals: HashMap<String, usize>,
    tools: HashMap<String, Running>,
    seen: HashMap<String, Request>,
    streamed: bool,
    message: String,
}

#[derive(Debug)]
pub(super) struct Claude {
    place: Place,
    mode: String,
    model: String,
    window: i64,
    turn: Turn,
    asks: Vec<(Value, Value)>,
    sent: u64,
    delivered: u64,
    controls: u64,
}

fn numbered(message: &str, kind: &str, counter: &mut HashMap<String, usize>) -> String {
    let key = format!("{message}:{kind}");
    let next = counter.entry(key.clone()).or_default();
    let id = format!("{key}:{next}");
    *next += 1;
    id
}

fn kind_of(block: &Value) -> &str {
    match field(block, "type") {
        "redacted_thinking" => "thinking",
        kind => kind,
    }
}

impl Claude {
    pub(super) fn new(setup: Setup) -> Self {
        Self {
            place: setup.place,
            mode: setup.permission_mode.unwrap_or_else(|| "auto".to_owned()),
            window: window(setup.model.as_deref().unwrap_or_default()),
            model: setup.model.unwrap_or_default(),
            turn: Turn::default(),
            asks: Vec::new(),
            sent: 0,
            delivered: 0,
            controls: 0,
        }
    }

    fn control(&mut self, base: &mut Base, name: &str, request: &Value) {
        self.controls += 1;
        base.write(json!({
            "type": "control_request",
            "request_id": format!("{name}-{}", self.controls),
            "request": request,
        }));
    }

    pub(super) fn send(&mut self, base: &mut Base, message: Message) {
        if !base.busy {
            base.turn_started();
        }
        self.sent += 1;
        let mut content: Vec<_> = message
            .images
            .into_iter()
            .filter_map(|image| image.source)
            .map(|(kind, data)| {
                json!({
                    "type": "image",
                    "source": { "type": "base64", "media_type": kind, "data": data },
                })
            })
            .collect();
        content.push(json!({ "type": "text", "text": message.text }));
        base.write(json!({
            "type": "user",
            "message": { "role": "user", "content": content },
        }));
    }

    pub(super) fn interrupt(&mut self, base: &mut Base) {
        self.control(base, "interrupt", &json!({ "subtype": "interrupt" }));
        base.stop_within(8);
    }

    pub(super) fn set_plan(&mut self, base: &mut Base, on: bool) {
        let mode = if on { "plan" } else { &self.mode };
        let request = json!({ "subtype": "set_permission_mode", "mode": mode });
        self.control(base, "mode", &request);
    }

    pub(super) fn answer(&mut self, base: &mut Base, id: &Value, allow: bool) -> Option<Value> {
        let at = self.asks.iter().position(|(ask, _)| same_ask(ask, id))?;
        let (id, request) = self.asks.remove(at);
        let response = if allow {
            let input = set(&request, "input").cloned();
            json!({ "behavior": "allow", "updatedInput": input.unwrap_or_else(|| json!({})) })
        } else {
            json!({ "behavior": "deny", "message": "The user declined this in Blackseal." })
        };
        base.write(json!({
            "type": "control_response",
            "response": { "subtype": "success", "request_id": id, "response": response },
        }));
        Some(id)
    }

    pub(super) fn line(&mut self, base: &mut Base, line: &Value, now: i64) {
        match field(line, "type") {
            "rate_limit_event" => {
                if let Some(limits) = set(line, "rate_limit_info") {
                    base.emit(Event::Limits(limits.clone()));
                }
            }
            "stream_event" => match set(line, "parent_tool_use_id") {
                None => self.streamed(base, line.get("event").unwrap_or(&Value::Null), now),
                Some(parent) => Self::child_stream(
                    base,
                    parent.as_str().unwrap_or_default(),
                    line.get("event").unwrap_or(&Value::Null),
                    now,
                ),
            },
            "system" => self.system(base, line),
            "assistant" => match set(line, "parent_tool_use_id") {
                None => self.assistant(base, line.get("message").unwrap_or(&Value::Null), now),
                Some(parent) => self.child_assistant(
                    base,
                    parent.as_str().unwrap_or_default(),
                    line.get("message").unwrap_or(&Value::Null),
                    now,
                ),
            },
            "user" => self.user(base, line),
            "result" => self.result(base, line, now),
            "control_request" => self.asked(base, line),
            "control_cancel_request" => {
                let id = line.get("request_id").cloned().unwrap_or_default();
                self.asks.retain(|(ask, _)| *ask != id);
                base.emit(Event::Asked { id });
            }
            _ => {}
        }
    }

    fn report(&mut self, base: &mut Base, id: &str, usage: &Value) {
        let before = self.turn.seen.get(id);
        let was = |pick: fn(&Request) -> Option<i64>| before.and_then(pick);
        let most = |new: Option<i64>, old: Option<i64>| {
            new.map(|new| new.max(old.unwrap_or_default())).or(old)
        };
        let created = count(usage.get("cache_creation_input_tokens")).unwrap_or_default();
        let (uncached, output) = (was(|was| was.uncached), was(|was| was.output));
        let request = Request {
            id: id.into(),
            uncached: most(
                count(usage.get("input_tokens")).map(|input| input + created),
                uncached,
            ),
            cached: count(usage.get("cache_read_input_tokens")).or(was(|was| was.cached)),
            output: most(count(usage.get("output_tokens")), output),
        };
        let sum = |a: Option<i64>, b: Option<i64>| a.unwrap_or_default() + b.unwrap_or_default();
        base.emit(Event::Usage(Box::new(Usage {
            used: Some(sum(request.uncached, request.cached)),
            fresh: Some(sum(request.uncached, request.output) - sum(uncached, output)),
            repeat: before.is_some(),
            window: Some(self.window),
            request: Some(request.clone()),
            ..Usage::default()
        })));
        if !id.is_empty() {
            self.turn.seen.insert(id.to_owned(), request);
        }
    }

    fn grown(&mut self, base: &mut Base, id: &str, usage: &Value) {
        let Some(before) = self.turn.seen.get(id) else {
            return;
        };
        let output = count(usage.get("output_tokens")).unwrap_or_default();
        if output > before.output.unwrap_or_default() {
            self.report(base, id, &json!({ "output_tokens": output }));
        }
    }

    fn streamed(&mut self, base: &mut Base, event: &Value, now: i64) {
        let index = count(event.get("index"));
        match field(event, "type") {
            "message_start" => {
                let id = event
                    .get("message")
                    .map_or("", |message| field(message, "id"));
                if !id.is_empty() {
                    id.clone_into(&mut self.turn.message);
                }
            }
            "message_delta" => {
                if let Some(usage) = event.get("usage") {
                    let id = self.turn.message.clone();
                    self.grown(base, &id, usage);
                }
            }
            "content_block_start" => {
                let block = event.get("content_block").unwrap_or(&Value::Null);
                let kind = kind_of(block);
                let id = numbered(&self.turn.message, kind, &mut self.turn.counts);
                let thinking = kind == "thinking";
                if thinking {
                    base.emit(Event::Think {
                        id: id.clone(),
                        thought: Thought::Delta {
                            delta: String::new(),
                        },
                    });
                }
                if kind == "tool_use" {
                    let (id, name) = (field(block, "id"), field(block, "name"));
                    let running = Running {
                        name: name.to_owned(),
                        input: None,
                    };
                    self.turn.tools.insert(id.to_owned(), running);
                    base.emit(Event::Tool(Box::new(Tool {
                        id: id.to_owned(),
                        name: Some(tool_name(name)),
                        label: Some(String::new()),
                        status: Some(Status::Running),
                        ..Tool::default()
                    })));
                }
                let block = Block {
                    id,
                    thinking,
                    at: now,
                    ms: None,
                };
                self.turn.blocks.insert(index, block);
            }
            "content_block_delta" => {
                let Some(block) = self.turn.blocks.get(&index) else {
                    return;
                };
                let id = block.id.clone();
                let delta = event.get("delta").unwrap_or(&Value::Null);
                let part = |name| field(delta, name).to_owned();
                match field(delta, "type") {
                    "text_delta" if !field(delta, "text").is_empty() => {
                        self.turn.streamed = true;
                        let part = Part::Delta(part("text"));
                        base.emit(Event::Text { id, part });
                    }
                    "thinking_delta" if !field(delta, "thinking").is_empty() => {
                        let delta = part("thinking");
                        let thought = Thought::Delta { delta };
                        base.emit(Event::Think { id, thought });
                    }
                    _ => {}
                }
            }
            "content_block_stop" => {
                if let Some(block) = self.turn.blocks.get_mut(&index)
                    && block.thinking
                {
                    block.ms = Some(now - block.at);
                }
            }
            _ => {}
        }
    }

    fn system(&mut self, base: &mut Base, line: &Value) {
        match field(line, "subtype") {
            "init" => {
                let (session, model) = (field(line, "session_id"), field(line, "model"));
                if matches(&SESSION, session) {
                    base.emit(Event::Session(session.to_owned()));
                }
                if matches(&MODEL, model) {
                    if self.model != model {
                        self.window = self.window.max(window(model));
                        model.clone_into(&mut self.model);
                    }
                    base.emit(Event::Model(model.to_owned()));
                }
            }
            "compact_boundary" => base.emit(Event::Note("Context compacted")),
            "status" if field(line, "status") == "compacting" => {
                base.emit(Event::Status("Compacting conversation…"));
            }
            "api_retry" => base.emit(Event::Status("Retrying after a provider error…")),
            _ => {}
        }
    }

    fn child_stream(base: &mut Base, parent: &str, event: &Value, now: i64) {
        if field(event, "type") == "content_block_start" {
            let block = event.get("content_block").unwrap_or(&Value::Null);
            if kind_of(block) == "tool_use" {
                base.children
                    .step(parent, "claude", &tool_name(field(block, "name")), now);
            }
        }
    }

    fn child_assistant(&self, base: &mut Base, parent: &str, message: &Value, now: i64) {
        let mut saw_tool = false;
        let mut first_text = None;
        for block in list(message, "content") {
            match kind_of(block) {
                "tool_use" => {
                    saw_tool = true;
                    let name = field(block, "name");
                    let input = block.get("input").unwrap_or(&Value::Null);
                    let detail = self.place.describe(name, input);
                    let step = if detail.is_empty() {
                        tool_name(name)
                    } else {
                        format!("{} {detail}", tool_name(name))
                    };
                    base.children.step(parent, "claude", &step, now);
                }
                "text" if first_text.is_none() => {
                    let clean = crate::history::strip_reminders(field(block, "text"));
                    let text = one_line(&clean, 120);
                    if !text.is_empty() {
                        first_text = Some(text);
                    }
                }
                _ => {}
            }
        }
        if !saw_tool
            && let Some(text) = first_text
        {
            base.children.step(parent, "claude", &text, now);
        }
    }

    fn child_user(base: &mut Base, parent: &str, message: &Value, now: i64) {
        for block in list(message, "content") {
            if field(block, "type") == "tool_result" && set(block, "is_error").is_some() {
                let out = crate::history::strip_reminders(&result_text(
                    block.get("content").filter(|c| !c.is_null()),
                ));
                let note = one_line(&out, 100);
                if !note.is_empty() {
                    base.children
                        .step(parent, "claude", &format!("Error: {note}"), now);
                }
            }
        }
    }

    fn assistant(&mut self, base: &mut Base, message: &Value, now: i64) {
        let model = field(message, "model");
        if !model.is_empty() && model != self.model && model != "<synthetic>" {
            model.clone_into(&mut self.model);
            self.window = self.window.max(window(model));
        }
        let id = match field(message, "id") {
            "" => self.turn.message.clone(),
            id => id.to_owned(),
        };
        for block in list(message, "content") {
            let finals = &mut self.turn.finals;
            match kind_of(block) {
                "text" => {
                    let cleaned = crate::history::strip_reminders(field(block, "text"));
                    base.emit(Event::Text {
                        id: numbered(&id, "text", finals),
                        part: Part::Whole(cleaned),
                    });
                    self.turn.streamed = true;
                }
                "thinking" => {
                    let id = numbered(&id, "thinking", finals);
                    let text = field(block, "thinking").to_owned();
                    let streamed = self.turn.blocks.values().find(|block| block.id == id);
                    let thought = Thought::Whole {
                        sealed: text.is_empty(),
                        text,
                        ms: streamed.and_then(|block| block.ms),
                        done: true,
                    };
                    base.emit(Event::Think { id, thought });
                }
                "tool_use" => self.tool_used(base, block, now),
                _ => {}
            }
        }
        if let Some(usage) = set(message, "usage") {
            self.report(base, &id, usage);
        }
    }

    fn tool_used(&mut self, base: &mut Base, block: &Value, now: i64) {
        let (id, name) = (field(block, "id"), field(block, "name"));
        let input = block.get("input").unwrap_or(&Value::Null);
        let running = Running {
            name: name.to_owned(),
            input: Some(input.clone()).filter(|input| !input.is_null()),
        };
        self.turn.tools.insert(id.to_owned(), running);
        if matches!(name, "Task" | "Agent") {
            let label = [field(input, "subagent_type"), field(input, "name")]
                .into_iter()
                .find(|s| !s.is_empty())
                .unwrap_or("Subagent");
            let task = [field(input, "description"), field(input, "prompt")]
                .into_iter()
                .find(|s| !s.is_empty())
                .unwrap_or_default();
            let model = set(input, "model").and_then(Value::as_str).map(str::to_owned);
            base.children
                .start(id, "claude", label, task, model, now);
        }
        base.emit(Event::Tool(Box::new(Tool {
            id: id.to_owned(),
            name: Some(tool_name(name)),
            label: Some(self.place.describe(name, input)),
            status: Some(Status::Running),
            diff: diff_from_edit(name, input),
            ..Tool::default()
        })));
        if name == "TodoWrite" && input.get("todos").is_some_and(Value::is_array) {
            let todo = |todo: &Value| {
                let status = field(todo, "status");
                let active = set(todo, "activeForm").filter(|_| status == "in_progress");
                let words = active.or_else(|| todo.get("content"));
                Todo {
                    text: one_line(&super::rows::plain(words), 200),
                    status: status.to_owned(),
                }
            };
            let todos = list(input, "todos").iter().map(todo).collect();
            base.emit(Event::Todos(todos));
        }
    }

    fn user(&mut self, base: &mut Base, line: &Value) {
        let message = line.get("message").unwrap_or(&Value::Null);
        if set(line, "isReplay").is_some() {
            self.delivered += 1;
            let text = result_text(message.get("content"));
            if !text.is_empty() {
                base.emit(Event::Landed { text });
            }
            return;
        }
        if let Some(parent) = set(line, "parent_tool_use_id") {
            Self::child_user(base, parent.as_str().unwrap_or_default(), message, 0);
            return;
        }
        let outcome = line.get("tool_use_result").unwrap_or(&Value::Null);
        for block in list(message, "content") {
            if field(block, "type") != "tool_result" {
                continue;
            }
            let id = field(block, "tool_use_id");
            let running = self.turn.tools.remove(id);
            let name = running.as_ref().map_or("", |running| &running.name);
            let failed = set(block, "is_error").is_some();
            let content = block.get("content").filter(|content| !content.is_null());
            let out = crate::history::strip_reminders(&result_text(content));
            if name == DELEGATE
                && !failed
                && let Some(receipt) = receipt(&Value::String(out.clone()))
            {
                base.emit(Event::Receipt(receipt));
            }
            if matches!(name, "Task" | "Agent") {
                let state = if failed { Status::Error } else { Status::Done };
                let note = one_line(&out, 120);
                base.children.set_output(id, &out);
                base.children
                    .finish(id, state, (!note.is_empty()).then_some(note.as_str()));
            }
            let patch = list(outcome, "structuredPatch");
            let diff = if patch.is_empty() {
                running
                    .as_ref()
                    .and_then(|running| diff_from_edit(name, running.input.as_ref()?))
            } else {
                Some(diff_from_hunks(patch))
            };
            let summary = (name == "Bash")
                .then(|| test_summary(&out, count(outcome.get("exitCode")), failed))
                .flatten();
            base.emit(Event::Tool(Box::new(Tool {
                id: id.to_owned(),
                status: Some(if failed { Status::Error } else { Status::Done }),
                output: Some(clip(&out, 8000)),
                bytes: content.map(|_| out.len()),
                lines: Some(count_lines(&out)),
                test_summary: summary,
                error: failed.then(|| one_line(&out, 200)),
                diff,
                ..Tool::default()
            })));
        }
    }

    fn result(&mut self, base: &mut Base, line: &Value, now: i64) {
        let interrupted = field(line, "subtype") == "error_during_execution";
        if interrupted {
            self.delivered = self.sent;
        }
        let hold = self.delivered < self.sent;
        if !hold {
            base.turn_ended();
        }
        for (id, _) in self.asks.drain(..) {
            base.emit(Event::Asked { id });
        }
        let failed = set(line, "is_error").is_some();
        let words = crate::history::strip_reminders(field(line, "result"));
        if !self.turn.streamed && !failed && !words.is_empty() {
            let id = set(line, "uuid").map_or_else(|| now.to_string(), |id| string(Some(id)));
            base.emit(Event::Text {
                id: format!("result:{id}"),
                part: Part::Whole(words.clone()),
            });
        }
        let name = self.model.strip_suffix("[1m]").unwrap_or(&self.model);
        if let Some(models) = line.get("modelUsage").and_then(Value::as_object)
            && let Some(active) = models
                .get(&self.model)
                .or_else(|| models.get(name))
                .or_else(|| {
                    if !name.starts_with("claude-") && models.len() == 1 {
                        models.values().next()
                    } else {
                        None
                    }
                })
            && let Some(size) = active.get("contextWindow").and_then(Value::as_i64)
            && size > 0
            && size != self.window
        {
            self.window = size;
            base.emit(Event::Usage(Box::new(Usage {
                window: Some(size),
                ..Usage::default()
            })));
        }
        if count(line.get("num_turns")) == Some(1)
            && self.turn.seen.len() == 1
            && let Some(usage) = line.get("usage")
            && let Some(id) = self.turn.seen.keys().next().cloned()
        {
            self.grown(base, &id, usage);
        }
        if let Some(cost) = line.get("total_cost_usd").filter(|cost| cost.is_number()) {
            base.emit(Event::Usage(Box::new(Usage {
                cost: Some(cost.clone()),
                ..Usage::default()
            })));
        }
        self.turn = Turn::default();
        if hold {
            return;
        }
        let error = (failed && !interrupted).then(|| {
            let errors: Vec<_> = list(line, "errors")
                .iter()
                .map(|error| super::rows::plain(Some(error)))
                .collect();
            let errors = errors.join(" ");
            let reason = [words.as_str(), &errors, REJECTED];
            let reason = reason.into_iter().find(|reason| !reason.is_empty());
            one_line(reason.unwrap_or_default(), 600)
        });
        base.done(interrupted, error);
    }

    fn asked(&mut self, base: &mut Base, line: &Value) {
        let request = line.get("request").unwrap_or(&Value::Null);
        if field(request, "subtype") != "can_use_tool" {
            return;
        }
        let id = line.get("request_id").cloned().unwrap_or_default();
        match self.asks.iter_mut().find(|(ask, _)| *ask == id) {
            Some((_, old)) => old.clone_from(request),
            None => self.asks.push((id.clone(), request.clone())),
        }
        let name = field(request, "tool_name");
        let input = request.get("input").unwrap_or(&Value::Null);
        let reason = set(request, "decision_reason").or_else(|| request.get("description"));
        base.emit(Event::Ask {
            id,
            tool: tool_name(name),
            label: self.place.describe(name, input),
            detail: one_line(text::trim(&super::rows::plain(reason)), 300),
            keep: Vec::new(),
        });
    }
}
