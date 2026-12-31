use std::{
    collections::{BTreeMap, BTreeSet, HashMap, VecDeque},
    mem,
};

use serde_json::{Map, Value, json};

use super::{
    Base, Event, Message, Part, Request, Setup, Status, Thought, Todo, Tool, Usage,
    rows::{
        clip, count, count_lines, diff_from_text, field, list, one_line, plain, receipt,
        result_text, set,
    },
    same_ask, test_summary,
};
use crate::transcript::string;

const UNSUPPORTED: &str = "Not supported in Blackseal chat. Use the interactive terminal.";

#[derive(Debug)]
enum Call {
    Initialize,
    Thread,
    Name,
    Start,
    Steer {
        input: Value,
        expected: Option<String>,
        retried: bool,
    },
    Interrupt,
}

#[derive(Debug)]
enum Ready {
    Waiting(Vec<Value>),
    Open(String),
    Failed(String),
}

#[derive(Debug)]
enum Ask {
    Decision {
        legacy: bool,
    },
    Elicit {
        content: Map<String, Value>,
        keep: Vec<String>,
    },
    Permissions(Value),
}

#[derive(Debug)]
pub(super) struct Codex {
    setup: Setup,
    ready: Ready,
    pending: BTreeMap<u64, Call>,
    asks: Vec<(Value, Ask)>,
    started: HashMap<String, i64>,
    steers: BTreeSet<u64>,
    held: VecDeque<Value>,
    calls: u64,
    turn: Option<String>,
    over: Option<String>,
    resting: bool,
    window: Option<i64>,
    total: Option<i64>,
    fresh: i64,
    plan: Option<bool>,
    model: Option<String>,
}

fn id_of(value: Option<&Value>) -> Option<String> {
    let id = field(value?, "id");
    (!id.is_empty()).then(|| id.to_owned())
}

fn or_empty(value: Option<&Value>) -> Value {
    value.cloned().unwrap_or_else(|| json!({}))
}

impl Codex {
    pub(super) fn new(mut setup: Setup, base: &mut Base) -> Self {
        let model = setup.config_model.clone().or(setup.model.take());
        let mut codex = Self {
            setup,
            ready: Ready::Waiting(Vec::new()),
            pending: BTreeMap::new(),
            asks: Vec::new(),
            started: HashMap::new(),
            steers: BTreeSet::new(),
            held: VecDeque::new(),
            calls: 0,
            turn: None,
            over: None,
            resting: false,
            window: None,
            total: None,
            fresh: 0,
            plan: None,
            model,
        };
        let info = json!({ "name": "blackseal", "title": "Blackseal", "version": "0.4.0" });
        let params = json!({
            "clientInfo": info,
            "capabilities": { "experimentalApi": true },
        });
        codex.call(base, Call::Initialize, "initialize", &params);
        codex
    }

    fn call(&mut self, base: &mut Base, call: Call, method: &str, params: &Value) -> u64 {
        self.calls += 1;
        self.pending.insert(self.calls, call);
        base.write(json!({ "id": self.calls, "method": method, "params": params }));
        self.calls
    }

    fn thread(&self) -> Option<&str> {
        match &self.ready {
            Ready::Open(thread) => Some(thread),
            Ready::Waiting(_) | Ready::Failed(_) => None,
        }
    }

    pub(super) fn send(&mut self, base: &mut Base, message: &Message) {
        let text = json!({ "type": "text", "text": message.text, "text_elements": [] });
        let images = message.images.iter();
        let images = images.map(|image| json!({ "type": "localImage", "path": image.path }));
        let input = std::iter::once(text).chain(images).collect();
        if !base.busy {
            self.start(base, input);
        } else if self.turn.is_some() {
            self.steer(base, input, false);
        } else {
            self.held.push_back(input);
        }
    }

    pub(super) fn interrupt(&mut self, base: &mut Base) {
        if self.resting {
            self.finish(base, true, None);
            return;
        }
        if let (Some(thread), Some(turn)) = (self.thread(), &self.turn) {
            let params = json!({ "threadId": thread, "turnId": turn });
            self.call(base, Call::Interrupt, "turn/interrupt", &params);
        }
        base.stop_within(8);
    }

