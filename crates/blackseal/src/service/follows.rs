use std::{
    fs::{self, File},
    io::{Read, Seek, SeekFrom},
    path::PathBuf,
    time::Duration,
};

use serde_json::{Value, json};

use super::{Desk, Job, Kind, Outcome, fail, ops::Sending, text, tools::Searches};
use crate::{
    jobs::{self, Held, Owner},
    process::{Env, Life},
    replay::{ClaudeFeeder, slug},
};

const POLL: Duration = Duration::from_secs(1);
const FAILURES: u32 = 20;
const CHUNK: u64 = 8 * 1024 * 1024;

struct Tail {
    file: PathBuf,
    offset: u64,
    rest: Vec<u8>,
    feeder: ClaudeFeeder,
}

pub(super) struct Follow {
    pub record: String,
    pub queued: Vec<Sending>,
    serial: u64,
    session: String,
    owner: Owner,
    failures: u32,
    tail: Tail,
}

impl Tail {
    fn read(&mut self) -> Vec<Value> {
        let size = fs::metadata(&self.file).map_or(0, |info| info.len());
        if size <= self.offset {
            return Vec::new();
        }
        let mut more = Vec::new();
        let read = File::open(&self.file).and_then(|mut file| {
            file.seek(SeekFrom::Start(self.offset))?;
            file.take(CHUNK).read_to_end(&mut more)
        });
        if read.is_err() {
            return Vec::new();
        }
        self.offset += u64::try_from(more.len()).unwrap_or_default();
        self.rest.append(&mut more);
        let Some(end) = self.rest.iter().rposition(|byte| *byte == b'\n') else {
            return Vec::new();
        };
        let rest = self.rest.split_off(end + 1);
        let whole = std::mem::replace(&mut self.rest, rest);
        whole
            .split(|byte| *byte == b'\n')
            .filter_map(|line| serde_json::from_slice::<Value>(line).ok())
            .flat_map(|record| self.feeder.feed(&record))
            .collect()
    }
}

impl Desk {
    pub(super) fn held_in_background(&self, session: &str) -> bool {
        let Ok(folders) = fs::read_dir(self.claude_home().join("jobs")) else {
            return false;
        };
        !session.is_empty()
            && folders.flatten().any(|folder| {
                fs::read_to_string(folder.path().join("state.json"))
                    .is_ok_and(|state| state.contains(session))
            })
    }

    pub(super) fn follow_if_busy(&mut self, agent: &str, chat: &str) {
        let Some(record) = self.record(agent, chat) else {
            return;
        };
        let session = text(record, "session").to_owned();
        if text(record, "provider") != "claude"
            || self.job(agent).is_some()
            || !self.held_in_background(&session)
        {
            return;
        }
        let (id, chat) = (agent.to_owned(), chat.to_owned());
        self.in_turn(
            agent,
            Box::new(move |desk| {
                if desk.job(&id).is_some() {
                    return desk.turn_over(&id);
                }
                let (exe, env) = (desk.env.binary("claude"), desk.env.cli());
                desk.work(
                    move || jobs::owner(exe.as_deref(), &session, &env),
                    move |desk, held| {
                        if let Held::By(owner) = held
                            && owner.busy
                            && desk.job(&id).is_none()
                        {
                            desk.follow(&id, &chat, owner, None).ok();
                        }
                        desk.turn_over(&id);
                    },
                );
            }),
        );
    }

