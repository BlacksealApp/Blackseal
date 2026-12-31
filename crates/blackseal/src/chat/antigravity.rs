use std::collections::{HashMap, HashSet, VecDeque};

use serde_json::{Value, json};

use super::{
    Base, Event, Message, Part, Place, Request, Status, Thought, Tool, Usage,
    rows::{clip, count, count_lines, field, one_line, plain, receipt, set},
    test_summary, tool_name,
};
use crate::transcript::string;

#[derive(Debug)]
pub(super) struct Antigravity {
    place: Place,
    pending: usize,
    session: bool,
    root_session: Option<String>,
    results: u64,
    reported: bool,
    landed: bool,
    steps: HashSet<String>,
    usage: HashMap<String, i64>,
    unlanded: VecDeque<String>,
}

fn tool(raw: &str) -> String {
    match raw {
        "run_command" => "Bash",
        "read_file" | "view_file" => "Read",
        "write_to_file" => "Write",
        "replace_file_content" | "multi_replace_file_content" => "Edit",
        "grep_search" => "Grep",
        "find_by_name" => "Glob",
        "list_dir" => "List",
        "search_web" => "WebSearch",
        "read_url_content" => "WebFetch",
        _ => return tool_name(raw),
    }
    .to_owned()
}

fn first<'a>(value: &'a Value, names: &[&str]) -> Option<&'a Value> {
    names.iter().find_map(|name| set(value, name))
}

fn named<'a>(params: &'a Value, names: [&str; 3]) -> Option<&'a str> {
    let mut found = names.iter().filter_map(|name| params.get(name));
    found.find(|value| !value.is_null())?.as_str()
}

fn label(place: &Place, raw: &str, params: &Value) -> String {
    if let Some(command) = set(params, "CommandLine") {
        return one_line(&string(Some(command)), 140);
    }
    let files = ["Path", "AbsolutePath", "TargetFile", "DirectoryPath"];
    if let Some(file) = first(params, &files) {
        return place.rel(file.as_str().unwrap_or_default());
    }
    match first(params, &["Query", "SearchPath"]) {
        Some(query) => one_line(&string(Some(query)), 100),
        None => place.describe(raw, params),
    }
}

fn measure(usage: Option<&Value>, id: &str) -> Option<Usage> {
    let usage = usage.filter(|usage| usage.is_object())?;
    let known = |name| usage.get(name).is_some_and(|value| !value.is_null());
    let number = |name| count(usage.get(name)).unwrap_or_default();
    let (raw, cached) = (number("input_tokens"), number("cache_read_tokens"));
    let output = number("output_tokens") + number("thinking_tokens");
    let total = number("total_tokens");
    let off = |sum: i64| (total - sum).abs();
    let includes =
        total > 0 && cached > 0 && raw >= cached && off(raw + output) < off(raw + cached + output);
    let input = if includes { raw } else { raw + cached };
    if input == 0 && output == 0 {
        return None;
    }
    let cached = cached.min(input);
    let read = known("cache_read_tokens");
    Some(Usage {
        id: Some(id.to_owned()),
        input: Some(input),
        request: Some(Request {
            id: id.into(),
            uncached: (known("input_tokens") && read).then_some(input - cached),
            cached: read.then_some(cached),
            output: known("output_tokens").then_some(output),
        }),
        cached: Some(cached),
        output: Some(output),
        used: Some(input),
        fresh: Some((input - cached).max(0) + output),
        ..Usage::default()
    })
}

fn child_conversation_id(out: Option<&Value>) -> Option<String> {
    let pick = |value: &Value| {
        ["conversationId", "conversation_id"]
            .into_iter()
            .find_map(|key| value.get(key).and_then(Value::as_str))
            .filter(|id| !id.is_empty())
            .map(str::to_owned)
    };
    let out = out?;
    if let Some(found) = pick(out) {
        return Some(found);
    }
    if let Some(text) = out
        .as_str()
        .or_else(|| out.get("content").and_then(|c| c.get(0)).and_then(|c| c.get("text")).and_then(Value::as_str))
        && let Ok(parsed) = serde_json::from_str::<Value>(text)
        && let Some(found) = pick(&parsed)
    {
        return Some(found);
    }
    let words = plain(Some(out));
    for needle in ["conversationId", "conversation_id"] {
        if let Some(at) = words.find(needle) {
            let tail = words.get(at + needle.len()..).unwrap_or_default();
            let candidate: String = tail
                .chars()
                .skip_while(|ch| matches!(ch, '"' | '\'' | ':' | '=' | ' '))
                .take_while(|ch| ch.is_ascii_alphanumeric() || *ch == '-' || *ch == '_')
                .collect();
            if candidate.len() >= 8 {
                return Some(candidate);
            }
        }
    }
    None
}