    pub(super) fn set_plan(&mut self, on: bool) {
        self.plan = Some(on);
    }

    pub(super) fn answer(
        &mut self,
        base: &mut Base,
        id: &Value,
        allow: bool,
        kept: &str,
    ) -> Option<Value> {
        let at = self.asks.iter().position(|(ask, _)| same_ask(ask, id))?;
        let (id, ask) = self.asks.remove(at);
        let result = match ask {
            Ask::Elicit { content, keep } if allow && keep.iter().any(|one| one == kept) => {
                json!({ "action": "accept", "content": content, "_meta": { "persist": kept } })
            }
            Ask::Elicit { content, .. } if allow => {
                json!({ "action": "accept", "content": content })
            }
            Ask::Elicit { .. } => json!({ "action": "decline" }),
            Ask::Permissions(asked) => {
                let given = if allow { asked } else { json!({}) };
                json!({ "permissions": given, "scope": "turn" })
            }
            Ask::Decision { legacy } => {
                let decision = match (legacy, allow) {
                    (true, true) => "approved",
                    (true, false) => "denied",
                    (false, true) => "accept",
                    (false, false) => "decline",
                };
                json!({ "decision": decision })
            }
        };
        base.write(json!({ "id": id, "result": result }));
        Some(id)
    }

    pub(super) fn line(&mut self, base: &mut Base, line: &Value, now: i64) {
        let id = line.get("id").filter(|id| !id.is_null());
        let method = field(line, "method");
        let params = line.get("params").unwrap_or(&Value::Null);
        match id {
            Some(id) if method.is_empty() => {
                let call = id
                    .as_u64()
                    .and_then(|id| Some((id, self.pending.remove(&id)?)));
                if let Some((id, call)) = call {
                    let answer = match set(line, "error") {
                        Some(error) => Err(match field(error, "message") {
                            "" => "Codex rejected the request.",
                            message => message,
                        }),
                        None => Ok(line.get("result").unwrap_or(&Value::Null)),
                    };
                    self.answered(base, id, call, answer);
                }
            }
            Some(id) => self.request(base, id, method, params),
            None => self.notified(base, method, params, now),
        }
    }

    fn answered(&mut self, base: &mut Base, id: u64, call: Call, answer: Result<&Value, &str>) {
        match (call, answer) {
            (Call::Initialize, Ok(_)) => self.open(base),
            (Call::Initialize | Call::Thread, Err(error)) => self.fail(base, error),
            (Call::Thread, Ok(result)) => self.opened(base, result),
            (Call::Start, Ok(result)) => {
                let turn = id_of(result.get("turn"));
                if turn.is_some() && self.turn.is_none() && turn != self.over {
                    self.turn = turn;
                    self.steer_held(base);
                }
            }
            (Call::Start, Err(error)) if base.busy => {
                self.finish(base, false, Some(one_line(error, 600)));
            }
            (Call::Steer { .. }, Ok(_)) => {
                if self.steers.remove(&id) {
                    self.rest(base);
                }
            }
            (
                Call::Steer {
                    input,
                    expected,
                    retried,
                },
                Err(_),
            ) => {
                if !self.steers.remove(&id) || base.ended {
                    return;
                }
                if self.turn.is_some() && self.turn != expected && !retried {
                    self.steer(base, input, true);
                } else {
                    self.held.push_back(input);
                    self.rest(base);
                }
            }
            (Call::Name | Call::Interrupt | Call::Start, _) => {}
        }
    }