    pub(super) fn follow(
        &mut self,
        agent: &str,
        chat: &str,
        owner: Owner,
        queued: Option<Sending>,
    ) -> Outcome<()> {
        self.stop_follow(agent);
        let pane = self.agent(agent)?;
        let (provider, model) = (text(pane, "provider").to_owned(), text(pane, "model"));
        let Some(record) = self.record(agent, chat) else {
            return fail("That conversation is gone. Start a new one.");
        };
        let (cwd, session) = (text(record, "cwd"), text(record, "session").to_owned());
        let place = owner.cwd.as_deref().filter(|place| !place.is_empty());
        let place = place.unwrap_or(cwd);
        let file = self
            .claude_home()
            .join("projects")
            .join(slug(place))
            .join(format!("{session}.jsonl"));
        let model = Some(model).filter(|model| !model.is_empty());
        let tail = Tail {
            offset: fs::metadata(&file).map_or(0, |info| info.len()),
            file,
            rest: Vec::new(),
            feeder: ClaudeFeeder::new(place, &self.home(), model),
        };
        let cwd = cwd.to_owned();
        let serial = self.next();
        self.chats.follows.insert(
            agent.to_owned(),
            Follow {
                record: chat.to_owned(),
                queued: queued.into_iter().collect(),
                serial,
                session,
                owner,
                failures: 0,
                tail,
            },
        );
        self.jobs.push(Job {
            agent: agent.to_owned(),
            serial,
            key: String::new(),
            cwd,
            env: Env::default(),
            provider,
            started_at: self.now,
            life: Life::default(),
            search: Searches::default(),
            kind: Kind::Follow,
        });
        if self.transcript(agent, chat).is_none_or(|shown| !shown.busy) {
            self.say(agent, chat, "start", json!({}));
        }
        self.poll_follow(agent.to_owned(), serial);
        self.sync();
        Ok(())
    }

    fn following(&mut self, agent: &str, serial: u64) -> Option<&mut Follow> {
        let follow = self.chats.follows.get_mut(agent)?;
        (follow.serial == serial).then_some(follow)
    }

    fn poll_follow(&mut self, agent: String, serial: u64) {
        self.after(POLL, move |desk| {
            desk.read_follow(&agent, serial);
            let Some(follow) = desk.following(&agent, serial) else {
                return;
            };
            let session = follow.session.clone();
            let (exe, env) = (desk.env.binary("claude"), desk.env.cli());
            desk.work(
                move || jobs::owner(exe.as_deref(), &session, &env),
                move |desk, held| desk.checked_follow(agent, serial, &held),
            );
        });
    }

    fn read_follow(&mut self, agent: &str, serial: u64) {
        let Some(follow) = self.following(agent, serial) else {
            return;
        };
        let (events, chat) = (follow.tail.read(), follow.record.clone());
        for event in events {
            let mut event = self.presentable(event);
            let value = event.get_mut("value").map_or(Value::Null, Value::take);
            self.say(agent, &chat, text(&event, "kind"), value);
        }
    }

    fn checked_follow(&mut self, agent: String, serial: u64, held: &Held) {
        let Some(follow) = self.following(&agent, serial) else {
            return;
        };
        let wait = match held {
            Held::Unknown => {
                follow.failures += 1;
                follow.failures < FAILURES
            }
            Held::By(owner) => {
                follow.failures = 0;
                owner.busy
            }
            Held::Free => false,
        };
        if wait {
            return self.poll_follow(agent, serial);
        }
        self.read_follow(&agent, serial);
        let Some(follow) = self.stop_follow(&agent) else {
            return;
        };
        let chat = follow.record;
        self.say(&agent, &chat, "done", json!({}));
        self.sync();
        for mut message in follow.queued {
            message.chat.clone_from(&chat);
            let (to, chat) = (agent.clone(), chat.clone());
            self.send_chat(
                &agent,
                message,
                Box::new(move |desk, sent| {
                    if let Err(fault) = sent {
                        desk.say(&to, &chat, "error", fault.to_string().into());
                    }
                }),
            );
        }
        self.pump();
    }

    pub(super) fn stop_follow(&mut self, agent: &str) -> Option<Follow> {
        let follow = self.chats.follows.remove(agent)?;
        self.drop_job(follow.serial);
        Some(follow)
    }

    pub(super) fn interrupt_follow(&mut self, agent: &str) {
        let Some(follow) = self.stop_follow(agent) else {
            return;
        };
        let agent = agent.to_owned();
        let (exe, env) = (self.env.binary("claude"), self.env.cli());
        self.work(
            move || jobs::stop(exe.as_deref(), &follow.owner.id, &env),
            move |desk, _| {
                desk.say(&agent, &follow.record, "done", json!({ "stopped": true }));
                desk.sync();
            },
        );
    }
}
