use std::{
    collections::{BTreeMap, BTreeSet, VecDeque},
    fs::OpenOptions,
    io::Write,
    path::Path,
    sync::PoisonError,
    time::Duration,
};

use serde_json::{Value, json};

use super::{
    Answer, Desk, Job, Kind, Outcome, Step, Waking, chatty, fail,
    follows::Follow,
    ops::Sending,
    pipes::{Opening, Reader, codex_overrides},
    records::plain_title,
    runs::Wanted,
    text,
    tools::{Caller, Searches},
    uuid,
    wakes::{Ended, ToSelf},
};
use crate::{
    chat::{Event, Image, Message, NativeChild, Part, Place, Provider, Setup, Status, test_report},
    clock::Timer,
    jobs::{self, Held},
    launch::{Run, title},
    limits::{json_number, rounded},
    scope::Mode,
    store::truthy,
    task_usage::{self, Begin, Task},
    text::{cut, slice, trim, units},
    transcript::Transcript,
    wake_text::goal,
    workspace::{is_folder, working_directory},
};

const IDLE: Duration = Duration::from_mins(15);
const PART: usize = 4000;
const REPLY: usize = 12_000;
const OWED: usize = 5;
const GONE: &str = "That conversation is gone. Start a new one.";
const PARTS: [(&str, &str, bool); 6] = [
    ("goal", "Goal", true),
    ("decisions", "Decisions", false),
    ("done", "Done", false),
    ("paths", "Changed paths", false),
    ("checks", "Checks", false),
    ("next", "Next", true),
];

pub(super) struct Turn {
    pub serial: u64,
    pub at: i64,
    pub wake: Option<String>,
    pub steered: Vec<String>,
    pub error: Option<String>,
    pub text: String,
    pub task: Option<String>,
}

struct Sent {
    task: Task,
    key: String,
    text: String,
    wake: Option<String>,
    siblings: Vec<String>,
    client: Value,
}

#[derive(Default)]
struct Log {
    lines: Vec<Value>,
    texts: Vec<(String, String)>,
    started_at: Option<i64>,
}

pub(super) struct Session {
    pub serial: u64,
    pub record: String,
    pub turn: Option<Turn>,
    pub user_stopped: bool,
    launch_key: String,
    cwd: String,
    run: Run,
    sent: Vec<Sent>,
    idle: Option<Timer>,
    last_text: String,
    log: Option<Log>,
    tasks: task_usage::Session,
    search: Searches,
    pub native_children: Vec<NativeChild>,
}

#[derive(Default)]
pub(super) struct Chats {
    pub sessions: BTreeMap<String, Session>,
    pub live: BTreeMap<String, Transcript>,
    pub follows: BTreeMap<String, Follow>,
    planning: BTreeSet<String>,
    queues: BTreeMap<String, VecDeque<Step>>,
}

impl Chats {
    pub(super) fn turn(&self, agent: &str) -> Option<&Turn> {
        self.sessions.get(agent)?.turn.as_ref()
    }

    pub(super) fn turn_mut(&mut self, agent: &str) -> Option<&mut Turn> {
        self.sessions.get_mut(agent)?.turn.as_mut()
    }
}

impl Log {
    fn add(&mut self, kind: &str, value: &Value, at: i64) {
        self.lines
            .push(json!({ "kind": kind, "value": value, "at": at }));
    }

    fn user(&mut self, said: &str, at: i64) {
        self.started_at = Some(at);
        self.add("user", &json!({ "text": said }), at);
    }

    fn take_texts(&mut self, at: i64) {
        for (id, said) in std::mem::take(&mut self.texts) {
            self.add("text", &json!({ "id": id, "text": said }), at);
        }
    }

    fn hear(&mut self, event: &Event, at: i64) -> bool {
        match event {
            Event::Text { id, part } => {
                let place = self.texts.iter().position(|(known, _)| known == id);
                let place = place.unwrap_or_else(|| {
                    self.texts.push((id.clone(), String::new()));
                    self.texts.len() - 1
                });
                if let Some((_, said)) = self.texts.get_mut(place) {
                    match part {
                        Part::Delta(more) => said.push_str(more),
                        Part::Whole(whole) => said.clone_from(whole),
                    }
                }
            }
            Event::Tool(tool) if tool.status != Some(Status::Running) => {
                self.take_texts(at);
                let tool = serde_json::to_value(tool).unwrap_or_default();
                self.add("tool", &tool, at);
            }
            Event::Done { .. } => {
                self.take_texts(at);
                let ms = self.started_at.map(|start| at - start);
                self.add("turn", &json!({ "ms": ms }), at);
                return true;
            }
            _ => {}
        }
        false
    }

    fn write(&mut self, folder: &Path, session: &str) {
        let named = (8..=64).contains(&session.len())
            && session
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'));
        if !named || self.lines.is_empty() {
            return;
        }
        let lines: Vec<String> = self.lines.iter().map(Value::to_string).collect();
        let lines = lines.join("\n") + "\n";
        let written = crate::store::create_dir(folder)
            .and_then(|()| {
                crate::store::private(OpenOptions::new().append(true).create(true))
                    .open(folder.join(format!("{session}.jsonl")))
            })
            .and_then(|mut file| file.write_all(lines.as_bytes()));
        if written.is_ok() {
            self.lines.clear();
        }
    }
}

fn filled(value: &str) -> Option<String> {
    Some(value.to_owned()).filter(|value| !value.is_empty())
}

fn first_words(message: &Sending) -> &str {
    let wake = message.wake.as_ref().map(|wake| wake.body.as_str());
    [wake, Some(message.shown.as_str())]
        .into_iter()
        .flatten()
        .find(|words| !words.is_empty())
        .unwrap_or(&message.text)
}

fn thousands(size: f64) -> f64 {
    rounded(size / 1000.0)
}

fn handoff_text(args: &Value) -> Outcome<String> {
    let mut parts = Vec::new();
    for (name, heading, required) in PARTS {
        let part = trim(text(args, name));
        if required && part.is_empty() {
            return fail("A handoff needs a goal and a next step.");
        }
        if units(part) > PART {
            return fail("Keep each part of the handoff under 4,000 characters.");
        }
        if !part.is_empty() {
            parts.push(format!("{heading}:\n{part}"));
        }
    }
    Ok(parts.join("\n\n"))
}