    fn open(&mut self, base: &mut Base) {
        base.write(json!({ "method": "initialized", "params": {} }));
        let mut params = Map::new();
        let config = &self.setup.config;
        if let Some(session) = &self.setup.session {
            params.insert("threadId".to_owned(), json!(session));
        }
        params.insert("cwd".to_owned(), json!(self.setup.place.cwd));
        params.insert("config".to_owned(), json!(config));
        if let Some(model) = &self.setup.config_model {
            params.insert("model".to_owned(), json!(model));
        }
        if !config.contains_key("sandbox_mode") {
            params.insert("sandbox".to_owned(), json!("workspace-write"));
        }
        if !config.contains_key("approval_policy") {
            params.insert("approvalPolicy".to_owned(), json!("on-request"));
            params.insert("approvalsReviewer".to_owned(), json!("auto_review"));
        }
        let method = match self.setup.session {
            Some(_) => "thread/resume",
            None => "thread/start",
        };
        self.call(base, Call::Thread, method, &Value::Object(params));
    }

    fn opened(&mut self, base: &mut Base, result: &Value) {
        let Some(thread) = id_of(result.get("thread")) else {
            self.fail(base, "Codex did not open the conversation.");
            return;
        };
        if let (None, Some(title)) = (&self.setup.session, &self.setup.title) {
            let params = json!({ "threadId": thread, "name": title });
            self.call(base, Call::Name, "thread/name/set", &params);
        }
        base.emit(Event::Session(thread.clone()));
        let model = field(result, "model");
        if !model.is_empty() {
            self.model = Some(model.to_owned());
            base.emit(Event::Model(model.to_owned()));
        }
        if let Ready::Waiting(inputs) = mem::replace(&mut self.ready, Ready::Open(thread)) {
            for input in inputs {
                self.start_now(base, input);
            }
        }
    }

    fn fail(&mut self, base: &mut Base, error: &str) {
        let before = mem::replace(&mut self.ready, Ready::Failed(error.to_owned()));
        let waited = matches!(before, Ready::Waiting(inputs) if !inputs.is_empty());
        if waited && base.busy {
            self.finish(base, false, Some(one_line(error, 600)));
        }
    }

    fn start(&mut self, base: &mut Base, input: Value) {
        if !base.busy {
            base.turn_started();
        }
        match &mut self.ready {
            Ready::Waiting(inputs) => inputs.push(input),
            Ready::Open(_) => self.start_now(base, input),
            Ready::Failed(error) => {
                let error = one_line(error, 600);
                self.finish(base, false, Some(error));
            }
        }
    }

    fn start_now(&mut self, base: &mut Base, input: Value) {
        let mut params = Map::new();
        let mut put = |name: &str, value| params.insert(name.to_owned(), value);
        put("threadId", json!(self.thread()));
        put("input", input);
        if let Some(effort) = &self.setup.effort {
            put("effort", json!(effort));
        }
        if self.setup.fast {
            put("serviceTier", json!("fast"));
        }
        if let (Some(plan), Some(model)) = (self.plan, &self.model) {
            let settings = json!({
                "model": model,
                "reasoning_effort": self.setup.effort,
                "developer_instructions": null,
            });
            let mode = if plan { "plan" } else { "default" };
            let mode = json!({ "mode": mode, "settings": settings });
            put("collaborationMode", mode);
        }
        put("summary", json!("auto"));
        self.call(base, Call::Start, "turn/start", &Value::Object(params));
    }

    fn steer(&mut self, base: &mut Base, input: Value, retried: bool) {
        let expected = self.turn.clone();
        let params = json!({
            "threadId": self.thread(),
            "expectedTurnId": expected,
            "input": input,
        });
        let call = Call::Steer {
            input,
            expected,
            retried,
        };
        let id = self.call(base, call, "turn/steer", &params);
        self.steers.insert(id);
    }

    fn steer_held(&mut self, base: &mut Base) {
        for input in mem::take(&mut self.held) {
            self.steer(base, input, false);
        }
    }

    fn rest(&mut self, base: &mut Base) {
        if !self.resting {
            return;
        }
        if let Some(input) = self.held.pop_front() {
            self.resting = false;
            self.start(base, input);
        } else if self.steers.is_empty() {
            self.finish(base, false, None);
        }
    }

    fn finish(&mut self, base: &mut Base, stopped: bool, error: Option<String>) {
        self.resting = false;
        self.held.clear();
        self.steers.clear();
        base.turn_ended();
        base.done(stopped, error);
    }

