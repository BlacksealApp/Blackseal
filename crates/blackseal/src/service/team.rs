use std::time::Duration;

use jiff::Timestamp;
use serde_json::{Map, Value, json};

use super::{Desk, Fault, Kind, Outcome, fail, text, uuid};
use crate::{
    agents,
    limits::{coerced, rounded},
    pick::tier,
    store::truthy,
    text::{cut, trim, units},
    workspace::folder,
};

const DEEPEST: i64 = 2;
const REMINDERS: usize = 5;
const SHOWN: usize = 30;
const OPTIONS: usize = 6;
const GONE: &str = "This agent was deleted.";

fn level(tier: u8) -> &'static str {
    match tier {
        3 => "top",
        2 => "mid",
        _ => "bottom",
    }
}

fn put(map: &mut Value, name: &str, value: impl Into<Value>) {
    if let Some(map) = map.as_object_mut() {
        map.insert(name.to_owned(), value.into());
    }
}

fn number(value: &Value, name: &str) -> i64 {
    value.get(name).and_then(Value::as_i64).unwrap_or_default()
}

fn message<'a>(args: &'a Value, most: usize, wrong: &'static str) -> Result<&'a str, Fault> {
    let message = text(args, "message");
    if trim(message).is_empty() || units(message) > most {
        return Err(wrong.into());
    }
    Ok(message)
}

fn shown(letter: &Value) -> Value {
    let mut shown = Map::new();
    let mut take = |name: &str, from: &str| {
        if let Some(value) = letter.get(from) {
            shown.insert(name.to_owned(), value.clone());
        }
    };
    take("id", "id");
    if !matches!(text(letter, "kind"), "" | "message") {
        take("kind", "kind");
    }
    take("from", "from");
    if truthy(letter.get("auto")) {
        take("automatic", "auto");
    }
    take("title", "title");
    take("body", "body");
    take("at", "at");
    take("project", "cwd");
    shown.into()
}

impl Desk {
    fn may_delegate(&self, from: &Value, to: &Value) -> bool {
        let assign = text(from, "assign");
        let (giver, taker) = (tier(from), tier(to));
        if assign == "solo" {
            false
        } else if taker < giver {
            true
        } else if taker == giver {
            if assign.is_empty() {
                self.on("delegateSame")
            } else {
                assign != "below"
            }
        } else if assign.is_empty() {
            self.on("delegateUp")
        } else {
            assign == "any"
        }
    }

    pub(super) fn check_delegation(&self, sender: &str, to: &str, depth: i64) -> Outcome<()> {
        let (me, target) = (self.agent(sender)?, self.agent(to)?);
        if text(me, "assign") == "solo" {
            return fail(
                "You work solo: the user set you not to assign tasks. Do this yourself or ask the user.",
            );
        }
        if !self.may_delegate(me, target) {
            return fail(format!(
                "{} is {} level and you are {}. Delegating to the same level or above needs permission in the agent’s settings. Send a message instead, or ask the user.",
                text(target, "name"),
                level(tier(target)),
                level(tier(me))
            ));
        }
        if depth > DEEPEST {
            return fail("Delegation goes two levels deep at most. Do this yourself.");
        }
        Ok(())
    }

    fn waking(&self, agent: &str) -> Option<i64> {
        match &self.job(agent)?.kind {
            Kind::Chat { waking, .. } => waking.as_ref().map(|waking| waking.depth),
            _ => None,
        }
    }

    pub(super) fn depth(&self, agent: &str) -> i64 {
        self.waking(agent).unwrap_or_default()
    }

    fn whereabouts(&self, pane: &Value) -> String {
        self.job(text(pane, "id"))
            .filter(|job| !job.cwd.is_empty())
            .map_or_else(
                || folder(&self.store.state, pane).path,
                |job| job.cwd.clone(),
            )
    }

    pub(super) fn team(&mut self, sender: &str, args: &Value) -> Outcome {
        let me = self.found(sender).ok_or(GONE)?.clone();
        match text(args, "action") {
            "list" => Ok(self.team_list(&me)),
            "inbox" => Ok(self.team_inbox(sender)),
            "remind" => self.team_remind(sender, args),
            "ask" => self.team_ask(&me, args),
            action => self.team_send(&me, args, action),
        }
    }