impl Desk {
    pub(super) fn planning(&self, agent: &str) -> bool {
        self.chats.planning.contains(agent)
    }

    pub(super) fn replying(&self, agent: &str) -> bool {
        let session = self.chats.sessions.get(agent);
        let pipe = session.and_then(|session| self.pipes.get(&session.serial));
        pipe.is_some_and(|pipe| pipe.chat.busy())
    }

    fn job_session(&self, agent: &str) -> Option<&Session> {
        let session = self.chats.sessions.get(agent)?;
        self.chat_job(agent, session.serial).map(|_| session)
    }

    fn chat_job(&self, agent: &str, serial: u64) -> Option<&Job> {
        self.job(agent)
            .filter(|job| matches!(job.kind, Kind::Chat { session, .. } if session == serial))
    }

    pub(super) fn chat_of(&self, agent: &str) -> Option<String> {
        self.job_session(agent)
            .map(|session| session.record.clone())
    }

    pub(super) fn origin_of(&self, agent: &str) -> Option<String> {
        self.chat_of(agent)
            .or_else(|| Some(self.chats.sessions.get(agent)?.record.clone()))
    }

    pub(super) fn task_of(&self, agent: &str) -> Option<String> {
        self.job_session(agent)?.turn.as_ref()?.task.clone()
    }

    pub(super) fn idle_caller(&self, token: &str) -> Option<Caller> {
        let mut sessions = self.chats.sessions.iter();
        let (agent, session) = sessions.find(|(_, session)| session.run.key == token)?;
        Some(Caller {
            agent: agent.clone(),
            serial: None,
            cwd: session.cwd.clone(),
            search: Searches::clone(&session.search),
        })
    }

    pub(super) fn idle_sessions(&self) -> Vec<String> {
        let agents = self.chats.sessions.keys();
        agents
            .filter(|agent| self.job(agent).is_none())
            .cloned()
            .collect()
    }

    pub(super) fn in_turn(&mut self, agent: &str, task: Step) {
        if let Some(queue) = self.chats.queues.get_mut(agent) {
            queue.push_back(task);
        } else {
            self.chats.queues.insert(agent.to_owned(), VecDeque::new());
            task(self);
        }
    }

    pub(super) fn turn_over(&mut self, agent: &str) {
        let queue = self.chats.queues.get_mut(agent);
        match queue.and_then(VecDeque::pop_front) {
            Some(next) => self.soon(next),
            None => {
                self.chats.queues.remove(agent);
            }
        }
    }

    pub(super) fn send_chat(&mut self, agent: &str, message: Sending, answer: Answer) {
        let id = agent.to_owned();
        self.in_turn(
            agent,
            Box::new(move |desk| {
                let over = id.clone();
                let then: Answer = Box::new(move |desk, sent| {
                    answer(desk, sent);
                    desk.turn_over(&over);
                });
                desk.deliver(&id, message, then);
            }),
        );
    }

    fn deliver(&mut self, agent: &str, message: Sending, answer: Answer) {
        let (pane, before) = match self.place_for(agent, &message) {
            Ok(place) => place,
            Err(fault) => return answer(self, Err(fault)),
        };
        if let Some(follow) = self.chats.follows.get_mut(agent) {
            follow.queued.push(message);
            return answer(self, Ok(json!({ "following": true, "chat": before })));
        }
        if self.replying(agent) {
            return self.post(agent, &before, message, answer);
        }
        let selected = self.state("currentChat").get(agent).cloned();
        let returns = message.wake.as_ref().is_some_and(|wake| wake.auto_return);
        let (chat, message) = self.roll_over(&pane, &before, message);
        if chat == before {
            return self.post(agent, &chat, message, answer);
        }
        let (agent, rolled) = (agent.to_owned(), chat.clone());
        let id = agent.clone();
        let then: Answer = Box::new(move |desk, sent| {
            if sent.is_err() {
                desk.undo_rolled(&agent, &rolled, selected);
            } else if !returns {
                desk.continue_in(&agent, &before, &rolled);
            }
            answer(desk, sent);
        });
        self.post(&id, &chat, message, then);
    }

    fn undo_rolled(&mut self, agent: &str, chat: &str, selected: Option<Value>) {
        self.drop_record(agent, chat);
        self.edit_map("currentChat", |current| match selected {
            Some(selected) => current.insert(agent.into(), selected),
            None => current.shift_remove(agent),
        });
        self.save();
        self.sync();
    }

    fn continue_in(&mut self, agent: &str, before: &str, chat: &str) {
        let point = |letter: &mut Value| {
            let from = text(letter, "origin") == before && text(letter, "fromId") == agent;
            let to = text(letter, "chat") == before
                && text(letter, "toId") == agent
                && !truthy(letter.get("agentRead"));
            if let Some(letter) = letter.as_object_mut() {
                if from {
                    letter.insert("origin".into(), chat.into());
                }
                if to {
                    letter.insert("chat".into(), chat.into());
                }
            }
        };
        self.store.mail.iter_mut().for_each(point);
        self.edit_list("timers", |timers| timers.iter_mut().for_each(point));
        self.save();
        self.emit(
            "continued",
            &json!({ "agent": agent, "from": before, "to": chat }),
        );
    }

    fn free_to_chat(&self, pane: &Value) -> Outcome<()> {
        let name = text(pane, "name");
        match self.job(text(pane, "id")) {
            Some(job) if job.advisor() => fail(format!(
                "{name} is giving a second opinion. Try again in a moment."
            )),
            Some(job) if !job.chat() => fail(format!("End {name}'s terminal session to chat.")),
            _ => Ok(()),
        }
    }