    fn ask(&mut self, base: &mut Base, id: &Value, ask: Ask, row: [String; 3]) {
        let keep = match &ask {
            Ask::Elicit { keep, .. } => keep.clone(),
            _ => Vec::new(),
        };
        match self.asks.iter_mut().find(|(old, _)| old == id) {
            Some((_, old)) => *old = ask,
            None => self.asks.push((id.clone(), ask)),
        }
        let [tool, label, detail] = row;
        base.emit(Event::Ask {
            id: id.clone(),
            tool,
            label,
            detail,
            keep,
        });
    }

    fn request(&mut self, base: &mut Base, id: &Value, method: &str, params: &Value) {
        let reason = one_line(&plain(params.get("reason")), 300);
        match method {
            "item/commandExecution/requestApproval" | "execCommandApproval" => {
                let command = match params.get("command") {
                    Some(Value::Array(words)) => {
                        let words: Vec<_> = words.iter().map(|word| plain(Some(word))).collect();
                        words.join(" ")
                    }
                    command => plain(command),
                };
                let legacy = method == "execCommandApproval";
                let row = ["Bash".to_owned(), one_line(&command, 140), reason];
                self.ask(base, id, Ask::Decision { legacy }, row);
            }
            "item/fileChange/requestApproval" | "applyPatchApproval" => {
                let legacy = method == "applyPatchApproval";
                let label = match set(params, "grantRoot") {
                    Some(root) => {
                        let root = self.setup.place.rel(root.as_str().unwrap_or_default());
                        format!("write access to {root}")
                    }
                    None => "file changes".to_owned(),
                };
                let row = ["Edit".to_owned(), label, reason];
                self.ask(base, id, Ask::Decision { legacy }, row);
            }
            "mcpServer/elicitation/request" => self.elicit(base, id, params),
            "item/permissions/requestApproval" => {
                let wanted = or_empty(set(params, "permissions"));
                let label = self.permissions(&wanted);
                let row = ["Permissions".to_owned(), label, reason];
                self.ask(base, id, Ask::Permissions(wanted), row);
            }
            _ => base.write(json!({
                "id": id,
                "error": { "code": -32000, "message": UNSUPPORTED },
            })),
        }
    }

    fn elicit(&mut self, base: &mut Base, id: &Value, params: &Value) {
        let schema = params.get("requestedSchema").unwrap_or(&Value::Null);
        let mut content = Map::new();
        let properties = schema.get("properties").and_then(Value::as_object);
        for (name, property) in properties.into_iter().flatten() {
            if let Some(default) = property.get("default") {
                content.insert(name.clone(), default.clone());
            } else if field(property, "type") == "boolean" {
                content.insert(name.clone(), Value::Bool(true));
            }
        }
        let filled = list(schema, "required")
            .iter()
            .all(|name| content.contains_key(&plain(Some(name))));
        if field(params, "mode") == "url" || !filled {
            base.write(json!({ "id": id, "result": { "action": "decline" } }));
            return;
        }
        let tool = match field(params, "serverName") {
            "" => "MCP".to_owned(),
            server => format!("mcp__{server}"),
        };
        let label = match field(params, "message") {
            "" => "Use an MCP tool".to_owned(),
            message => one_line(message, 300),
        };
        let row = [tool, label, String::new()];
        let offered = params.get("_meta").and_then(|meta| meta.get("persist"));
        let keep = ["session", "always"]
            .into_iter()
            .filter(|name| match offered {
                Some(Value::Array(all)) => all.iter().any(|one| one == name),
                Some(one) => one == name,
                None => false,
            })
            .map(str::to_owned)
            .collect();
        self.ask(base, id, Ask::Elicit { content, keep }, row);
    }