    fn team_list(&self, me: &Value) -> Value {
        let id = text(me, "id");
        let row = |pane: &Value| {
            let job = self.job(text(pane, "id"));
            let model = pane.get("model").filter(|model| truthy(Some(model)));
            let project = if job.is_some_and(super::Job::advisor) {
                folder(&self.store.state, pane).path
            } else {
                self.whereabouts(pane)
            };
            let mut row = json!({ "name": pane.get("name") });
            if let Some(roles) = pane.get("roles").and_then(Value::as_array)
                && !roles.is_empty()
            {
                put(&mut row, "roles", roles.clone());
            }
            put(
                &mut row,
                "provider",
                pane.get("provider").cloned().unwrap_or_default(),
            );
            put(
                &mut row,
                "model",
                model.cloned().unwrap_or_else(|| "default".into()),
            );
            put(&mut row, "level", level(tier(pane)));
            if text(pane, "id") != id {
                put(&mut row, "delegate", self.may_delegate(me, pane));
            }
            put(&mut row, "project", project);
            if let Some(branch) = pane.pointer("/worktree/branch") {
                put(&mut row, "branch", branch.clone());
            }
            put(&mut row, "running", job.is_some());
            row
        };
        json!({
            "you": me.get("name"),
            "agents": self.panes().iter().map(row).collect::<Vec<_>>(),
        })
    }

    fn team_inbox(&mut self, sender: &str) -> Value {
        let mail = self.store.mail.iter_mut();
        let messages = mail
            .filter(|letter| text(letter, "toId") == sender)
            .take(SHOWN)
            .map(|letter| {
                put(letter, "agentRead", true);
                shown(letter)
            })
            .collect::<Vec<_>>();
        self.save();
        self.sync();
        messages.into()
    }

    fn team_remind(&mut self, sender: &str, args: &Value) -> Outcome {
        let minutes = coerced(args.get("minutes"))
            .filter(|minutes| (1.0..=1440.0).contains(minutes))
            .ok_or("Set minutes from 1 to 1440.")?;
        let body = message(
            args,
            4_000,
            "Say what to do when the reminder fires, up to 4,000 characters.",
        )?;
        let waiting = self
            .list("timers")
            .iter()
            .filter(|timer| text(timer, "kind") == "remind" && text(timer, "toId") == sender)
            .count();
        if waiting >= REMINDERS {
            return fail("You already have 5 reminders waiting. Let one fire first.");
        }
        let wait = Duration::from_secs_f64(minutes * 60.0 + 0.000_5).as_millis();
        let at = self.now + i64::try_from(wait).unwrap_or_default();
        self.schedule(json!({
            "kind": "remind",
            "toId": sender,
            "at": at,
            "body": trim(body),
            "depth": self.depth(sender),
        }));
        let when = Timestamp::from_millisecond(at).unwrap_or_default();
        Ok(json!({
            "scheduled": true,
            "at": when.strftime("%Y-%m-%dT%H:%M:%S%.3fZ").to_string(),
            "delivery": format!("Blackseal will wake you with this message in {} min, even if this chat has closed. End your turn now if there is nothing else to do.", rounded(minutes)),
        }))
    }

    fn team_ask(&mut self, me: &Value, args: &Value) -> Outcome {
        let options = args.get("options").and_then(Value::as_array);
        let options: Vec<&str> = options
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(trim)
            .filter(|option| !option.is_empty())
            .take(OPTIONS)
            .map(|option| cut(option, 200))
            .collect();
        let body = message(args, 4_000, "Ask one question up to 4,000 characters.")?;
        let (id, sender) = (uuid(), text(me, "id"));
        let blocking = args.get("blocking") == Some(&Value::Bool(true));
        let name = text(me, "name");
        let mut question = json!({ "id": id, "kind": "question" });
        if let Some(origin) = self.chat_of(sender) {
            put(&mut question, "origin", origin);
        }
        for (field, value) in [
            ("from", json!(name)),
            ("fromId", json!(sender)),
            ("title", json!(format!("Question from {name}"))),
            ("body", json!(body)),
            ("options", json!(options)),
            ("blocking", json!(blocking)),
            ("cwd", json!(self.whereabouts(me))),
            ("at", json!(self.now)),
            ("read", json!(false)),
            ("files", json!([])),
        ] {
            put(&mut question, field, value);
        }
        self.store.mail.insert(0, question);
        self.save();
        self.sync();
        let delivery = if blocking {
            "The user sees this under Questions. End your turn now; the answer wakes you."
        } else {
            "The user sees this under Questions. Keep working on what doesn't depend on it, using a stated assumption; the answer reaches you in this turn or wakes you."
        };
        Ok(json!({ "asked": true, "id": id, "delivery": delivery }))
    }