    fn place_for(&mut self, agent: &str, message: &Sending) -> Outcome<(Value, String)> {
        let pane = self.agent(agent)?.clone();
        let name = text(&pane, "name");
        if !chatty(&pane) {
            return fail(format!("{name} runs in a terminal, so it can't chat."));
        }
        let other = format!("Another conversation with {name} is replying. Stop it or wait.");
        let elsewhere = |chat: &str| !message.chat.is_empty() && message.chat != chat;
        self.free_to_chat(&pane)?;
        if let Some(follow) = self.chats.follows.get(agent) {
            if elsewhere(&follow.record) {
                return fail(other);
            }
            let chat = follow.record.clone();
            return Ok((pane, chat));
        }
        if self.replying(agent)
            && let Some(session) = self.chats.sessions.get(agent)
        {
            if message.wake.as_ref().is_some_and(|wake| wake.auto_return) {
                return fail("Waiting for the current task to finish.");
            }
            if elsewhere(&session.record) {
                return fail(other);
            }
            let chat = session.record.clone();
            return Ok((pane, chat));
        }
        if !message.chat.is_empty() {
            let record = self.record(agent, &message.chat).ok_or(GONE)?;
            if Self::other_provider(&pane, record) {
                return fail(
                    "This conversation used another provider. Start a new one to continue.",
                );
            }
            return Ok((pane, message.chat.clone()));
        }
        let had = self.records(agent).len();
        let chat = self.usual_chat(&pane);
        let fits = self.record(agent, &chat).is_some_and(|record| {
            let moved =
                truthy(record.get("session")) && text(record, "cwd") != self.folder_of(&pane);
            !moved && !Self::other_provider(&pane, record)
        });
        if fits && had > 0 {
            return Ok((pane, chat));
        }
        let chat = if fits {
            chat
        } else {
            self.add_record(&pane, Value::Null)
        };
        self.select(agent, &chat);
        Ok((pane, chat))
    }

    fn fresh_for(&mut self, pane: &Value, before: &str, kind: &str, body: &str) -> String {
        let agent = text(pane, "id");
        let old = self.record(agent, before).cloned().unwrap_or_default();
        let handoff = kind == "handoff";
        let chain = old
            .get("handoffCount")
            .and_then(Value::as_u64)
            .unwrap_or_default();
        let mut fields = json!({
            "title": plain_title(goal(body)),
            "fromHandoff": handoff,
        });
        if handoff
            && let Some(fields) = fields.as_object_mut()
        {
            fields.insert("handoffFrom".into(), before.into());
            fields.insert("handoffCount".into(), (chain + 1).into());
        }
        if let Some(fields) = fields.as_object_mut()
            && let Some(task) = old.get("delegatedTask").filter(|task| truthy(Some(task)))
        {
            fields.insert("delegatedTask".into(), task.clone());
            if let Some(manual) = old.get("manualReturn") {
                fields.insert("manualReturn".into(), manual.clone());
            }
        }
        let current = self.current(agent);
        let next = self.add_record(pane, fields);
        if handoff {
            let at = self.now;
            self.edit_pane(agent, |pane| {
                let total = pane
                    .get("handoffs")
                    .and_then(Value::as_u64)
                    .unwrap_or_default();
                pane.insert("handoffs".into(), (total + 1).into());
                pane.insert("lastHandoffAt".into(), at.into());
            });
        }
        if current.as_deref() == Some(before) {
            self.select(agent, &next);
        }
        next
    }

    fn roll_over(&mut self, pane: &Value, before: &str, mut message: Sending) -> (String, Sending) {
        let agent = text(pane, "id");
        let Some(wake) = &message.wake else {
            return (before.to_owned(), message);
        };
        if wake.auto_return {
            let fields = json!({ "title": plain_title(&wake.body), "delegatedTask": wake.id });
            return (self.add_record(pane, fields), message);
        }
        if wake.kind == "handoff" {
            let next = self.fresh_for(pane, before, wake.kind, &wake.body);
            return (next, message);
        }
        let record = self.record(agent, before).cloned().unwrap_or_default();
        let size = self.context_of(&record);
        let asked = text(pane, "provider") == "antigravity" || truthy(record.get("asked"));
        if wake.user || wake.kind == "wrapup" || size < self.size_limit(&record) || !asked {
            return (before.to_owned(), message);
        }
        let next = self.fresh_for(pane, before, wake.kind, &wake.body);
        message.text = format!(
            "[Blackseal · new conversation. Your previous one (id {}) had grown to {}K tokens, too costly to reload for every message. Search it with the conversations tool if you need something from it.]\n\n{}",
            text(&record, "session"),
            thousands(size),
            message.text
        );
        (next, message)
    }

    fn launch_key(&self, pane: &Value, fast: bool) -> String {
        let or = |name, fallback: Value| {
            let set = pane.get(name).filter(|value| truthy(Some(value)));
            set.cloned().unwrap_or(fallback)
        };
        let coding = text(pane, "provider") == "claude"
            && !truthy(pane.get("endpoint"))
            && self.on("claudeCodingTools");
        json!([
            pane.get("name"),
            or("roles", json!([])),
            pane.get("provider"),
            pane.get("model"),
            or("effort", "".into()),
            or("endpoint", Value::Null),
            fast,
            self.on("usagePilot"),
            coding,
            pane.get("enabled"),
        ])
        .to_string()
    }

    fn post(&mut self, agent: &str, chat: &str, message: Sending, answer: Answer) {
        match self.ready(agent, chat, message.fast) {
            Err(fault) => answer(self, Err(fault)),
            Ok(None) => self.open_and_say(agent.to_owned(), chat.to_owned(), message, answer),
            Ok(Some(session)) => {
                let (exe, env) = (self.env.binary("claude"), self.env.cli());
                let (agent, chat) = (agent.to_owned(), chat.to_owned());
                self.work(
                    move || jobs::owner(exe.as_deref(), &session, &env),
                    move |desk, held| desk.take_back(agent, chat, message, held, answer),
                );
            }
        }
    }

    fn ready(&mut self, agent: &str, chat: &str, fast: bool) -> Outcome<Option<String>> {
        let pane = self.agent(agent)?.clone();
        let replying = self.replying(agent);
        let stale = self.chats.sessions.get(agent).is_some_and(|session| {
            session.record != chat || session.launch_key != self.launch_key(&pane, fast)
        });
        if stale && !replying {
            self.close_chat(agent);
        }
        let record = self.record(agent, chat).ok_or(GONE)?;
        if !self.chats.sessions.contains_key(agent) && !truthy(record.get("session")) {
            let cwd = working_directory(&self.store.state, &pane)?;
            self.mark(agent, chat, "provider", text(&pane, "provider"));
            self.mark(agent, chat, "cwd", cwd);
        }
        let record = self.record(agent, chat).ok_or(GONE)?;
        let cwd = text(record, "cwd");
        if !is_folder(cwd) {
            return fail(format!("This conversation's folder is missing: {cwd}"));
        }
        let session = text(record, "session");
        let held =
            !replying && text(&pane, "provider") == "claude" && self.held_in_background(session);
        Ok(held.then(|| session.to_owned()))
    }