impl Antigravity {
    pub(super) fn new(place: Place) -> Self {
        Self {
            place,
            pending: 0,
            session: false,
            root_session: None,
            results: 0,
            reported: false,
            landed: false,
            steps: HashSet::new(),
            usage: HashMap::new(),
            unlanded: VecDeque::new(),
        }
    }

    fn land(&mut self, base: &mut Base) {
        if let Some(text) = self.unlanded.pop_front() {
            base.emit(Event::Landed { text });
        }
    }

    pub(super) fn send(&mut self, base: &mut Base, message: Message) {
        if !base.busy {
            base.turn_started();
        }
        self.pending += 1;
        let mut body = message.text.clone();
        if !message.images.is_empty() {
            let paths: Vec<_> = message.images.into_iter().map(|image| image.path).collect();
            body = format!("{body}\n\nAttached: {}", paths.join(", "));
        }
        self.unlanded.push_back(message.text);
        base.write(json!({
            "event": "user",
            "message": { "role": "user", "content": body },
        }));
    }

    pub(super) fn line(&mut self, base: &mut Base, line: &Value, now: i64) {
        match field(line, "event") {
            "init" => {
                let session = field(line, "conversation_id");
                if !session.is_empty() && !self.session {
                    self.session = true;
                    self.root_session = Some(session.to_owned());
                    base.emit(Event::Session(session.to_owned()));
                }
                let model = line.get("init").map_or("", |init| field(init, "model"));
                base.emit(Event::Model(model.to_owned()));
            }
            "step_update" => self.step(base, line.get("step_update").unwrap_or(&Value::Null), now),
            "result" => self.result(base, line),
            _ => {}
        }
    }

    fn child_step(&self, base: &mut Base, conv: &str, step: &Value, now: i64) {
        match field(step, "step_type") {
            "tool" => {
                let info = step.get("tool_info").unwrap_or(&Value::Null);
                let raw = [field(step, "tool_name"), field(info, "name"), "tool"]
                    .into_iter()
                    .find(|raw| !raw.is_empty())
                    .unwrap_or_default();
                let params = info.get("parameters").unwrap_or(&Value::Null);
                let state = field(step, "state");
                let failed = ["ERROR", "FAIL", "CANCEL"]
                    .iter()
                    .any(|bad| state.contains(bad));
                let detail = label(&self.place, raw, params);
                let entry = if detail.is_empty() {
                    tool(raw)
                } else {
                    format!("{} {detail}", tool(raw))
                };
                let entry = if failed {
                    format!("Error: {entry}")
                } else {
                    entry
                };
                base.children.step(conv, "gemini", &entry, now);
            }
            "agent_response" => {
                let text = one_line(field(step, "text_delta"), 120);
                if !text.is_empty() {
                    base.children.step(conv, "gemini", &text, now);
                }
            }
            _ => {}
        }
    }

    fn step(&mut self, base: &mut Base, step: &Value, now: i64) {
        let part = |name| string(step.get(name));
        let conv = part("conversation_id");
        if let Some(root) = self.root_session.as_deref()
            && !conv.is_empty()
            && conv != root
        {
            self.child_step(base, &conv, step, now);
            return;
        }
        let id = format!("agy:{conv}:{}", part("step_index"));
        match field(step, "step_type") {
            "user_input" => {
                if self.steps.insert(id) {
                    self.landed = true;
                    self.land(base);
                }
            }
            "agent_response" => {
                let delta = |name| Some(field(step, name).to_owned()).filter(|new| !new.is_empty());
                if let Some(delta) = delta("thinking_delta") {
                    let thought = Thought::Delta { delta };
                    let id = format!("{id}:think");
                    base.emit(Event::Think { id, thought });
                }
                if let Some(delta) = delta("text_delta") {
                    let part = Part::Delta(delta);
                    let id = id.clone();
                    base.emit(Event::Text { id, part });
                }
                if field(step, "state") == "DONE" {
                    self.measured(base, step, id);
                }
            }
            "tool" => self.tool(base, step, id, now),
            _ => {}
        }
    }

    fn measured(&mut self, base: &mut Base, step: &Value, id: String) {
        let Some(mut usage) = measure(step.get("usage"), &id) else {
            return;
        };
        self.reported = true;
        if step.get("step_index").is_none_or(Value::is_null) {
            if let Some(request) = &mut usage.request {
                request.id = Value::Null;
            }
        } else {
            let fresh = usage.fresh.unwrap_or_default();
            let before = self.usage.get(&id).copied();
            usage.repeat = before.is_some();
            usage.fresh = Some((fresh - before.unwrap_or_default()).max(0));
            self.usage.insert(id, fresh.max(before.unwrap_or_default()));
        }
        base.emit(Event::Usage(Box::new(usage)));
    }