    fn permissions(&self, wanted: &Value) -> String {
        let files = wanted.get("fileSystem").unwrap_or(&Value::Null);
        let entry = |entry: &Value| {
            let path = entry.get("path").unwrap_or(&Value::Null);
            let path = set(path, "path").or_else(|| path.get("pattern"));
            plain(path)
        };
        let named = ["write", "read"]
            .into_iter()
            .flat_map(|name| list(files, name))
            .map(|path| plain(Some(path)));
        let paths: Vec<_> = named
            .chain(list(files, "entries").iter().map(entry))
            .filter(|path| !path.is_empty())
            .map(|path| self.setup.place.rel(&path))
            .collect();
        let network = wanted
            .get("network")
            .is_some_and(|network| set(network, "enabled").is_some());
        match (paths.is_empty(), network) {
            (true, false) => "extra permissions".to_owned(),
            (true, true) => "network access".to_owned(),
            (false, false) => format!("access to {}", paths.join(", ")),
            (false, true) => format!("access to {} and network access", paths.join(", ")),
        }
    }

    fn notified(&mut self, base: &mut Base, method: &str, params: &Value, now: i64) {
        let thread = field(params, "threadId");
        if !thread.is_empty() && self.thread().is_some_and(|mine| mine != thread) {
            return;
        }
        let item = params.get("item").unwrap_or(&Value::Null);
        let id = || field(params, "itemId").to_owned();
        let delta = || field(params, "delta").to_owned();
        let think = |delta| Event::Think {
            id: id(),
            thought: Thought::Delta { delta },
        };
        match method {
            "turn/started" => {
                self.turn = id_of(params.get("turn")).or(self.turn.take());
                self.steer_held(base);
            }
            "item/started" => {
                self.started.insert(field(item, "id").to_owned(), now);
                self.item(base, item, false, now);
            }
            "item/completed" => {
                self.item(base, item, true, now);
                self.started.remove(field(item, "id"));
            }
            "item/agentMessage/delta" => base.emit(Event::Text {
                id: id(),
                part: Part::Delta(delta()),
            }),
            "item/reasoning/summaryTextDelta" | "item/reasoning/textDelta" => {
                base.emit(think(delta()));
            }
            "item/reasoning/summaryPartAdded" => base.emit(think("\n\n".to_owned())),
            "item/commandExecution/outputDelta" => base.emit(Event::Tool(Box::new(Tool {
                id: id(),
                append: Some(delta()),
                ..Tool::default()
            }))),
            "turn/plan/updated" => {
                let step = |step: &Value| Todo {
                    text: one_line(&plain(step.get("step")), 200),
                    status: match field(step, "status") {
                        "inProgress" => "in_progress",
                        status => status,
                    }
                    .to_owned(),
                };
                let todos = list(params, "plan").iter().map(step).collect();
                base.emit(Event::Todos(todos));
            }
            "thread/tokenUsage/updated" => {
                self.usage(base, params.get("tokenUsage").unwrap_or(&Value::Null));
            }
            "model/rerouted" => {
                self.window = None;
                base.emit(Event::Model(field(params, "toModel").to_owned()));
            }
            "error" if set(params, "willRetry").is_some() => {
                base.emit(Event::Status("Retrying after a provider error…"));
            }
            "error" => {
                let error = params.get("error").unwrap_or(&Value::Null);
                base.emit(Event::Error(match field(error, "message") {
                    "" => "Codex reported an error.".to_owned(),
                    message => one_line(message, 600),
                }));
            }
            "turn/completed" => self.completed(base, params.get("turn")),
            _ => {}
        }
    }

    fn completed(&mut self, base: &mut Base, turn: Option<&Value>) {
        self.turn = None;
        self.over = id_of(turn);
        for (id, _) in self.asks.drain(..) {
            base.emit(Event::Asked { id });
        }
        self.started.clear();
        let interrupted = turn.is_some_and(|turn| field(turn, "status") == "interrupted");
        if interrupted || base.stopping {
            self.finish(base, interrupted, None);
        } else {
            self.resting = true;
            self.rest(base);
        }
    }