    fn take_back(
        &mut self,
        agent: String,
        chat: String,
        message: Sending,
        held: Held,
        answer: Answer,
    ) {
        let Held::By(owner) = held else {
            return self.open_and_say(agent, chat, message, answer);
        };
        self.close_chat(&agent);
        if owner.busy {
            let followed = self.follow(&agent, &chat, owner, Some(message));
            let told = followed.map(|()| json!({ "following": true, "chat": chat }));
            return answer(self, told);
        }
        let (exe, env) = (self.env.binary("claude"), self.env.cli());
        self.work(
            move || jobs::stop(exe.as_deref(), &owner.id, &env),
            move |desk, _| desk.open_and_say(agent, chat, message, answer),
        );
    }

    fn open_and_say(&mut self, agent: String, chat: String, message: Sending, answer: Answer) {
        if self.chats.sessions.contains_key(&agent) {
            let said = self.say_to(&agent, &chat, message);
            return answer(self, said);
        }
        let Some(cwd) = self
            .record(&agent, &chat)
            .map(|record| text(record, "cwd").to_owned())
        else {
            return answer(self, fail(GONE));
        };
        let wanted = Wanted {
            agent: agent.clone(),
            cwd,
            terminal: false,
        };
        self.run_for(
            wanted,
            Box::new(move |desk, run| {
                let said = run
                    .and_then(|run| desk.open_session(&agent, &chat, &message, run))
                    .and_then(|()| desk.say_to(&agent, &chat, message));
                answer(desk, said);
            }),
        );
    }

    fn open_session(
        &mut self,
        agent: &str,
        chat: &str,
        message: &Sending,
        run: Run,
    ) -> Outcome<()> {
        let pane = self.agent(agent)?.clone();
        self.free_to_chat(&pane)?;
        let record = self.record(agent, chat).ok_or(GONE)?;
        let (cwd, session) = (
            text(record, "cwd").to_owned(),
            filled(text(record, "session")),
        );
        let provider = Provider::named(text(&pane, "provider")).ok_or("Unknown provider.")?;
        let (config, config_model) = codex_overrides(&run.args);
        let setup = Setup {
            place: Place {
                cwd: cwd.clone(),
                home: self.home(),
            },
            session,
            title: Some(title(&pane, first_words(message))),
            model: filled(&self.launcher.effective_model(&pane)),
            effort: filled(text(&pane, "effort")),
            fast: message.fast,
            config,
            config_model,
            ..Setup::default()
        };
        let launch_key = self.launch_key(&pane, message.fast);
        let (serial, _) = self.open_pipe(Opening {
            exe: &run.exe,
            provider,
            args: &run.args,
            cwd: &cwd,
            env: &run.env,
            setup,
            reader: Reader::Chat(agent.to_owned()),
        })?;
        let session = Session {
            serial,
            record: chat.to_owned(),
            turn: None,
            user_stopped: false,
            launch_key,
            cwd,
            run,
            sent: Vec::new(),
            idle: None,
            last_text: String::new(),
            log: (provider == Provider::Antigravity).then(Log::default),
            tasks: task_usage::Session::default(),
            search: Searches::default(),
            native_children: Vec::new(),
        };
        self.chats.sessions.insert(agent.to_owned(), session);
        if self.planning(agent)
            && let Some(pipe) = self.pipes.get_mut(&serial)
        {
            pipe.chat.set_plan(true);
            self.drive(serial);
        }
        Ok(())
    }

    fn say_to(&mut self, agent: &str, chat: &str, message: Sending) -> Outcome {
        let pane = self.agent(agent)?.clone();
        let session = self.chats.sessions.get_mut(agent).ok_or(GONE)?;
        let serial = session.serial;
        let idle = session.idle.take();
        self.cancel(idle);
        let title = plain_title(first_words(&message));
        let now = self.now;
        if let Some(record) = self.record_mut(agent, chat) {
            if !truthy(record.get("title")) {
                record.insert("title".into(), title.into());
            }
            record.insert("model".into(), text(&pane, "model").into());
            record.insert("at".into(), now.into());
        }
        let wake = message.wake.as_ref();
        let mode = message.mode.or_else(|| wake.and_then(|wake| wake.mode));
        let mode = mode.filter(|_| self.on("usagePilot"));
        let whole = mode.map_or_else(String::new, Mode::prompt) + &message.text;
        if !self.replying(agent)
            && let Some(session) = self.chats.sessions.get_mut(agent)
        {
            session.last_text.clone_from(&message.text);
        }
        let images = message.images.iter().map(|path| Image::read(path));
        let images = images.collect();
        let pipe = self
            .pipes
            .get_mut(&serial)
            .ok_or("This chat session has ended. Start a new message to reopen it.")?;
        let steered = pipe.chat.send(Message {
            text: whole.clone(),
            images,
        })?;
        self.drive(serial);
        let task = self.begin_task(agent, &message, mode);
        if !steered {
            self.set_task(agent, &task);
        }
        let joined = |kind| matches!(kind, "answer" | "result");
        let record = self.record(agent, chat);
        if record.is_some_and(|record| truthy(record.get("delegatedTask")))
            && wake.is_none_or(|wake| steered && !joined(wake.kind))
        {
            self.mark(agent, chat, "manualReturn", true);
        }
        let mut said = json!({
            "taskId": task.id,
            "text": wake.map_or(&message.shown, |wake| &wake.body),
            "pending": true,
            "steered": steered,
        });
        if let Some(said) = said.as_object_mut() {
            if !message.files.is_empty() {
                said.insert("files".into(), message.files.clone().into());
            }
            if let Some(wake) = wake {
                let from = json!({ "kind": wake.kind, "label": wake.label, "from": wake.from });
                said.insert("wake".into(), from);
            }
        }
        let entry = self.say(agent, chat, "user", said);
        let (id, siblings) = message.wake.map(|wake| (wake.id, wake.siblings)).unzip();
        let siblings: Vec<String> = siblings.unwrap_or_default();
        if let Some(session) = self.chats.sessions.get_mut(agent) {
            if let Some(log) = &mut session.log {
                log.user(&message.text, now);
            }
            session.sent.push(Sent {
                task,
                key: text(&entry, "key").to_owned(),
                text: whole,
                wake: id.clone(),
                siblings: siblings.clone(),
                client: message.client,
            });
        }
        self.start_job(agent, &pane);
        if let Some(id) = id {
            self.claimed(agent, &id, steered);
        }
        for other in &siblings {
            self.claimed(agent, other, true);
        }
        self.save();
        self.sync();
        Ok(json!({ "steered": steered, "chat": chat }))
    }

