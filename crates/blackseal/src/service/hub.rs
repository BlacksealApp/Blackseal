use std::{
    collections::BTreeMap,
    process,
    sync::{Arc, mpsc::Sender},
    time::Duration,
};

use serde_json::{Map, Value, json};

use super::{Answer, Desk, Outcome, fail, text, uuid};
use crate::{clock::Timer, store::truthy};

pub(super) const PROTOCOL: u32 = 1;
const ASK: Duration = Duration::from_mins(5);
const CHECK: Duration = Duration::from_secs(15);
const IDLE_EXIT: i64 = 10 * 60_000;
const PARTING: Duration = Duration::from_millis(20);

pub(super) type Line = Arc<str>;

struct Client {
    serial: u64,
    out: Sender<Line>,
}

struct Asked {
    client: u64,
    timer: Timer,
    answer: Answer,
}

pub(crate) struct Hub {
    pub(super) build: String,
    clients: Vec<Client>,
    asked: BTreeMap<String, Asked>,
    retiring: bool,
    quiet_since: i64,
}

impl Hub {
    pub(super) const fn new(build: String, now: i64) -> Self {
        Self {
            build,
            clients: Vec::new(),
            asked: BTreeMap::new(),
            retiring: false,
            quiet_since: now,
        }
    }

    fn send(&self, client: u64, message: &Value) {
        if let Some(client) = self.clients.iter().find(|one| one.serial == client) {
            client.out.send(message.to_string().into()).ok();
        }
    }
}

impl Desk {
    pub(super) fn emit(&mut self, event: &str, value: &Value) {
        if self.hub.clients.is_empty() {
            return;
        }
        let line: Line = json!({ "event": event, "value": value }).to_string().into();
        for client in &self.hub.clients {
            client.out.send(Arc::clone(&line)).ok();
        }
    }

    pub(super) fn ask(&mut self, kind: &str, details: &Value, answer: Answer) {
        let Some(client) = self.hub.clients.last().map(|client| client.serial) else {
            return answer(self, fail("Open Blackseal on this computer first."));
        };
        let id = uuid();
        let late = id.clone();
        let timer = self.after(ASK, move |desk| {
            desk.answered(&late, fail("No answer from Blackseal."));
        });
        let message = json!({ "ask": id, "kind": kind, "details": details });
        self.hub.asked.insert(
            id,
            Asked {
                client,
                timer,
                answer,
            },
        );
        self.hub.send(client, &message);
    }

    fn answered(&mut self, id: &str, outcome: Outcome) {
        if let Some(asked) = self.hub.asked.remove(id) {
            self.cancel(Some(asked.timer));
            (asked.answer)(self, outcome);
        }
    }

    pub(super) fn join(&mut self, out: Sender<Line>) -> u64 {
        self.publish();
        let serial = self.next();
        self.hub.clients.push(Client { serial, out });
        let welcome = json!({ "welcome": {
            "protocol": PROTOCOL,
            "build": self.hub.build,
            "pid": process::id(),
            "sealed": self.secrets.missing(&self.store.state),
            "state": self.snapshot(),
        } });
        self.hub.send(serial, &welcome);
        serial
    }

    pub(super) fn part(&mut self, serial: u64) {
        self.hub.clients.retain(|client| client.serial != serial);
        let left: Vec<String> = self
            .hub
            .asked
            .iter()
            .filter(|(_, asked)| asked.client == serial)
            .map(|(id, _)| id.clone())
            .collect();
        for id in left {
            self.answered(&id, fail("Blackseal was closed."));
        }
        self.hub.quiet_since = self.now;
        if self.hub.clients.is_empty() {
            self.revoke();
            self.close_previews();
        }
    }

    pub(super) fn receive(&mut self, client: u64, message: &Value) {
        if let Some(id) = message.get("answer").filter(|id| truthy(Some(id))) {
            let outcome = match message.get("error").filter(|error| truthy(Some(error))) {
                Some(error) => fail(
                    error
                        .as_str()
                        .map_or_else(|| error.to_string(), str::to_owned),
                ),
                None => Ok(message.get("value").cloned().unwrap_or_default()),
            };
            return self.answered(id.as_str().unwrap_or_default(), outcome);
        }
        let op = text(message, "op").to_owned();
        let id = message.get("id").cloned();
        let blank = Value::Object(Map::new());
        let args = message
            .get("args")
            .filter(|args| args.is_object())
            .unwrap_or(&blank);
        let named = op.clone();
        let answer: Answer = Box::new(move |desk, outcome| {
            let outcome = outcome.and_then(|value| {
                desk.store.settle()?;
                Ok(value)
            });
            match (id, outcome) {
                (Some(id), Ok(value)) => {
                    desk.hub.send(client, &json!({ "id": id, "result": value }));
                }
                (Some(id), Err(error)) => {
                    let error = error.to_string();
                    desk.hub.send(client, &json!({ "id": id, "error": error }));
                }
                (None, Err(error)) => eprintln!("{named}: {error}"),
                (None, Ok(_)) => {}
            }
        });
        match self.direct(&op, args) {
            Some(value) => answer(self, Ok(value)),
            None => self.operate(&op, args, answer),
        }
    }

    fn direct(&mut self, op: &str, args: &Value) -> Option<Value> {
        let id = text(args, "id");
        match op {
            "status" => return Some(self.status()),
            "shutdown" => {
                self.after(PARTING, Self::close);
            }
            "retire" => {
                self.hub.retiring = true;
                let now = !self.working();
                if now {
                    self.after(PARTING, Self::close);
                }
                return Some(json!({ "now": now }));
            }
            "secrets" => self.secrets.learn(args),
            "write" => self.write_terminal(id, text(args, "text")),
            "resize" => self.resize_terminal(id, (args.get("cols"), args.get("rows"))),
            _ => return None,
        }
        Some(Value::Null)
    }

    fn working(&self) -> bool {
        !self.jobs.is_empty() || self.waiting_wakes() > 0
    }

    fn status(&self) -> Value {
        let running: Vec<&Value> = self
            .jobs
            .iter()
            .filter_map(|job| self.found(&job.agent)?.get("name"))
            .collect();
        json!({
            "pid": process::id(),
            "protocol": PROTOCOL,
            "build": self.hub.build,
            "version": self.version,
            "running": running,
            "waiting": self.waiting_wakes(),
            "timers": self.list("timers").len(),
            "clients": self.hub.clients.len(),
        })
    }

    pub(super) fn watch_idle(&mut self) {
        let busy = self.working();
        if self.hub.retiring && !busy {
            return self.close();
        }
        if busy || !self.hub.clients.is_empty() || !self.list("timers").is_empty() {
            self.hub.quiet_since = self.now;
        } else if self.now - self.hub.quiet_since > IDLE_EXIT {
            return self.close();
        }
        self.after(CHECK, Self::watch_idle);
    }

    pub(super) fn dismiss(&mut self) -> usize {
        let open = self.hub.clients.len();
        self.hub.clients.clear();
        open
    }
}