    fn usage(&mut self, base: &mut Base, usage: &Value) {
        let number = |of: &str, name: &str| count(usage.get(of)?.get(name));
        let (input, cached) = (
            number("last", "inputTokens"),
            number("last", "cachedInputTokens"),
        );
        let output = number("last", "outputTokens");
        let uncached = input.unwrap_or_default() - cached.unwrap_or_default();
        let fresh = uncached.max(0) + output.unwrap_or_default();
        let total = number("total", "totalTokens");
        let repeat = total.is_some() && total == self.total;
        let before = if repeat { self.fresh } else { 0 };
        self.total = total.or(self.total);
        self.window = usage
            .get("modelContextWindow")
            .and_then(Value::as_i64)
            .filter(|size| *size > 0)
            .or(self.window);
        self.fresh = fresh.max(before);
        base.emit(Event::Usage(Box::new(Usage {
            request: Some(Request {
                id: json!(total),
                uncached: (input.is_some() && cached.is_some()).then_some(uncached),
                cached,
                output,
            }),
            used: number("last", "totalTokens"),
            fresh: Some((fresh - before).max(0)),
            repeat,
            window: self.window,
            ..Usage::default()
        })));
    }

    pub(super) fn item(&mut self, base: &mut Base, item: &Value, done: bool, now: i64) {
        let id = field(item, "id").to_owned();
        let whole = |text: &str| Event::Text {
            id: id.clone(),
            part: Part::Whole(crate::history::strip_reminders(text)),
        };
        let place = &self.setup.place;
        let over = if done { Status::Done } else { Status::Running };
        let status = match field(item, "status") {
            "failed" | "declined" => Status::Error,
            _ => over,
        };
        let words = |name| one_line(&plain(item.get(name)), 140);
        let about = |tool: &str, label, status| Tool {
            id: id.clone(),
            name: Some(tool.to_owned()),
            label: Some(label),
            status: Some(status),
            ..Tool::default()
        };
        let tool = match field(item, "type") {
            "userMessage" => {
                let text: Vec<_> = list(item, "content")
                    .iter()
                    .filter(|part| field(part, "type") == "text")
                    .map(|part| field(part, "text"))
                    .collect();
                let text = text.join("\n");
                if !done && !text.is_empty() {
                    base.emit(Event::Landed { text });
                }
                return;
            }
            "agentMessage" => {
                if done {
                    base.emit(whole(field(item, "text")));
                }
                return;
            }
            "reasoning" => {
                let thought = if done {
                    self.thought(item, &id, now)
                } else {
                    Thought::Delta {
                        delta: String::new(),
                    }
                };
                base.emit(Event::Think { id, thought });
                return;
            }
            "plan" => {
                let text = field(item, "text");
                if done && !text.is_empty() {
                    base.emit(whole(text));
                }
                return;
            }
            "contextCompaction" => {
                if done {
                    base.emit(Event::Note("Context compacted"));
                }
                return;
            }
            "commandExecution" => self.command(item, id, status, done),
            "fileChange" => self.changed(item, id, status),
            "mcpToolCall" => {
                let name = format!(
                    "{}.{}",
                    string(item.get("server")),
                    string(item.get("tool"))
                );
                let input = item.get("arguments").unwrap_or(&Value::Null);
                let tool = about(&name, place.describe("", input), status);
                returned(base, item, tool, done)
            }
            "dynamicToolCall" => {
                let failed = done && item.get("success") == Some(&Value::Bool(false));
                let input = item.get("arguments").unwrap_or(&Value::Null);
                let status = if failed { Status::Error } else { over };
                about(field(item, "tool"), place.describe("", input), status)
            }
            "webSearch" => about("WebSearch", words("query"), over),
            "imageView" => about("View image", place.rel(field(item, "path")), over),
            "subAgentActivity" | "SubAgentActivity" => {
                Self::subagent_activity(base, item, now);
                return;
            }
            "collabAgentToolCall" | "CollabAgentToolCall" => {
                Self::collab(base, item, &id, status, done, now);
                let prompt = set(item, "prompt").map_or("tool", |_| "prompt");
                about("Agent", words(prompt), status)
            }
            _ => return,
        };
        base.emit(Event::Tool(Box::new(tool)));
    }