    fn tool(&mut self, base: &mut Base, step: &Value, id: String, now: i64) {
        let info = step.get("tool_info").unwrap_or(&Value::Null);
        let raw = [field(step, "tool_name"), field(info, "name"), "tool"];
        let raw = raw.into_iter().find(|raw| !raw.is_empty());
        let raw = raw.unwrap_or_default();
        let name = tool(raw);
        let params = info.get("parameters").unwrap_or(&Value::Null);
        let state = field(step, "state");
        let failed = ["ERROR", "FAIL", "CANCEL"]
            .iter()
            .any(|bad| state.contains(bad));
        let over = failed || state == "DONE";
        if !self.steps.insert(id.clone()) && !over {
            return;
        }
        let out = info.get("output").filter(|_| over);
        if raw == "invoke_subagent" {
            let role = [field(params, "Role"), field(params, "TypeName")]
                .into_iter()
                .find(|value| !value.is_empty())
                .unwrap_or("Subagent");
            let task = field(params, "Prompt");
            let model = set(params, "Model")
                .and_then(Value::as_str)
                .filter(|value| *value != "inherit")
                .map(str::to_owned);
            base.children
                .start(&id, "gemini", role, task, model, now);
            if over {
                if let Some(conv_id) = child_conversation_id(out) {
                    base.children.alias(&id, &conv_id);
                } else if failed {
                    let note = one_line(&plain(out), 120);
                    base.children.finish(
                        &id,
                        Status::Error,
                        (!note.is_empty()).then_some(note.as_str()),
                    );
                } else {
                    base.children.finish(&id, Status::Done, None);
                }
            }
        } else if raw == "manage_subagents" && over {
            let action = field(params, "Action");
            if action == "kill_all" {
                base.children.finish_all();
            } else if action == "kill" {
                for cid in params
                    .get("ConversationIds")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                {
                    base.children.finish(cid, Status::Done, None);
                }
            }
        } else if raw == "send_message" {
            let recipient = field(params, "Recipient");
            let message = one_line(field(params, "Message"), 100);
            if !recipient.is_empty()
                && !message.is_empty()
                && base.children.slice().iter().any(|c| c.id == recipient)
            {
                base.children
                    .step(recipient, "gemini", &format!("Message: {message}"), now);
            }
        }
        let bridge = raw == "call_mcp_tool"
            && named(params, ["ServerName", "server_name", "server"]) == Some("blackseal")
            && named(params, ["ToolName", "tool_name", "tool"]) == Some("delegate");
        if (bridge || name == "blackseal.delegate" || raw == "mcp_blackseal_delegate")
            && !failed
            && let Some(receipt) = out.and_then(receipt)
        {
            base.emit(Event::Receipt(receipt));
        }
        let words = over.then(|| crate::history::strip_reminders(&plain(out)));
        let written = out.and_then(Value::as_str);
        base.emit(Event::Tool(Box::new(Tool {
            id,
            name: Some(name),
            label: Some(label(&self.place, raw, params)),
            status: Some(match (failed, over) {
                (true, _) => Status::Error,
                (_, true) => Status::Done,
                _ => Status::Running,
            }),
            output: words.as_deref().map(|words| clip(words, 12_000)),
            test_summary: words.and_then(|words| test_summary(&words, None, failed)),
            bytes: written.map(str::len),
            lines: written.map(count_lines),
            ..Tool::default()
        })));
    }

    fn result(&mut self, base: &mut Base, line: &Value) {
        let result = line.get("result").unwrap_or(&Value::Null);
        if !self.reported {
            self.results += 1;
            let talk = set(line, "conversation_id").or_else(|| set(result, "conversation_id"));
            let talk = talk.map_or_else(|| "turn".to_owned(), |talk| string(Some(talk)));
            let id = format!("agy:{talk}:r{}", self.results);
            let usage = set(result, "usage").or_else(|| line.get("usage"));
            if let Some(usage) = measure(usage, &id) {
                base.emit(Event::Usage(Box::new(usage)));
            }
        }
        self.reported = false;
        self.pending = self.pending.saturating_sub(1);
        let status = field(result, "status");
        if status == "SUCCESS" && !self.landed {
            self.land(base);
        }
        self.landed = false;
        if self.pending > 0 {
            return;
        }
        self.steps.clear();
        self.usage.clear();
        self.unlanded.clear();
        base.turn_ended();
        let failed = !["", "SUCCESS"].contains(&status) && !base.stopping;
        let error = failed.then(|| {
            let reason = set(result, "error").map(|error| string(Some(error)));
            reason.unwrap_or_else(|| status.to_owned())
        });
        base.done(base.stopping, error);
    }
}