    fn begin_task(&mut self, agent: &str, message: &Sending, mode: Option<Mode>) -> Task {
        let wake = message.wake.as_ref();
        let id = wake
            .and_then(|wake| wake.usage.clone())
            .unwrap_or_else(uuid);
        let docket = self.store.state.get("docket").and_then(Value::as_array);
        let new = Begin {
            agent,
            id: &id,
            background: wake.is_some(),
            parent: wake.and_then(|wake| wake.parent.as_deref()),
        };
        let docket = docket.map_or(&[][..], Vec::as_slice);
        let task = task_usage::begin(&mut self.rows, docket, &new, self.now);
        if let Some(mode) = mode {
            let mut rows = self.rows.iter_mut();
            if let Some(row) = rows.find(|row| row.id == task.id && row.agent == task.agent) {
                row.extra.insert("mode".into(), mode.name().into());
            }
        }
        self.keep_rows();
        task
    }

    fn set_task(&mut self, agent: &str, task: &Task) {
        if let Some(session) = self.chats.sessions.get_mut(agent)
            && let Some(turn) = &mut session.turn
        {
            turn.task = Some(task.id.clone());
            session.tasks.change(task.clone());
        }
    }

    fn start_job(&mut self, agent: &str, pane: &Value) {
        if self.job(agent).is_some() {
            return;
        }
        let serial = self.next();
        let Some(session) = self.chats.sessions.get(agent) else {
            return;
        };
        let Some(pipe) = self.pipes.get(&session.serial) else {
            return;
        };
        self.jobs.push(Job {
            agent: agent.to_owned(),
            serial,
            key: session.run.key.clone(),
            cwd: session.cwd.clone(),
            env: session.run.env.clone(),
            provider: text(pane, "provider").to_owned(),
            started_at: self.now,
            life: pipe.life(),
            search: Searches::clone(&session.search),
            kind: Kind::Chat {
                session: session.serial,
                waking: None,
                consulted: Vec::new(),
            },
        });
    }

    fn end_job(&mut self, agent: &str, session: u64) -> Option<Waking> {
        let serial = self.chat_job(agent, session)?.serial;
        match self.drop_job(serial)?.kind {
            Kind::Chat { waking, .. } => waking,
            _ => None,
        }
    }

    pub(super) fn close_chat(&mut self, agent: &str) {
        self.shut_chat(agent, false);
    }

    fn shut_chat(&mut self, agent: &str, hard: bool) {
        let busy = self.replying(agent);
        let Some(session) = self.chats.sessions.remove(agent) else {
            return;
        };
        self.close_requests(session.serial);
        self.cancel(session.idle);
        if let Some(pipe) = self.pipes.get_mut(&session.serial) {
            pipe.reader = Reader::Closed;
            if hard {
                pipe.chat.kill();
            } else {
                pipe.chat.close();
            }
            self.drive(session.serial);
        }
        if let Some(waking) = self.end_job(agent, session.serial) {
            self.cancel(waking.timer);
        }
        if busy {
            self.say(agent, &session.record, "done", json!({ "stopped": true }));
        }
        self.forget_quiet();
    }

    pub(super) fn chat_exited(&mut self, agent: &str, serial: u64, _: Option<i32>) {
        let sessions = &self.chats.sessions;
        if sessions
            .get(agent)
            .is_none_or(|session| session.serial != serial)
        {
            return;
        }
        self.close_requests(serial);
        if let Some(session) = self.chats.sessions.remove(agent) {
            self.cancel(session.idle);
        }
        self.end_job(agent, serial);
        self.sync();
    }

    fn write_log(&mut self, agent: &str, chat: &str, event: &Event) {
        let now = self.now;
        let log = |desk: &mut Self| {
            let session = desk.chats.sessions.get_mut(agent)?;
            session.log.as_mut()?.hear(event, now).then_some(())
        };
        if log(self).is_none() {
            return;
        }
        let record = self.record(agent, chat);
        let id = record
            .map_or("", |record| text(record, "session"))
            .to_owned();
        let folder = self.dirs().antigravity;
        let session = self.chats.sessions.get_mut(agent);
        if let (Some(log), Some(folder)) =
            (session.and_then(|session| session.log.as_mut()), folder)
        {
            log.write(&folder, &id);
        }
    }

    pub(super) fn heard(&mut self, agent: &str, serial: u64, event: Event) {
        let session = self.chats.sessions.get(agent);
        let Some(session) = session.filter(|session| session.serial == serial) else {
            return;
        };
        let chat = session.record.clone();
        self.write_log(agent, &chat, &event);
        match event {
            Event::Receipt(id) => self.acknowledge(serial, &id),
            Event::Session(id) => self.own(agent, &chat, &id),
            Event::Turn { .. } => self.turn_began(agent, &chat),
            Event::Limits(info) => self.claude_limits(&info),
            Event::Landed { text } => self.landed(agent, &chat, &text),
            Event::Usage(usage) => {
                let usage = serde_json::to_value(usage).unwrap_or_default();
                self.used(agent, &chat, &usage);
            }
            Event::Done { stopped, ref error } => {
                self.finished(agent, &chat, &event, stopped, error.clone());
            }
            event => {
                self.note_event(agent, &chat, &event);
                self.say_event(agent, &chat, &event);
            }
        }
    }

