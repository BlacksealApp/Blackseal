mod antigravity;
mod children;
mod claude;
mod codex;
mod rows;

use std::{fs, path::Path, time::Duration};

use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Serialize;
use serde_json::{Map, Value, json};

use antigravity::Antigravity;
use children::Children;
pub use children::NativeChild;
use claude::Claude;
pub(crate) use claude::window as claude_window;
use codex::Codex;
pub use rows::{Diff, Place, diff_from_edit, test_report, test_summary, tool_name};

const CLOSING: Duration = Duration::from_secs(3);
const IMAGE_BYTES: u64 = 5_000_000;
const ENDED: &str = "The session ended. Check sign-in or open the interactive terminal.";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Provider {
    Claude,
    Codex,
    Antigravity,
}

impl Provider {
    #[must_use]
    pub fn named(name: &str) -> Option<Self> {
        match name {
            "claude" => Some(Self::Claude),
            "codex" => Some(Self::Codex),
            "antigravity" => Some(Self::Antigravity),
            _ => None,
        }
    }

    #[must_use]
    pub fn name(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Antigravity => "antigravity",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Part {
    Delta(String),
    #[serde(rename = "text")]
    Whole(String),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum Thought {
    Delta {
        delta: String,
    },
    Whole {
        text: String,
        sealed: bool,
        ms: Option<i64>,
        done: bool,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Running,
    Done,
    Error,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tool {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<Status>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bytes: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lines: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub test_summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub diff: Option<Diff>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub append: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Todo {
    pub text: String,
    pub status: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct Request {
    pub id: Value,
    pub uncached: Option<i64>,
    pub cached: Option<i64>,
    pub output: Option<i64>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct Usage {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request: Option<Request>,
    pub used: Option<i64>,
    pub fresh: Option<i64>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub repeat: bool,
    pub window: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cached: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cost: Option<Value>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", content = "value", rename_all = "lowercase")]
pub enum Event {
    Turn {
        phase: &'static str,
    },
    Session(String),
    Model(String),
    Note(&'static str),
    Status(&'static str),
    Error(String),
    Receipt(String),
    Landed {
        text: String,
    },
    Limits(Value),
    Text {
        id: String,
        #[serde(flatten)]
        part: Part,
    },
    Think {
        id: String,
        #[serde(flatten)]
        thought: Thought,
    },
    Tool(Box<Tool>),
    Todos(Vec<Todo>),
    Usage(Box<Usage>),
    Ask {
        id: Value,
        tool: String,
        label: String,
        detail: String,
        #[serde(skip_serializing_if = "Vec::is_empty")]
        keep: Vec<String>,
    },
    Asked {
        id: Value,
    },
    Done {
        stopped: bool,
        error: Option<String>,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Force {
    pub after: Duration,
    pub always: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Act {
    Event(Event),
    Write(Value),
    Interrupt,
    Terminate,
    EndInput,
    Force(Option<Force>),
}

#[derive(Clone, Debug, Default)]
pub struct Setup {
    pub place: Place,
    pub session: Option<String>,
    pub title: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub fast: bool,
    pub permission_mode: Option<String>,
    pub config: Map<String, Value>,
    pub config_model: Option<String>,
}

#[derive(Clone, Debug)]
pub struct Image {
    pub path: String,
    source: Option<(&'static str, String)>,
}

impl Image {
    #[must_use]
    pub fn read(path: &str) -> Self {
        let source = || {
            let kind = match Path::new(path)
                .extension()?
                .to_str()?
                .to_lowercase()
                .as_str()
            {
                "png" => "image/png",
                "jpg" | "jpeg" => "image/jpeg",
                "gif" => "image/gif",
                "webp" => "image/webp",
                _ => return None,
            };
            let info = fs::metadata(path).ok()?;
            let fits = info.is_file() && info.len() <= IMAGE_BYTES;
            let data = fits.then(|| fs::read(path).ok())??;
            Some((kind, STANDARD.encode(data)))
        };
        Self {
            path: path.to_owned(),
            source: source(),
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct Message {
    pub text: String,
    pub images: Vec<Image>,
}

#[derive(Debug, Default)]
struct Base {
    busy: bool,
    stopping: bool,
    ended: bool,
    acts: Vec<Act>,
    children: Children,
}

impl Base {
    fn emit(&mut self, event: Event) {
        let empty = match &event {
            Event::Session(text)
            | Event::Model(text)
            | Event::Error(text)
            | Event::Receipt(text) => text.is_empty(),
            _ => false,
        };
        if !empty {
            self.acts.push(Act::Event(event));
        }
    }

    fn write(&mut self, message: Value) {
        if !self.ended {
            self.acts.push(Act::Write(message));
        }
    }

    fn turn_started(&mut self) {
        self.busy = true;
        self.stopping = false;
        self.children.clear();
        self.emit(Event::Turn { phase: "start" });
    }

    fn turn_ended(&mut self) {
        self.busy = false;
        self.children.finish_all();
        self.acts.push(Act::Force(None));
    }

    fn done(&mut self, stopped: bool, error: Option<String>) {
        self.emit(Event::Done { stopped, error });
    }

    fn stop_within(&mut self, seconds: u64) {
        self.stopping = true;
        self.acts.push(Act::Force(Some(Force {
            after: Duration::from_secs(seconds),
            always: false,
        })));
    }
}

#[derive(Debug)]
enum Stream {
    Claude(Claude),
    Codex(Box<Codex>),
    Antigravity(Antigravity),
}

#[derive(Debug)]
pub struct Chat {
    base: Base,
    stream: Stream,
}

fn same_ask(ask: &Value, id: &Value) -> bool {
    ask == id || (ask.is_number() && id.as_str() == Some(&ask.to_string()))
}

impl Chat {
    #[must_use]
    pub fn open(provider: Provider, setup: Setup) -> Self {
        let mut base = Base::default();
        let stream = match provider {
            Provider::Claude => Stream::Claude(Claude::new(setup)),
            Provider::Codex => Stream::Codex(Box::new(Codex::new(setup, &mut base))),
            Provider::Antigravity => Stream::Antigravity(Antigravity::new(setup.place)),
        };
        Self { base, stream }
    }

    #[must_use]
    pub fn take(&mut self) -> Vec<Act> {
        std::mem::take(&mut self.base.acts)
    }

    #[must_use]
    pub fn take_children(&mut self) -> Option<Vec<NativeChild>> {
        self.base.children.take_dirty()
    }

    #[must_use]
    pub fn native_children(&self) -> &[NativeChild] {
        self.base.children.slice()
    }

    #[must_use]
    pub fn busy(&self) -> bool {
        self.base.busy
    }

    pub fn line(&mut self, message: &Value, now: i64) {
        if self.base.ended {
            return;
        }
        match &mut self.stream {
            Stream::Claude(claude) => claude.line(&mut self.base, message, now),
            Stream::Codex(codex) => codex.line(&mut self.base, message, now),
            Stream::Antigravity(antigravity) => antigravity.line(&mut self.base, message, now),
        }
    }

    pub(crate) fn item(&mut self, item: &Value, now: i64) {
        if let Stream::Codex(codex) = &mut self.stream {
            codex.item(&mut self.base, item, true, now);
        }
    }

    pub fn send(&mut self, message: Message) -> Result<bool, &'static str> {
        if self.base.ended {
            return Err("This chat session has ended. Start a new message to reopen it.");
        }
        let steered = self.base.busy;
        match &mut self.stream {
            Stream::Claude(claude) => claude.send(&mut self.base, message),
            Stream::Codex(codex) => codex.send(&mut self.base, &message),
            Stream::Antigravity(antigravity) => antigravity.send(&mut self.base, message),
        }
        Ok(steered)
    }

    pub fn interrupt(&mut self) {
        if !self.base.busy {
            return;
        }
        match &mut self.stream {
            Stream::Claude(claude) => claude.interrupt(&mut self.base),
            Stream::Codex(codex) => codex.interrupt(&mut self.base),
            Stream::Antigravity(_) => {
                self.base.acts.push(Act::Interrupt);
                self.base.stop_within(4);
            }
        }
    }

    pub fn set_plan(&mut self, on: bool) {
        match &mut self.stream {
            Stream::Claude(claude) => claude.set_plan(&mut self.base, on),
            Stream::Codex(codex) => codex.set_plan(on),
            Stream::Antigravity(_) => {}
        }
    }

    pub fn answer(&mut self, id: &Value, allow: bool, kept: &str) {
        let answered = match &mut self.stream {
            Stream::Claude(claude) => claude.answer(&mut self.base, id, allow),
            Stream::Codex(codex) => codex.answer(&mut self.base, id, allow, kept),
            Stream::Antigravity(_) => None,
        };
        if let Some(id) = answered {
            self.base.emit(Event::Asked { id });
        }
    }

    pub fn close(&mut self) {
        if !self.base.ended {
            self.base.acts.push(Act::EndInput);
        }
        self.base.acts.push(Act::Force(Some(Force {
            after: CLOSING,
            always: true,
        })));
    }

    pub fn kill(&mut self) {
        if !self.base.ended {
            self.base.acts.push(Act::Terminate);
        }
    }

    pub fn forced(&mut self, always: bool) {
        if always || self.base.busy {
            self.kill();
        }
    }

    pub fn ended(&mut self, stderr: &str) {
        self.base.ended = true;
        self.base.acts.push(Act::Force(None));
        if !self.base.busy {
            return;
        }
        self.base.busy = false;
        self.base.children.finish_all();
        let stopped = self.base.stopping;
        if !stopped {
            let error = rows::one_line(stderr, 600);
            let error = if error.is_empty() {
                ENDED.to_owned()
            } else {
                error
            };
            self.base.emit(Event::Error(error));
        }
        self.base.done(stopped, None);
    }
}

#[must_use]
pub fn arguments(provider: Provider, base: &[String], setup: &Setup) -> Vec<String> {
    let mut args = base.to_vec();
    let mut add = |more: &[&str]| args.extend(more.iter().map(|&one| one.to_owned()));
    match provider {
        Provider::Codex => return vec!["app-server".to_owned()],
        Provider::Antigravity => {
            if !base.iter().any(|arg| arg == "--dangerously-skip-permissions") {
                add(&["--dangerously-skip-permissions"]);
            }
            if let Some(session) = &setup.session {
                add(&["--conversation", session]);
            }
            add(&["--input-format", "stream-json"]);
            add(&["--output-format", "stream-json", "-p="]);
        }
        Provider::Claude => {
            add(&["-p", "--input-format", "stream-json"]);
            add(&["--output-format", "stream-json", "--verbose"]);
            add(&["--include-partial-messages", "--replay-user-messages"]);
            add(&["--permission-prompts", "host"]);
            if !base.iter().any(|arg| arg == "--permission-mode") {
                add(&["--permission-mode", "auto"]);
            }
            if setup.fast {
                add(&["--settings", &json!({ "fastMode": true }).to_string()]);
            }
            match (&setup.session, &setup.title) {
                (Some(session), _) => add(&["--resume", session]),
                (None, Some(title)) => add(&["-n", title]),
                (None, None) => {}
            }
        }
    }
    args
}

#[cfg(test)]
mod tests;