    fn subagent_activity(base: &mut Base, item: &Value, now: i64) {
        let tid = [
            field(item, "agentThreadId"),
            field(item, "agent_thread_id"),
            field(item, "id"),
        ]
        .into_iter()
        .find(|value| !value.is_empty())
        .unwrap_or_default();
        if tid.is_empty() {
            return;
        }
        let path = [field(item, "agentPath"), field(item, "agent_path")]
            .into_iter()
            .find(|value| !value.is_empty())
            .unwrap_or_default();
        let name = path
            .rsplit('/')
            .find(|segment| !segment.is_empty())
            .unwrap_or("Subagent");
        let model = set(item, "model")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_owned);
        let kind = field(item, "kind");
        base.children.start(tid, "codex", name, "", model, now);
        match kind {
            "completed" | "done" => base.children.finish(tid, Status::Done, None),
            "failed" | "errored" | "error" | "shutdown" => {
                base.children.finish(tid, Status::Error, Some(kind));
            }
            _ => {}
        }
    }

    fn collab(
        base: &mut Base,
        item: &Value,
        id: &str,
        status: Status,
        done: bool,
        now: i64,
    ) {
        let tool = field(item, "tool");
        let task = one_line(&plain(item.get("prompt")), 120);
        let fallback_name = [
            field(item, "taskName"),
            field(item, "task_name"),
            field(item, "nickname"),
            field(item, "agentRole"),
            field(item, "role"),
        ]
        .into_iter()
        .find(|value| !value.is_empty())
        .unwrap_or_else(|| {
            [field(item, "agentPath"), field(item, "agent_path")]
                .into_iter()
                .find(|value| !value.is_empty())
                .and_then(|path| path.rsplit('/').find(|seg| !seg.is_empty()))
                .unwrap_or("Subagent")
        });
        let model = set(item, "model")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let agent_map = item
            .get("agentsStates")
            .or_else(|| item.get("agents_states"))
            .and_then(Value::as_object);
        let receivers: Vec<&str> = item
            .get("receiverThreadIds")
            .or_else(|| item.get("receiver_thread_ids"))
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .filter(|tid| !tid.is_empty())
            .collect();
        if agent_map.is_none_or(serde_json::Map::is_empty) && receivers.is_empty() {
            if matches!(tool, "wait" | "closeAgent" | "wait_agent" | "") && task.is_empty() {
                return;
            }
            base.children
                .start(id, "codex", fallback_name, &task, model, now);
            if done {
                base.children.finish(id, status, None);
            } else if !tool.is_empty() && tool != "wait" {
                base.children.step(id, "codex", tool, now);
            }
            return;
        }
        let mut ids: Vec<&str> = receivers;
        if let Some(agent_map) = agent_map {
            for tid in agent_map.keys() {
                if !tid.is_empty() && !ids.contains(&tid.as_str()) {
                    ids.push(tid.as_str());
                }
            }
        }
        for tid in ids {
            let state = agent_map.and_then(|map| map.get(tid));
            let name = state
                .and_then(Value::as_object)
                .and_then(|obj| {
                    ["taskName", "task_name", "nickname", "agentRole", "role", "name"]
                        .into_iter()
                        .find_map(|key| obj.get(key).and_then(Value::as_str))
                        .filter(|value| !value.is_empty())
                })
                .unwrap_or(fallback_name);
            let child_model = state
                .and_then(|value| value.get("model").and_then(Value::as_str))
                .map(str::to_owned)
                .or_else(|| model.clone());
            base.children
                .start(tid, "codex", name, &task, child_model, now);
            let raw_state = state.map_or("", |value| field(value, "status"));
            let note = state
                .map_or_default(|value| one_line(&plain(value.get("message")), 120));
            if !note.is_empty() {
                base.children.step(tid, "codex", &note, now);
            } else if !raw_state.is_empty() && raw_state != "completed" && raw_state != "done" {
                base.children.step(tid, "codex", raw_state, now);
            } else if !done && !tool.is_empty() && tool != "wait" {
                base.children.step(tid, "codex", tool, now);
            }
            let finished = match raw_state {
                "completed" | "done" => Some(Status::Done),
                "errored" | "failed" | "error" | "shutdown" => Some(Status::Error),
                _ if tool == "closeAgent" && done => Some(Status::Done),
                _ if done => Some(status),
                _ => None,
            };
            if let Some(finished) = finished {
                base.children.finish(
                    tid,
                    finished,
                    (!note.is_empty()).then_some(note.as_str()),
                );
            }
        }
    }

    fn changed(&self, item: &Value, id: String, status: Status) -> Tool {
        let changes = list(item, "changes");
        let added = |change: &Value| {
            let kind = change.get("kind");
            kind.is_some_and(|kind| field(kind, "type") == "add")
        };
        let name = match changes {
            [change] if added(change) => "Write",
            _ => "Edit",
        };
        let place = &self.setup.place;
        let each = |pick: &dyn Fn(&Value) -> String, between: &str| {
            let all: Vec<_> = changes.iter().map(pick).collect();
            all.join(between)
        };
        let label = each(&|change| place.rel(field(change, "path")), ", ");
        let patch = each(&|change| field(change, "diff").to_owned(), "\n");
        Tool {
            id,
            name: Some(name.to_owned()),
            label: Some(label),
            status: Some(status),
            diff: (!changes.is_empty()).then(|| diff_from_text(&patch)),
            ..Tool::default()
        }
    }

    fn thought(&self, item: &Value, id: &str, now: i64) -> Thought {
        let parts = match list(item, "summary") {
            [] => list(item, "content"),
            summary => summary,
        };
        let parts: Vec<_> = parts.iter().map(|part| plain(Some(part))).collect();
        let text = parts.join("\n\n");
        Thought::Whole {
            sealed: text.is_empty(),
            text,
            ms: self.started.get(id).map(|started| now - started),
            done: true,
        }
    }

    fn command(&self, item: &Value, id: String, status: Status, done: bool) -> Tool {
        let action = match list(item, "commandActions") {
            [action] => action,
            _ => &Value::Null,
        };
        let command = || one_line(&plain(item.get("command")), 140);
        let (name, label) = match field(action, "type") {
            "read" => ("Read", self.setup.place.rel(field(action, "path"))),
            "search" => ("Search", command()),
            "listFiles" => ("List", command()),
            _ => ("Bash", command()),
        };
        let mut tool = Tool {
            id,
            name: Some(name.to_owned()),
            label: Some(label),
            status: Some(status),
            ..Tool::default()
        };
        if done {
            let out = field(item, "aggregatedOutput");
            let exit = count(item.get("exitCode"));
            let known = item.get("aggregatedOutput").is_some_and(Value::is_string);
            tool.output = Some(clip(out, 8000));
            tool.bytes = known.then_some(out.len());
            tool.lines = Some(count_lines(out));
            tool.test_summary = test_summary(out, exit, status == Status::Error);
            if let Some(exit) = exit.filter(|exit| *exit != 0) {
                tool.status = Some(Status::Error);
                tool.error = Some(format!("exit {exit}"));
            }
        }
        tool
    }
}

fn returned(base: &mut Base, item: &Value, mut tool: Tool, done: bool) -> Tool {
    if let Some(error) = set(item, "error") {
        tool.status = Some(Status::Error);
        tool.error = Some(one_line(&plain(error.get("message")), 200));
    } else if done && let Some(result) = set(item, "result") {
        let delegated = tool.name.as_deref() == Some("blackseal.delegate");
        if delegated
            && tool.status == Some(Status::Done)
            && let Some(receipt) = receipt(result)
        {
            base.emit(Event::Receipt(receipt));
        }
        let content = result.get("content").filter(|content| !content.is_null());
        let out = result_text(content);
        tool.output = Some(clip(&out, 8000));
        tool.bytes = content.map(|_| out.len());
        tool.lines = Some(count_lines(&out));
    }
    tool
}