    fn note_event(&mut self, agent: &str, chat: &str, event: &Event) {
        match event {
            Event::Tool(tool) => {
                let report = serde_json::to_value(tool).unwrap_or_default();
                if let Some(session) = self.chats.sessions.get_mut(agent) {
                    session.tasks.tool(&mut self.rows, &report);
                }
                if tool.status == Some(Status::Running) {
                    self.ask_during_turn(agent, chat);
                }
            }
            Event::Note("Context compacted") => {
                if let Some(session) = self.chats.sessions.get(agent) {
                    let mut search = session
                        .search
                        .lock()
                        .unwrap_or_else(PoisonError::into_inner);
                    search.turn.forget();
                }
            }
            Event::Error(error) => {
                if let Some(turn) = self.chats.turn_mut(agent) {
                    turn.error = Some(error.clone());
                }
            }
            Event::Ask { id, tool, .. } => {
                let name = self.found(agent).map_or("", |pane| text(pane, "name"));
                let arrived = json!({
                    "id": id,
                    "kind": "permission",
                    "agent": agent,
                    "from": name,
                    "title": format!("Wants to use {tool}"),
                });
                self.emit("arrived", &arrived);
            }
            _ => {}
        }
    }

    fn turn_began(&mut self, agent: &str, chat: &str) {
        let (serial, at) = (self.next(), self.now);
        if let Some(session) = self.chats.sessions.get_mut(agent) {
            session.user_stopped = false;
            session.tasks.start(None);
            *session
                .search
                .lock()
                .unwrap_or_else(PoisonError::into_inner) = super::tools::Search::default();
            session.turn = Some(Turn {
                serial,
                at,
                wake: None,
                steered: Vec::new(),
                error: None,
                text: session.last_text.clone(),
                task: None,
            });
        }
        self.say(agent, chat, "start", json!({}));
    }

    fn used(&mut self, agent: &str, chat: &str, usage: &Value) {
        let Some(pane) = self.found(agent) else {
            return;
        };
        let provider = text(pane, "provider").to_owned();
        let count = |name| usage.get(name).and_then(Value::as_f64).unwrap_or_default();
        if let Some(request) = usage.get("request").filter(|value| truthy(Some(value))) {
            if let Some(session) = self.chats.sessions.get_mut(agent) {
                session.tasks.usage(&mut self.rows, request);
            }
            self.keep_rows();
        }
        if provider == "antigravity" {
            let id = usage.get("id").and_then(Value::as_str).unwrap_or_default();
            if crate::usage::is_gemini_summary(id) {
                return;
            }
            if !truthy(usage.get("repeat")) || count("fresh") > 0.0 {
                let model = self.record(agent, chat).map_or("", |r| text(r, "model"));
                self.record_gemini(usage, model);
            }
            let session = self.record(agent, chat);
            let session = session.map_or("", |record| text(record, "session"));
            let session = session.to_owned();
            self.note_context(&session, count("input"));
        }
        let raw_window = count("window");
        let window = if raw_window == 0.0 && provider == "antigravity" {
            super::records::GEMINI_WINDOW
        } else {
            raw_window
        };
        let shown = (window > 0.0).then(|| json_number(window));
        if count("used") > 0.0 {
            self.mark(agent, chat, "context", json_number(count("used")));
            self.mark(agent, chat, "contextWindow", shown.clone());
        } else if provider == "claude" && window > 0.0 {
            self.mark(agent, chat, "contextWindow", shown.clone());
        }
        self.spend(agent, usage);
        self.spend_wake(agent, usage);
        let mut told = json!({ "used": usage.get("used"), "window": shown });
        if let (Some(told), Some(cost)) = (told.as_object_mut(), usage.get("cost")) {
            told.insert("cost".into(), cost.clone());
        }
        self.say(agent, chat, "usage", told);
    }

    fn landed(&mut self, agent: &str, chat: &str, said: &str) {
        let Some(session) = self.chats.sessions.get_mut(agent) else {
            return;
        };
        if session.sent.is_empty() {
            return;
        }
        let place = session
            .sent
            .iter()
            .position(|sent| said.ends_with(&sent.text));
        let hit = session.sent.remove(place.unwrap_or_default());
        self.set_task(agent, &hit.task);
        for id in hit.wake.iter().chain(&hit.siblings) {
            self.landed_wake(id);
        }
        self.say(agent, chat, "landed", json!({ "key": hit.key }));
    }

    fn give_back(&mut self, agent: &str, chat: &str, sent: Vec<Sent>, user_stopped: bool) {
        if sent.is_empty() {
            return;
        }
        let keys: Vec<&str> = sent.iter().map(|sent| sent.key.as_str()).collect();
        self.say(agent, chat, "returned", json!({ "keys": keys }));
        for missed in sent {
            if let Some(wake) = &missed.wake {
                for id in std::iter::once(wake).chain(&missed.siblings) {
                    self.missed(id, user_stopped);
                }
            } else {
                let draft = json!({
                    "agent": agent,
                    "chat": chat,
                    "text": missed.text,
                    "client": missed.client,
                });
                self.emit("draft", &draft);
            }
        }
    }

    fn work_to_return(&mut self, agent: &str, chat: &str) -> Option<Value> {
        let wake = self.chats.turn(agent)?.wake.clone()?;
        let record = self.record(agent, chat)?;
        let task_id = Some(text(record, "delegatedTask")).filter(|id| !id.is_empty())?;
        if truthy(record.get("manualReturn")) {
            return None;
        }
        let (task_id, session) = (task_id.to_owned(), text(record, "session").to_owned());
        let source = self.letter(&wake)?;
        let kind = text(source, "kind");
        let about =
            text(source, "chat") == chat && matches!(kind, "result" | "answer" | "continue");
        if kind != "handoff" && wake != task_id && !about {
            return None;
        }
        let task = self.letter(&task_id)?;
        let open = text(task, "toId") == agent
            && text(task, "kind") == "task"
            && truthy(task.get("autoReturn"))
            && !truthy(task.get("answered"))
            && truthy(task.get("agentRead"));
        if !open {
            return None;
        }
        let to = text(self.found(text(task, "fromId"))?, "name").to_owned();
        let unread = |id: &Value| {
            let id = id.as_str().unwrap_or_default();
            self.letter(id)
                .is_some_and(|letter| !truthy(letter.get("agentRead")))
        };
        let waiting = self.store.mail.iter().any(|letter| {
            let results = letter.get("resultIds").and_then(Value::as_array);
            text(letter, "origin") == chat
                && match text(letter, "kind") {
                    "question" => !truthy(letter.get("answer")),
                    "task" => {
                        !truthy(letter.get("answered"))
                            || results.is_some_and(|ids| ids.iter().any(unread))
                    }
                    _ => false,
                }
        });
        if waiting {
            return None;
        }
        let items = &self.transcript(agent, chat)?.items;
        let kind = |item: &serde_json::Map<String, Value>| {
            let kind = item.get("kind").and_then(Value::as_str);
            kind.unwrap_or_default().to_owned()
        };
        let mut ends = items.iter().rev();
        let last = ends.find(|item| matches!(kind(item).as_str(), "text" | "user" | "tool"))?;
        let reply = last.get("text").and_then(Value::as_str).map(trim)?;
        if kind(last) != "text" || reply.is_empty() {
            return None;
        }
        let mut reply = reply.to_owned();
        if let Some(report) = test_report(items) {
            reply = format!("{reply}\n{report}");
        }
        if units(&reply) > REPLY {
            reply = format!(
                "{}\n[Truncated. See conversation {session}.]",
                slice(&reply, 0, REPLY - 200)
            );
        }
        Some(json!({ "action": "send", "to": to, "reply_to": task_id, "message": reply }))
    }