    fn team_send(&mut self, me: &Value, args: &Value, action: &str) -> Outcome {
        const WRONG: &str = "Choose another agent by name or role tag (team list) and a message up to 12,000 characters.";
        if !matches!(action, "send" | "delegate") || !args.get("to").is_some_and(Value::is_string) {
            return fail(WRONG);
        }
        let body = message(args, 12_000, WRONG)?;
        let sender = text(me, "id");
        let busy = |id: &str| self.job(id).is_some();
        let to = agents::resolve(&self.store.state, busy, text(args, "to"), sender, false)?;
        let name = text(self.agent(&to)?, "name").to_owned();
        let task = action == "delegate";
        let depth = self.depth(sender) + i64::from(task);
        if task {
            self.check_delegation(sender, &to, depth)?;
        }
        let reply = args.get("reply_to").and_then(Value::as_str).and_then(|id| {
            let mut mail = self.store.mail.iter();
            mail.position(|letter| text(letter, "id") == id && text(letter, "toId") == sender)
        });
        let (id, now) = (uuid(), self.now);
        let cwd = self.whereabouts(me);
        let auto = self.waking(sender).is_some();
        let reply = reply.and_then(|place| self.store.mail.get_mut(place));
        let result = !task
            && reply
                .as_ref()
                .is_some_and(|reply| text(reply, "kind") == "task" && text(reply, "fromId") == to);
        let kind = match (task, result) {
            (true, _) => "task",
            (false, true) => "result",
            (false, false) => "message",
        };
        let title = match &reply {
            _ if task => format!("Task for {name}"),
            Some(reply) => format!("Re: {}", text(reply, "title")),
            None => format!("Message for {name}"),
        };
        let mut letter = json!({
            "id": id, "kind": kind, "from": me.get("name"), "fromId": sender,
            "toId": to, "toName": name, "title": title, "body": body,
        });
        let mut depth = depth;
        if let Some(reply) = reply {
            put(&mut letter, "replyTo", text(reply, "id"));
            if result {
                depth = (number(reply, "depth").max(1) - 1).max(0);
                if let Some(origin) = reply.get("origin").filter(|origin| truthy(Some(origin))) {
                    put(&mut letter, "chat", origin.clone());
                    if let Some(group) = reply.get("group") {
                        put(&mut letter, "group", group.clone());
                    }
                }
                let ids = reply.get("resultIds").and_then(Value::as_array);
                let mut ids = ids.cloned().unwrap_or_default();
                ids.push(id.as_str().into());
                put(reply, "answered", true);
                put(reply, "answeredAt", now);
                put(reply, "resultIds", ids);
            }
        }
        if task && let Some(origin) = self.chat_of(sender) {
            put(&mut letter, "origin", origin);
            put(&mut letter, "autoReturn", true);
            if let Some(group) = self.task_of(sender) {
                put(&mut letter, "group", group);
            }
        }
        let notice = auto && !task && !result;
        for (field, value) in [
            ("depth", json!(depth)),
            ("cwd", json!(cwd)),
            ("at", json!(now)),
            ("read", json!(false)),
            ("agentRead", json!(false)),
            ("wake", json!(!notice)),
            ("auto", json!(notice)),
            ("files", json!([])),
        ] {
            put(&mut letter, field, value);
        }
        Ok(self.team_post(&letter, task, notice))
    }

    fn team_post(&mut self, letter: &Value, task: bool, notice: bool) -> Value {
        self.store.mail.insert(0, letter.clone());
        let woke = if notice { None } else { self.wake(letter) };
        let delivery = if let Some(woke) = woke {
            let after = if task {
                " Its result comes back to you as a team message that wakes you; end your turn if you have nothing else to do."
            } else {
                ""
            };
            format!("Recipient will get it now: {woke}.{after}")
        } else {
            self.show_mail(text(letter, "toId"), letter);
            let why = if notice {
                "Sent as a notice because this is an automatic turn. "
            } else {
                ""
            };
            format!(
                "{why}Recipient reads it with team inbox on its next turn. Sending does not interrupt a terminal prompt."
            )
        };
        self.save();
        self.sync();
        json!({
            "queued": true,
            "id": letter.get("id"),
            "to": letter.get("toName"),
            "delivery": delivery,
        })
    }
}
