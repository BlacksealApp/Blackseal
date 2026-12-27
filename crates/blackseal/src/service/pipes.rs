use std::path::Path;

use serde_json::{Map, Value};

use super::{Desk, Outcome, Step, assign::Route, consult::Advice};
use crate::{
    chat::{Act, Chat, Event, Force, Part, Provider, Setup, arguments},
    clock::Timer,
    process::{Child, Ended, Env, Input, Life, Program},
};

pub(super) enum Reader {
    Chat(String),
    Advisor(Box<Advice>),
    Router(Route),
    Closed,
}

#[derive(Default)]
pub(super) struct Said(Vec<(String, String)>);

impl Said {
    pub(super) fn hear(&mut self, id: String, part: Part) {
        let place = self.0.iter().position(|(known, _)| *known == id);
        let place = place.unwrap_or_else(|| {
            self.0.push((id, String::new()));
            self.0.len() - 1
        });
        if let Some((_, text)) = self.0.get_mut(place) {
            match part {
                Part::Delta(more) => text.push_str(&more),
                Part::Whole(whole) => *text = whole,
            }
        }
    }

    pub(super) fn whole(&self) -> String {
        let parts: Vec<&str> = self.0.iter().map(|(_, text)| text.as_str()).collect();
        parts.join("\n\n")
    }
}

pub(super) struct Pipe {
    pub chat: Chat,
    pub reader: Reader,
    life: Life,
    input: Option<Input>,
    force: Option<Timer>,
    driving: bool,
}

pub(super) struct Opening<'a> {
    pub exe: &'a Path,
    pub provider: Provider,
    pub args: &'a [String],
    pub cwd: &'a str,
    pub env: &'a Env,
    pub setup: Setup,
    pub reader: Reader,
}

pub(super) fn codex_overrides(args: &[String]) -> (Map<String, Value>, Option<String>) {
    let mut config = Map::new();
    let mut model = None;
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        if arg == "--model" {
            model = args.next().cloned();
        } else if arg == "-c"
            && let Some((name, value)) = args.next().and_then(|pair| pair.split_once('='))
            && !name.is_empty()
        {
            let parsed = toml::from_str::<Map<String, Value>>(&format!("v = {value}"))
                .ok()
                .and_then(|mut table| table.shift_remove("v"));
            config.insert(
                name.trim().to_owned(),
                parsed.unwrap_or_else(|| value.into()),
            );
        }
    }
    (config, model)
}

impl Pipe {
    pub(super) fn life(&self) -> Life {
        self.life.clone()
    }
}

impl Desk {
    pub(super) fn open_pipe(&mut self, opening: Opening<'_>) -> Outcome<(u64, Life)> {
        let serial = self.next();
        let (lines, end) = (self.inbox.clone(), self.inbox.clone());
        let args = arguments(opening.provider, opening.args, &opening.setup);
        let child = Child::start(
            Program {
                exe: opening.exe,
                args: &args,
                cwd: Path::new(opening.cwd),
                env: opening.env,
            },
            move |line| {
                if let Ok(message) = serde_json::from_str::<Value>(line) {
                    let step: Step = Box::new(move |desk| desk.pipe_line(serial, &message));
                    lines.send(step).ok();
                }
            },
            move |ended| {
                end.send(Box::new(move |desk| desk.pipe_ended(serial, &ended)))
                    .ok();
            },
        )?;
        let life = child.life.clone();
        self.pipes.insert(
            serial,
            Pipe {
                chat: Chat::open(opening.provider, opening.setup),
                reader: opening.reader,
                life: child.life,
                input: child.input,
                force: None,
                driving: false,
            },
        );
        self.drive(serial);
        Ok((serial, life))
    }

    fn pipe_line(&mut self, serial: u64, message: &Value) {
        let now = self.now;
        if let Some(pipe) = self.pipes.get_mut(&serial) {
            pipe.chat.line(message, now);
            self.drive(serial);
        }
    }

    fn pipe_ended(&mut self, serial: u64, ended: &Ended) {
        let Some(pipe) = self.pipes.get_mut(&serial) else {
            return;
        };
        pipe.chat.ended(&ended.stderr);
        self.drive(serial);
        let Some(pipe) = self.pipes.remove(&serial) else {
            return;
        };
        self.cancel(pipe.force);
        match pipe.reader {
            Reader::Chat(chat) => self.chat_exited(&chat, serial, ended.code),
            Reader::Advisor(advice) => self.advised(serial, *advice, false),
            Reader::Router(_) | Reader::Closed => {}
        }
    }

    pub(super) fn drive(&mut self, serial: u64) {
        match self.pipes.get_mut(&serial) {
            Some(pipe) if !pipe.driving => pipe.driving = true,
            _ => return,
        }
        while let Some(pipe) = self.pipes.get_mut(&serial) {
            let acts = pipe.chat.take();
            let children = match (&pipe.reader, pipe.chat.take_children()) {
                (Reader::Chat(agent), Some(children)) => Some((agent.clone(), children)),
                _ => None,
            };
            if acts.is_empty() {
                pipe.driving = false;
                if let Some((agent, children)) = children {
                    self.update_native_children(&agent, serial, children);
                }
                return;
            }
            for act in acts {
                self.act(serial, act);
            }
            if let Some((agent, children)) = children {
                self.update_native_children(&agent, serial, children);
            }
        }
    }

    fn update_native_children(
        &mut self,
        agent: &str,
        serial: u64,
        children: Vec<crate::chat::NativeChild>,
    ) {
        if let Some(session) = self
            .chats
            .sessions
            .get_mut(agent)
            .filter(|session| session.serial == serial)
        {
            session.native_children = children;
            self.sync();
        }
    }

    fn act(&mut self, serial: u64, act: Act) {
        let Some(pipe) = self.pipes.get_mut(&serial) else {
            return;
        };
        match act {
            Act::Event(event) => self.pipe_said(serial, event),
            Act::Write(message) => {
                if let Some(input) = &pipe.input {
                    let _ = input.send(format!("{message}\n").into_bytes());
                }
            }
            Act::Interrupt => {
                let _ = pipe.life.interrupt();
            }
            Act::Terminate => {
                let _ = pipe.life.terminate();
            }
            Act::EndInput => pipe.input = None,
            Act::Force(force) => {
                let old = pipe.force.take();
                self.cancel(old);
                if let Some(Force { after, always }) = force {
                    let timer = self.after(after, move |desk| {
                        if let Some(pipe) = desk.pipes.get_mut(&serial) {
                            pipe.force = None;
                            pipe.chat.forced(always);
                            desk.drive(serial);
                        }
                    });
                    if let Some(pipe) = self.pipes.get_mut(&serial) {
                        pipe.force = Some(timer);
                    }
                }
            }
        }
    }

    fn pipe_said(&mut self, serial: u64, event: Event) {
        match self.pipes.get(&serial).map(|pipe| &pipe.reader) {
            Some(Reader::Chat(chat)) => {
                let chat = chat.clone();
                self.heard(&chat, serial, event);
            }
            Some(Reader::Advisor(_)) => self.advisor_said(serial, event),
            Some(Reader::Router(_)) => self.router_said(serial, event),
            Some(Reader::Closed) | None => {}
        }
    }
}