    fn finished(
        &mut self,
        agent: &str,
        chat: &str,
        event: &Event,
        stopped: bool,
        error: Option<String>,
    ) {
        let Some(session) = self.chats.sessions.get(agent) else {
            return;
        };
        let (serial, user_stopped) = (session.serial, session.user_stopped);
        let turn = session.turn.as_ref();
        let error = error
            .filter(|error| !error.is_empty())
            .or_else(|| turn.and_then(|turn| turn.error.clone()));
        let landed = session.sent.is_empty();
        self.close_requests(serial);
        self.mark(agent, chat, "at", self.now);
        let handing = self.record(agent, chat);
        let handing = handing.is_some_and(|record| truthy(record.get("handoff")));
        if !user_stopped
            && !stopped
            && error.is_none()
            && landed
            && !handing
            && let Some(work) = self.work_to_return(agent, chat)
        {
            self.team(agent, &work).ok();
        }
        let waking = self.end_job(agent, serial);
        let session = self.chats.sessions.get_mut(agent);
        let sent = session.map(|session| std::mem::take(&mut session.sent));
        self.give_back(agent, chat, sent.unwrap_or_default(), user_stopped);
        self.say_event(agent, chat, event);
        let ended = match (&error, stopped) {
            (Some(_), _) => "error",
            (None, true) => "stopped",
            (None, false) => "done",
        };
        let last = json!({ "at": self.now, "ended": ended });
        if let Some(pane) = self.agent_mut(agent) {
            pane.insert("last".into(), last);
        }
        let pane = self.found(agent).cloned().unwrap_or_default();
        if text(&pane, "provider") == "antigravity" {
            self.refresh_gemini(true);
        }
        if pane.pointer("/endpoint/kind").and_then(Value::as_str) == Some("openrouter") {
            self.openrouter(true, Box::new(|_, _| {}));
        }
        if let Some(waking) = &waking {
            self.finished_wake(agent, waking);
        }
        self.after_turn(agent, chat, ended, waking.as_ref());
        let session = self.chats.sessions.get_mut(agent);
        if let Some(mut turn) = session.and_then(|session| session.turn.take()) {
            turn.error = error;
            self.recover(
                agent,
                &Ended {
                    turn: &turn,
                    chat,
                    stopped,
                    user_stopped,
                },
            );
        }
        self.stop_advisors_of(agent);
        self.rest(agent, serial);
        let items = self.transcript(agent, chat).map(|shown| &shown.items);
        let reply = items.and_then(|items| {
            let mut items = items.iter().rev();
            let reply = items.find(|item| item.get("kind").is_some_and(|kind| kind == "text"))?;
            reply.get("text")?.as_str()
        });
        let reply = plain_title(reply.unwrap_or_default());
        let told = json!({
            "agent": agent,
            "chat": chat,
            "name": pane.get("name"),
            "ended": ended,
            "automatic": waking.is_some(),
            "text": cut(&reply, 160),
        });
        self.emit("finished", &told);
        self.keep_rows();
        self.save();
        self.sync();
        self.pump();
    }

    fn rest(&mut self, agent: &str, serial: u64) {
        let resting = agent.to_owned();
        let timer = self.after(IDLE, move |desk| {
            let session = desk.chats.sessions.get(&resting);
            if session.is_some_and(|session| session.serial == serial) {
                desk.close_chat(&resting);
            }
        });
        let old = match self.chats.sessions.get_mut(agent) {
            Some(session) => session.idle.replace(timer),
            None => Some(timer),
        };
        self.cancel(old);
    }

    fn after_turn(&mut self, agent: &str, chat: &str, ended: &str, waking: Option<&Waking>) {
        let record = self.record_mut(agent, chat);
        let body = record.and_then(|record| record.shift_remove("handoff"));
        if ended != "done" {
            return;
        }
        let Some(record) = self.record(agent, chat).cloned() else {
            return;
        };
        let turns = record.get("turns").and_then(Value::as_u64);
        self.mark(agent, chat, "turns", turns.unwrap_or_default() + 1);
        let about = ToSelf {
            user: waking.is_none(),
            depth: waking.map_or(0, |waking| waking.depth),
            chat: Some(chat),
        };
        let size = self.context_of(&record);
        if let Some(body) = body.as_ref().and_then(Value::as_str) {
            let mut body = body.to_owned();
            let owed: Vec<String> = self
                .store
                .mail
                .iter()
                .filter(|letter| {
                    text(letter, "toId") == agent
                        && text(letter, "kind") == "task"
                        && !truthy(letter.get("answered"))
                        && !truthy(letter.get("user"))
                })
                .take(OWED)
                .map(|letter| {
                    format!(
                        "- {}, reply_to {}",
                        text(letter, "from"),
                        text(letter, "id")
                    )
                })
                .collect();
            if !owed.is_empty() {
                body = format!("{body}\n\nResults you still owe:\n{}", owed.join("\n"));
            }
            let session = text(&record, "session");
            if !session.is_empty() {
                body = format!("{body}\n\nEarlier conversation id: {session}");
            }
            self.say(
                agent,
                chat,
                "note",
                "Handing off to a new conversation.".into(),
            );
            self.tell_self(agent, "handoff", &body, &about).ok();
            return;
        }
        let task = self.letter(text(&record, "delegatedTask"));
        if task.is_some_and(|task| truthy(task.get("answered"))) {
            return;
        }
        let large = size >= self.size_limit(&record);
        let monitored = self
            .found(agent)
            .is_some_and(|pane| matches!(text(pane, "provider"), "claude" | "codex" | "antigravity"));
        let auto = waking.is_some() || (monitored && self.not_off("autoWake"));
        if auto && !truthy(record.get("asked")) && large {
            self.mark(agent, chat, "asked", true);
            let body = format!("This conversation is {}K tokens.", thousands(size));
            let about = ToSelf {
                user: false,
                ..about
            };
            self.tell_self(agent, "wrapup", &body, &about).ok();
        } else {
            self.warn_about_size(agent, chat);
        }
    }

    fn ask_during_turn(&mut self, agent: &str, chat: &str) {
        let monitored = |pane: &Value| {
            matches!(text(pane, "provider"), "claude" | "codex" | "antigravity")
        };
        let session = self.chats.sessions.get(agent);
        let active = session.is_some_and(|session| session.turn.is_some() && !session.user_stopped);
        let Some(record) = self.record(agent, chat).filter(|_| active) else {
            return;
        };
        let size = self.context_of(record);
        let settled = ["asked", "handoff", "delegatedTask"];
        if !self.not_off("autoWake")
            || !self.found(agent).is_some_and(monitored)
            || settled.iter().any(|name| truthy(record.get(name)))
            || size < self.size_limit(record)
        {
            return;
        }
        self.mark(agent, chat, "asked", true);
        let body = format!(
            "This conversation is {}K tokens. Finish and save the step you are on first. If you are about to finish everything, ignore this.",
            thousands(size)
        );
        let about = ToSelf {
            user: false,
            depth: self.waking(agent).map_or(0, |waking| waking.depth),
            chat: Some(chat),
        };
        self.tell_self(agent, "wrapup", &body, &about).ok();
    }

    pub(super) fn handoff(&mut self, agent: &str, args: &Value, answer: Answer) {
        let saved = self.save_handoff(agent, args);
        answer(self, saved);
    }

    fn save_handoff(&mut self, agent: &str, args: &Value) -> Outcome {
        let session = self.chats.sessions.get(agent);
        let Some(session) = session.filter(|_| self.replying(agent)) else {
            return fail("Only a chat that is replying can hand off.");
        };
        let chat = session.record.clone();
        let record = self.record(agent, &chat).ok_or(GONE)?;
        if truthy(record.get("fromHandoff"))
            && !truthy(record.get("turns"))
            && !truthy(record.get("asked"))
        {
            return fail(
                "This conversation just started from a handoff. Do some of the work first.",
            );
        }
        let body = handoff_text(args)?;
        self.mark(agent, &chat, "handoff", body);
        self.save();
        Ok("Handoff saved. End your turn now. Blackseal continues in a new conversation.".into())
    }

    pub(super) fn ask_handoff(&mut self, agent: &str, answer: Answer) {
        let asked = self.request_handoff(agent).map(|()| Value::Null);
        answer(self, asked);
    }

    fn request_handoff(&mut self, agent: &str) -> Outcome<()> {
        let pane = self.agent(agent)?;
        if self.job(agent).is_some() {
            let name = text(pane, "name");
            return fail(format!("{name} is busy. Try again when the reply is done."));
        }
        let chat = self.current(agent);
        let record = chat.as_ref().and_then(|chat| self.record(agent, chat));
        let Some(chat) = chat
            .as_ref()
            .filter(|_| record.is_some_and(|record| truthy(record.get("session"))))
        else {
            return fail("Nothing to hand off yet.");
        };
        let active = self.transcript(agent, chat).is_some_and(|shown| {
            shown.busy
                || !shown.asks.is_empty()
                || shown.items.iter().any(|item| {
                    item.get("kind").is_some_and(|kind| kind == "tool")
                        && item.get("status").is_some_and(|status| status == "running")
                })
        });
        if active {
            return fail("Finish the active tool or approval first.");
        }
        self.tell_self(
            agent,
            "wrapup",
            "The user wants to continue this work in a new conversation.",
            &ToSelf {
                user: true,
                ..ToSelf::default()
            },
        )
    }

    pub(super) fn permit(&mut self, agent: &str, ask: &Value, allow: bool, kept: &str) {
        self.with_chat(agent, |chat| chat.answer(ask, allow, kept));
    }

    fn with_chat(&mut self, agent: &str, act: impl FnOnce(&mut crate::chat::Chat)) {
        let Some(serial) = self.chats.sessions.get(agent).map(|session| session.serial) else {
            return;
        };
        if let Some(pipe) = self.pipes.get_mut(&serial) {
            act(&mut pipe.chat);
            self.drive(serial);
        }
    }

    pub(super) fn set_plan(&mut self, agent: &str, on: bool) -> Outcome {
        let pane = self.agent(agent)?;
        if on && text(pane, "provider") == "antigravity" {
            return fail(
                "Gemini agents can't plan first yet. Ask for a plan in your message instead.",
            );
        }
        if on {
            self.chats.planning.insert(agent.to_owned());
        } else {
            self.chats.planning.remove(agent);
        }
        self.with_chat(agent, |chat| chat.set_plan(on));
        self.sync();
        Ok(json!({ "plan": on }))
    }

    pub(super) fn stop_chat(&mut self, agent: &str) {
        if let Some(session) = self.chats.sessions.get_mut(agent) {
            session.user_stopped = true;
        }
        match self.job(agent).map(|job| &job.kind) {
            Some(Kind::Chat { .. }) => self.with_chat(agent, crate::chat::Chat::interrupt),
            Some(Kind::Follow) => self.interrupt_follow(agent),
            _ => {}
        }
    }

    pub(super) fn forget_chats(&mut self, agent: &str) {
        self.stop_follow(agent);
        self.shut_chat(agent, true);
        self.chats.planning.remove(agent);
        self.forget_records(agent);
    }

    pub(super) fn close_chats(&mut self) {
        let follows: Vec<String> = self.chats.follows.keys().cloned().collect();
        for agent in follows {
            self.stop_follow(&agent);
        }
        let sessions: Vec<String> = self.chats.sessions.keys().cloned().collect();
        for agent in sessions {
            self.shut_chat(&agent, true);
        }
    }
}
