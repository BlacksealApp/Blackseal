use std::{
    collections::{BTreeMap, BTreeSet},
    mem,
    time::Duration,
};

use serde_json::{Map, Value, json};

use super::{
    Answer, Desk, Fault, Kind, Outcome, Waking, chats::Turn, chatty, fail, ops::Sending, text, uuid,
};
use crate::{
    clock::Timer,
    limits::{float, json_number, rounded},
    recover::{self, Class, classify, plan},
    scope::Mode,
    store::truthy,
    text::{cut, units},
    wake_text::{Letter, compose},
};

const CONCURRENT: u64 = 6;
const PLAN: u64 = 99;
const LONGEST_TURN: Duration = Duration::from_hours(2);
const TICK: Duration = Duration::from_secs(5);
const RETRY: Duration = Duration::from_secs(30);
const START_TRIES: u64 = 4;
const RESULT_WAIT: Duration = Duration::from_secs(45);
const RECEIPT_WAIT: Duration = Duration::from_secs(10);
const SIBLING_WAIT: i64 = 15_000;
const SIBLING_CHARS: usize = 12_000;
const LOG_KEPT: i64 = 7 * 86_400_000;
const LOG_ROWS: usize = 500;
const GRACE: i64 = 86_400_000;
const OFF: &str = "Automatic turns are off";

pub(super) struct Delivered {
    pub id: String,
    pub delivery: Option<String>,
}

pub(super) struct Wake {
    pub id: String,
    pub kind: &'static str,
    pub label: String,
    pub body: String,
    pub from: Option<String>,
    pub user: bool,
    pub auto_return: bool,
    pub parent: Option<String>,
    pub usage: Option<String>,
    pub mode: Option<Mode>,
    pub siblings: Vec<String>,
}

#[derive(Default)]
pub(super) struct ToSelf<'a> {
    pub user: bool,
    pub depth: i64,
    pub chat: Option<&'a str>,
}

pub(super) struct Ended<'a> {
    pub turn: &'a Turn,
    pub chat: &'a str,
    pub stopped: bool,
    pub user_stopped: bool,
}

struct Pending {
    agent: String,
    job: u64,
    session: u64,
    turn: Option<u64>,
    queued: Value,
    answer: Answer,
    timer: Timer,
}

struct Receipt {
    session: u64,
    timer: Timer,
}

#[derive(Default)]
pub(super) struct Wakes {
    queue: Vec<String>,
    starting: BTreeMap<String, bool>,
    waiting: BTreeMap<String, Pending>,
    receipts: BTreeMap<String, Receipt>,
    pumping: bool,
}

impl Wakes {
    fn add(&mut self, id: &str) {
        if !self.queue.iter().any(|known| known == id) {
            self.queue.push(id.to_owned());
        }
    }

    fn remove(&mut self, id: &str) {
        self.queue.retain(|known| known != id);
    }
}

fn marked(value: &Value, name: &str) -> bool {
    truthy(value.get(name))
}

fn number(value: &Value, name: &str) -> f64 {
    value.get(name).and_then(Value::as_f64).unwrap_or_default()
}

fn whole(value: &Value, name: &str) -> i64 {
    value.get(name).and_then(Value::as_i64).unwrap_or_default()
}

fn named(value: &Value, name: &str) -> Option<String> {
    let found = text(value, name);
    (!found.is_empty()).then(|| found.to_owned())
}

fn known(value: Value) -> Value {
    match value {
        Value::Object(map) => map
            .into_iter()
            .filter(|(_, value)| !value.is_null())
            .collect::<Map<_, _>>()
            .into(),
        value => value,
    }
}

fn is_reset(timer: &Value, now: i64, zone: &jiff::tz::TimeZone) -> bool {
    text(timer, "kind") == "continue"
        && matches!(
            classify(text(timer, "reason"), float(now), zone),
            Class::Quota { .. }
        )
}

fn composed(letter: &Value, siblings: &[Value]) -> (String, Wake) {
    let all = || std::iter::once(letter).chain(siblings);
    let (from, body) = if siblings.is_empty() {
        (
            text(letter, "from").to_owned(),
            text(letter, "body").to_owned(),
        )
    } else {
        let from: Vec<&str> = all().map(|one| text(one, "from")).collect();
        let body: Vec<String> = all()
            .map(|one| format!("{}\n{}", text(one, "from"), text(one, "body")))
            .collect();
        (from.join(", "), body.join("\n\n"))
    };
    let made = compose(&Letter {
        kind: text(letter, "kind"),
        id: text(letter, "id"),
        from: &from,
        from_id: letter.get("fromId").and_then(Value::as_str),
        body: &body,
        user: marked(letter, "user"),
        auto_return: marked(letter, "autoReturn"),
        reason: letter.get("reason").and_then(Value::as_str),
    });
    let wake = Wake {
        id: text(letter, "id").to_owned(),
        kind: made.kind,
        label: made.label,
        body: made.body,
        from: made.from.filter(|_| siblings.is_empty()),
        user: marked(letter, "user"),
        auto_return: marked(letter, "autoReturn"),
        parent: named(letter, "group"),
        usage: named(letter, "usageId"),
        mode: Mode::named(letter.get("mode").and_then(Value::as_str)),
        siblings: siblings
            .iter()
            .map(|one| text(one, "id").to_owned())
            .collect(),
    };
    (made.text, wake)
}

impl Desk {
    pub(super) fn migrate_wakes(&mut self) {
        let limits = self.state("wakeLimits");
        if limits.get("daily").is_none() {
            return;
        }
        let kept = [("concurrent", 3), ("plan", 70)]
            .into_iter()
            .filter_map(|(name, old)| {
                let value = limits.get(name)?;
                (value.as_i64() != Some(old)).then(|| (name.to_owned(), value.clone()))
            })
            .collect::<Map<_, _>>();
        self.store.state.insert("wakeLimits".into(), kept.into());
        self.store.state.shift_remove("wakeDays");
    }

    pub(super) fn wake_limits(&self) -> Value {
        let limits = self.state("wakeLimits");
        let limit = |name: &str, usual: u64| {
            let set = limits.get(name).filter(|set| !set.is_null());
            set.cloned().unwrap_or_else(|| usual.into())
        };
        json!({ "concurrent": limit("concurrent", CONCURRENT), "plan": limit("plan", PLAN) })
    }

    pub(super) fn resumes(&self, pane: Option<&Value>) -> bool {
        let own = pane.and_then(|pane| pane.get("resumeAfterReset"));
        match own.filter(|own| !own.is_null()) {
            Some(own) => truthy(Some(own)),
            None => self.not_off("resumeAfterReset"),
        }
    }

    pub(super) fn for_reset(&self, timer: &Value) -> bool {
        is_reset(timer, self.now, &self.zone)
    }

    pub(super) fn drop_resumes(&mut self, agent: &str) {
        let (now, zone) = (self.now, self.zone.clone());
        self.edit_list("timers", |timers| {
            timers.retain(|timer| text(timer, "toId") != agent || !is_reset(timer, now, &zone));
        });
        let mail = self.store.mail.iter_mut();
        for letter in mail.filter(|letter| text(letter, "toId") == agent) {
            if let Some(letter) = letter.as_object_mut() {
                letter.shift_remove("heldUntil");
            }
        }
        self.save();
        self.sync();
    }

    pub(super) fn set_resumes(&mut self, on: bool, agent: Option<&str>) {
        let usual = self.resumes(None);
        match agent {
            None => {
                self.store
                    .state
                    .insert("resumeAfterReset".into(), on.into());
            }
            Some(agent) => {
                if let Some(pane) = self.agent_mut(agent) {
                    if on == usual {
                        pane.shift_remove("resumeAfterReset");
                    } else {
                        pane.insert("resumeAfterReset".into(), on.into());
                    }
                }
            }
        }
        let quiet: Vec<String> = self
            .panes()
            .iter()
            .filter(|pane| agent.is_none_or(|agent| text(pane, "id") == agent))
            .filter(|pane| !self.resumes(Some(pane)))
            .map(|pane| text(pane, "id").to_owned())
            .collect();
        for agent in quiet {
            self.drop_resumes(&agent);
        }
    }

    fn hold(&mut self, id: &str, why: &str, until: Option<f64>) {
        self.finish_waiting(id, None);
        if let Some(letter) = self.letter_mut(id) {
            letter.insert("held".into(), why.into());
            match until {
                Some(until) => letter.insert("heldUntil".into(), json_number(until)),
                None => letter.shift_remove("heldUntil"),
            };
        }
        self.save();
        self.sync();
    }

    fn release_due(&mut self) {
        let now = float(self.now);
        for letter in &mut self.store.mail {
            let until = number(letter, "heldUntil");
            if until == 0.0 || until > now || !marked(letter, "held") {
                continue;
            }
            self.wakes.add(text(letter, "id"));
            if let Some(letter) = letter.as_object_mut() {
                letter.shift_remove("held");
                letter.shift_remove("heldUntil");
            }
        }
    }

    fn finish_waiting(&mut self, task: &str, result: Option<Value>) {
        if let Some(pending) = self.wakes.waiting.remove(task) {
            self.cancel(Some(pending.timer));
            (pending.answer)(self, Ok(result.unwrap_or(pending.queued)));
        }
    }

    fn may_wait(&mut self, task: &str) -> bool {
        let Some(letter) = self.letter(task).cloned() else {
            return false;
        };
        let to = text(&letter, "toId");
        let Some(worker) = self.found(to).cloned() else {
            return false;
        };
        marked(&letter, "autoReturn")
            && self.wakes.queue.iter().any(|id| id == task)
            && self.job(to).is_none()
            && !self.wakes.starting.contains_key(to)
            && self.has_room()
            && self
                .reason_to_hold(&worker, marked(&letter, "user"))
                .is_none()
    }

    pub(super) fn wait_for_result(&mut self, serial: u64, queued: Value, answer: Answer) {
        let task = text(&queued, "id").to_owned();
        let place = self.jobs.iter().find(|job| job.serial == serial);
        let place = place.and_then(|job| match job.kind {
            Kind::Chat { session, .. } => Some((job.agent.clone(), session)),
            _ => None,
        });
        let Some((agent, session)) = place else {
            return answer(self, Ok(queued));
        };
        if !self.may_wait(&task) {
            return answer(self, Ok(queued));
        }
        let late = task.clone();
        let timer = self.after(RESULT_WAIT, move |desk| desk.finish_waiting(&late, None));
        let turn = self.chats.turn(&agent).map(|turn| turn.serial);
        let pending = Pending {
            agent,
            job: serial,
            session,
            turn,
            queued,
            answer,
            timer,
        };
        self.wakes.waiting.insert(task, pending);
    }

    fn return_to_tool(&mut self, letter: &Value) -> bool {
        let task = text(letter, "replyTo");
        let to = text(letter, "toId");
        let Some(pending) = self.wakes.waiting.get(task) else {
            return false;
        };
        let session = self.chats.sessions.get(to);
        let same = pending.agent == to
            && self.job(to).is_some_and(|job| job.serial == pending.job)
            && session.is_some_and(|session| {
                session.serial == pending.session
                    && session.turn.as_ref().map(|turn| turn.serial) == pending.turn
                    && !session.user_stopped
                    && session.record == text(letter, "chat")
            });
        if !same {
            return false;
        }
        let session = pending.session;
        let id = text(letter, "id").to_owned();
        let late = id.clone();
        let timer = self.after(RECEIPT_WAIT, move |desk| desk.release_receipt(&late));
        let result =
            json!({ "receipt": id, "from": letter.get("from"), "answer": letter.get("body") });
        self.wakes.receipts.insert(id, Receipt { session, timer });
        self.finish_waiting(task, Some(result));
        true
    }

    fn release_receipt(&mut self, id: &str) {
        let Some(receipt) = self.wakes.receipts.remove(id) else {
            return;
        };
        self.cancel(Some(receipt.timer));
        if self
            .letter(id)
            .is_some_and(|letter| !marked(letter, "agentRead"))
        {
            self.wakes.add(id);
            self.soon(Self::pump);
        }
    }

    pub(super) fn acknowledge(&mut self, session: u64, id: &str) {
        let receipts = &mut self.wakes.receipts;
        if receipts
            .get(id)
            .is_none_or(|receipt| receipt.session != session)
        {
            return;
        }
        let receipt = receipts.remove(id);
        self.cancel(receipt.map(|receipt| receipt.timer));
        if let Some(letter) = self.letter_mut(id) {
            letter.insert("agentRead".into(), true.into());
            self.landed_wake(id);
            self.save();
            self.sync();
        }
    }

    pub(super) fn close_requests(&mut self, session: u64) {
        let waiting = self.wakes.waiting.iter();
        let tasks: Vec<String> = waiting
            .filter(|(_, pending)| pending.session == session)
            .map(|(task, _)| task.clone())
            .collect();
        for task in tasks {
            self.finish_waiting(&task, None);
        }
        let receipts = self.wakes.receipts.iter();
        let ids: Vec<String> = receipts
            .filter(|(_, receipt)| receipt.session == session)
            .map(|(id, _)| id.clone())
            .collect();
        for id in ids {
            self.release_receipt(&id);
        }
    }

    pub(super) fn wake(&mut self, letter: &Value) -> Option<String> {
        if !self.not_off("autoWake") && !marked(letter, "user") {
            return None;
        }
        let to = text(letter, "toId");
        if !self.found(to).is_some_and(chatty) {
            return None;
        }
        if self
            .job(to)
            .is_some_and(|job| !job.chat() && !job.advisor())
        {
            return None;
        }
        if text(letter, "kind") == "result" && self.return_to_tool(letter) {
            return Some("returned to active delegate call".into());
        }
        self.wakes.add(text(letter, "id"));
        self.soon(Self::pump);
        let job = self.job(to);
        let behind = job.is_some() && (marked(letter, "autoReturn") || self.elsewhere(letter));
        let told = if behind {
            "queued behind current work"
        } else if job.is_some_and(super::Job::chat) {
            "added to its current turn"
        } else {
            "queued to start a turn"
        };
        Some(told.into())
    }

    fn elsewhere(&self, letter: &Value) -> bool {
        let chat = text(letter, "chat");
        !chat.is_empty() && self.chat_of(text(letter, "toId")).as_deref() != Some(chat)
    }

    fn reason_to_hold(&mut self, pane: &Value, user: bool) -> Option<(String, Option<f64>)> {
        if user {
            return None;
        }
        if !self.not_off("autoWake") {
            return Some((OFF.into(), None));
        }
        let ceiling = number(&self.wake_limits(), "plan");
        let spent = self.plan_used(pane);
        if spent >= ceiling {
            let left = json_number((100.0 - spent).max(0.0));
            let until = self.resumes(Some(pane)).then(|| self.plan_resets(pane));
            return Some((format!("Plan has {left}% left"), until));
        }
        self.over_budget(pane)
            .then(|| ("OpenRouter budget reached".into(), None))
    }

    fn has_room(&self) -> bool {
        let starting = self.wakes.starting.values().filter(|user| !**user).count();
        let jobs = self.jobs.iter().filter(|job| {
            matches!(
                job.kind,
                Kind::Chat {
                    waking: Some(_),
                    ..
                } | Kind::Advisor { inline: true, .. }
            )
        });
        let limit = number(&self.wake_limits(), "concurrent");
        u32::try_from(starting + jobs.count()).is_ok_and(|turns| f64::from(turns) < limit)
    }

    fn sibling_results(&self, letter: &Value) -> Vec<Value> {
        let same = |other: &Value, name: &str| text(other, name) == text(letter, name);
        let mut batch = Vec::new();
        if text(letter, "kind") != "result" || !marked(letter, "group") || !marked(letter, "chat") {
            return batch;
        }
        let mut length = units(text(letter, "body"));
        for id in &self.wakes.queue {
            let Some(other) = self.letter(id).filter(|_| id != text(letter, "id")) else {
                continue;
            };
            if ["agentRead", "held", "user"]
                .iter()
                .any(|name| marked(other, name))
                || !["kind", "group", "chat", "toId"]
                    .iter()
                    .all(|name| same(other, name))
                || whole(other, "depth") != whole(letter, "depth")
            {
                continue;
            }
            length += units(text(other, "body"));
            if length > SIBLING_CHARS {
                break;
            }
            batch.push(other.clone());
        }
        batch
    }

    fn siblings_running(&self, letter: &Value) -> bool {
        let group = text(letter, "group");
        if text(letter, "kind") != "result"
            || group.is_empty()
            || self.now - whole(letter, "at") >= SIBLING_WAIT
        {
            return false;
        }
        self.store.mail.iter().any(|task| {
            text(task, "kind") == "task"
                && text(task, "group") == group
                && text(task, "origin") == text(letter, "chat")
                && text(task, "fromId") == text(letter, "toId")
                && !marked(task, "answered")
                && !marked(task, "held")
                && self.waking(text(task, "toId")).map(|waking| &*waking.id)
                    == Some(text(task, "id"))
        })
    }

    pub(super) fn waking(&self, agent: &str) -> Option<&Waking> {
        match &self.job(agent)?.kind {
            Kind::Chat { waking, .. } => waking.as_ref(),
            _ => None,
        }
    }

    fn waking_mut(&mut self, agent: &str) -> Option<&mut Option<Waking>> {
        let mut jobs = self.jobs.iter_mut();
        match &mut jobs.find(|job| job.agent == agent)?.kind {
            Kind::Chat { waking, .. } => Some(waking),
            _ => None,
        }
    }

    pub(super) fn pump(&mut self) {
        if self.wakes.pumping || self.over {
            return;
        }
        self.wakes.pumping = true;
        let mut order = self.wakes.queue.clone();
        order.sort_by_key(|id| {
            self.letter(id)
                .is_none_or(|letter| text(letter, "kind") != "handoff")
        });
        for id in order {
            self.consider(&id);
        }
        self.wakes.pumping = false;
    }

    fn consider(&mut self, id: &str) {
        if !self.wakes.queue.iter().any(|queued| queued == id) {
            return;
        }
        let letter = self.letter(id);
        let letter = letter
            .filter(|letter| !marked(letter, "agentRead"))
            .cloned();
        let pane = letter
            .as_ref()
            .and_then(|letter| self.found(text(letter, "toId")));
        let (Some(pane), Some(letter)) = (pane.cloned(), letter) else {
            return self.wakes.remove(id);
        };
        let (agent, user) = (text(&pane, "id"), marked(&letter, "user"));
        if self.wakes.starting.contains_key(agent) {
            return;
        }
        let blocked = match self.job(agent) {
            Some(job) => {
                !job.chat()
                    || text(&letter, "kind") == "handoff"
                    || marked(&letter, "autoReturn")
                    || self.elsewhere(&letter)
            }
            None => !user && !self.has_room(),
        };
        if blocked || self.siblings_running(&letter) {
            return;
        }
        self.wakes.remove(id);
        match self.reason_to_hold(&pane, user) {
            Some((why, until)) => self.hold(id, &why, until),
            None => self.start_wake(agent.to_owned(), &letter),
        }
    }

    fn start_wake(&mut self, agent: String, letter: &Value) {
        self.wakes
            .starting
            .insert(agent.clone(), marked(letter, "user"));
        let siblings = self.sibling_results(letter);
        for other in &siblings {
            self.wakes.remove(text(other, "id"));
        }
        let (message, wake) = composed(letter, &siblings);
        let (id, siblings) = (wake.id.clone(), wake.siblings.clone());
        for one in std::iter::once(&id).chain(&siblings) {
            if let Some(letter) = self.letter_mut(one) {
                letter.insert("dispatching".into(), true.into());
            }
        }
        let written = self.store.flush().map_err(Fault::from);
        let sending = Sending {
            chat: text(letter, "chat").to_owned(),
            shown: message.clone(),
            text: message,
            files: Vec::new(),
            images: Vec::new(),
            mode: None,
            fast: false,
            client: Value::Null,
            wake: Some(wake),
        };
        self.soon(move |desk| {
            let to = agent.clone();
            let then = move |desk: &mut Self, sent: Outcome| {
                if let Err(fault) = sent {
                    desk.wake_failed(&id, &siblings, &fault);
                }
                desk.wakes.starting.remove(&agent);
                desk.pump();
            };
            match written {
                Ok(()) => desk.send_chat(&to, sending, Box::new(then)),
                Err(fault) => then(desk, Err(fault)),
            }
        });
    }

    fn wake_failed(&mut self, id: &str, siblings: &[String], fault: &Fault) {
        for other in siblings {
            if let Some(letter) = self.letter_mut(other) {
                letter.shift_remove("dispatching");
            }
            self.wakes.add(other);
        }
        let Some(letter) = self.letter_mut(id) else {
            return;
        };
        letter.shift_remove("dispatching");
        let tries = letter.get("startTries").and_then(Value::as_u64);
        let tries = tries.unwrap_or_default() + 1;
        letter.insert("startTries".into(), tries.into());
        if tries >= START_TRIES {
            return self.hold(id, &fault.to_string(), None);
        }
        let id = id.to_owned();
        self.after(RETRY, move |desk| {
            desk.wakes.add(&id);
            desk.pump();
        });
    }

    pub(super) fn claimed(&mut self, agent: &str, id: &str, steered: bool) {
        let Some(letter) = self.letter_mut(id) else {
            return;
        };
        letter.shift_remove("dispatching");
        letter.shift_remove("held");
        letter.insert("agentRead".into(), true.into());
        let user = truthy(letter.get("user"));
        let kind = letter.get("kind").and_then(Value::as_str);
        let kind = kind.unwrap_or("message").to_owned();
        let depth = letter.get("depth").and_then(Value::as_i64);
        if let Some(turn) = self.chats.turn_mut(agent) {
            if steered {
                turn.steered.push(id.to_owned());
            } else {
                turn.wake = Some(id.to_owned());
            }
        }
        let job = self
            .job(agent)
            .filter(|job| matches!(job.kind, Kind::Chat { .. }));
        let Some(serial) = job.map(|job| job.serial).filter(|_| !steered && !user) else {
            return;
        };
        let late = agent.to_owned();
        let timer = self.after(LONGEST_TURN, move |desk| desk.too_long(&late, serial));
        let made = Waking {
            id: id.to_owned(),
            kind,
            fresh: 0.0,
            calls: 0,
            depth: depth.unwrap_or_default(),
            timer: Some(timer),
            stopped: false,
        };
        if let Some(waking) = self.waking_mut(agent) {
            *waking = Some(made);
        }
    }

    pub(super) fn landed_wake(&mut self, id: &str) {
        let now = self.now;
        if let Some(letter) = self.letter_mut(id) {
            letter.insert("landedAt".into(), now.into());
        }
    }

    pub(super) fn missed(&mut self, id: &str, user_stopped: bool) {
        let Some(letter) = self.letter_mut(id) else {
            return;
        };
        letter.insert("agentRead".into(), false.into());
        if user_stopped {
            self.hold(id, "You stopped the turn it was joining", None);
        } else {
            self.wakes.add(id);
        }
    }

    pub(super) fn spend_wake(&mut self, agent: &str, usage: &Value) {
        if usage.get("fresh").is_none_or(Value::is_null) {
            return;
        }
        let Some(Some(waking)) = self.waking_mut(agent) else {
            return;
        };
        waking.fresh += number(usage, "fresh");
        if !marked(usage, "repeat") {
            waking.calls += 1;
        }
        let spent = json!({ "fresh": json_number(waking.fresh), "calls": waking.calls });
        let id = waking.id.clone();
        if let Some(letter) = self.letter_mut(&id) {
            letter.insert("spent".into(), spent);
        }
    }

    pub(super) fn finished_wake(&mut self, agent: &str, waking: &Waking) {
        self.finish_waiting(&waking.id, None);
        self.cancel(waking.timer);
        let name = self.found(agent).map(|pane| text(pane, "name"));
        let row = known(json!({
            "at": self.now,
            "agent": name,
            "agentId": agent,
            "kind": waking.kind,
            "fresh": json_number(waking.fresh),
            "calls": waking.calls,
        }));
        let after = self.now - LOG_KEPT;
        self.edit_list("wakeLog", |log| {
            log.retain(|row| whole(row, "at") > after);
            log.drain(..log.len().saturating_sub(LOG_ROWS));
            let mut row = row;
            if let Some(row) = row.as_object_mut() {
                let stopped = waking.stopped.then_some("time");
                row.insert("stopped".into(), stopped.into());
            }
            log.push(row);
        });
        self.save();
    }

    fn too_long(&mut self, agent: &str, serial: u64) {
        if self.job(agent).is_none_or(|job| job.serial != serial) {
            return;
        }
        let Some(Some(waking)) = self.waking_mut(agent) else {
            return;
        };
        waking.stopped = true;
        let id = waking.id.clone();
        self.needs_turn(&id);
        self.stop_chat(agent);
        self.note_chat(
            agent,
            "Automatic turn stopped after 2 hours without finishing. Reply here to continue it.",
        );
    }

    fn needs_turn(&mut self, id: &str) {
        if let Some(letter) = self.letter_mut(id) {
            letter.insert("needsTurn".into(), true.into());
        }
    }

    pub(super) fn schedule(&mut self, entry: Value) -> Outcome<()> {
        let mut timer = json!({ "id": uuid() });
        let reminds = text(&entry, "kind") == "remind";
        if let (Some(timer), Value::Object(entry)) = (timer.as_object_mut(), entry) {
            timer.extend(entry);
        }
        let after = float(self.now - GRACE);
        self.edit_list("timers", |timers| {
            timers.retain(|timer| number(timer, "at") > after);
            timers.push(timer);
        });
        if !reminds {
            self.save();
        } else if let Err(error) = self.store.flush() {
            self.edit_list("timers", Vec::pop);
            return Err(error.into());
        }
        self.sync();
        Ok(())
    }

    fn tick_wakes(&mut self) {
        self.fire_timers();
        self.after(TICK, Self::tick_wakes);
    }

    fn fire_timers(&mut self) {
        self.release_due();
        self.pump();
        let now = float(self.now);
        let is_due = |timer: &mut Value| number(timer, "at") <= now;
        let due: Vec<Value> = if self.list("timers").is_empty() {
            Vec::new()
        } else {
            self.edit_list("timers", |timers| timers.extract_if(.., is_due).collect())
        };
        if due.is_empty() {
            return;
        }
        for timer in due {
            self.ring(timer);
        }
        self.save();
        self.sync();
    }

    fn ring(&mut self, mut timer: Value) {
        let to = text(&timer, "toId").to_owned();
        let Some(name) = self.found(&to).map(|pane| text(pane, "name").to_owned()) else {
            return;
        };
        if self.letter(text(&timer, "id")).is_some() {
            return;
        }
        let (from, title) = if text(&timer, "kind") == "remind" {
            (name.clone(), format!("Reminder for {name}"))
        } else {
            let reason = named(&timer, "reason");
            let reason = reason.as_deref().unwrap_or("interrupted turn");
            ("Blackseal".into(), format!("Continue: {reason}"))
        };
        let depth = whole(&timer, "depth");
        let about = json!({
            "from": from,
            "fromId": to,
            "toName": name,
            "title": title,
            "depth": depth,
            "at": self.now,
            "read": true,
            "agentRead": false,
            "wake": true,
            "files": [],
        });
        if let (Some(timer), Value::Object(about)) = (timer.as_object_mut(), about) {
            timer.extend(about);
        }
        self.store.mail.insert(0, timer.clone());
        self.wake(&timer);
    }

    pub(super) fn recover(&mut self, agent: &str, ended: &Ended) {
        let turn = ended.turn;
        let error = turn.error.as_deref().filter(|error| !error.is_empty());
        if ended.user_stopped || (error.is_none() && !ended.stopped) {
            return;
        }
        let letter = turn.wake.as_deref().and_then(|id| self.letter(id)).cloned();
        let rooted = letter.as_ref().filter(|letter| marked(letter, "root"));
        let attempt = rooted.map_or(0, |letter| whole(letter, "attempt"));
        let mut next = plan(
            recover::Turn {
                error,
                stopped: ended.stopped,
                user_stopped: false,
            },
            u32::try_from(attempt).unwrap_or(u32::MAX),
            float(self.now),
            &self.zone,
        );
        let wake = letter.as_ref().map(|letter| text(letter, "id"));
        match text(&next, "action") {
            "retry" => {}
            "note" => {
                if let Some(wake) = wake.filter(|_| marked(&next, "giveUp")) {
                    self.needs_turn(wake);
                }
                return self.note_chat(agent, text(&next, "text"));
            }
            _ => return,
        }
        let quota = text(&next, "kind") == "quota";
        let pane = self.found(agent).cloned().unwrap_or_default();
        if quota && !self.resumes(Some(&pane)) {
            if let Some(wake) = wake {
                self.needs_turn(wake);
            }
            let name = text(&pane, "name");
            return self.note_chat(agent, &format!("Usage limit reached. Continuing after a reset is off for {name}. Reply here to continue."));
        }
        if quota
            && let Some(wait) = self.known_quota_wait(&pane, error.unwrap_or_default())
            && let Some(map) = next.as_object_mut()
        {
            map.insert("wait".into(), json_number(wait));
        }
        self.retry_later(agent, ended, letter.as_ref(), &next);
    }

    fn known_quota_wait(&self, pane: &Value, error: &str) -> Option<f64> {
        let limits = self.limits_of(pane)?;
        let low = error.to_ascii_lowercase();
        let weekly = low.contains("weekly") || low.contains("7-day") || low.contains("seven day");
        let slot = if weekly { "/secondary/resets_at" } else { "/primary/resets_at" };
        let reset = limits.pointer(slot).and_then(Value::as_f64)?;
        if !reset.is_finite() || reset <= 0.0 {
            return None;
        }
        let target = reset * 1000.0 + recover::QUOTA_SLACK;
        let wait = target - float(self.now);
        (wait > 0.0).then_some(wait)
    }

    fn retry_later(&mut self, agent: &str, ended: &Ended, letter: Option<&Value>, next: &Value) {
        let turn = ended.turn;
        let (wait, reason) = (number(next, "wait"), text(next, "reason"));
        let work = letter.and_then(|letter| named(letter, "work"));
        let work = work.unwrap_or_else(|| cut(&turn.text, 4000).to_owned());
        let mut body = format!("The turn stopped because: {reason}");
        if !work.is_empty() {
            body = format!("{body}\n\nIt was working on:\n{work}");
        }
        let root = letter.and_then(|letter| named(letter, "root"));
        let root = root
            .or_else(|| turn.wake.clone())
            .unwrap_or_else(|| format!("user:{}", turn.at));
        let mode = turn.task.as_deref();
        let mode = mode.and_then(|task| {
            self.rows
                .iter()
                .find(|row| row.id == task && row.agent == agent)
        });
        let mode = mode.and_then(|row| row.extra.get("mode"));
        let entry = known(json!({
            "kind": "continue",
            "toId": agent,
            "at": json_number(float(self.now) + wait),
            "work": work,
            "body": body,
            "reason": reason,
            "root": root,
            "chat": ended.chat,
            "usageId": turn.task,
            "mode": mode,
            "attempt": next.get("attempt"),
            "user": letter.is_none_or(|letter| marked(letter, "user")),
            "depth": letter.map_or(0, |letter| whole(letter, "depth")),
        }));
        if let Err(fault) = self.schedule(entry) {
            eprintln!("{fault}");
        }
        let when = if wait >= 60e3 {
            format!("in {} min", rounded(wait / 60e3))
        } else {
            format!("in {} s", rounded(wait / 1000.0))
        };
        let (why, tries) = if text(next, "kind") == "quota" {
            ("Usage limit reached.".into(), recover::QUOTA_TRIES)
        } else {
            (format!("The turn ended early: {reason}."), recover::TRIES)
        };
        let attempt = whole(next, "attempt");
        self.note_chat(
            agent,
            &format!("{why} Continuing automatically {when} (try {attempt} of {tries})."),
        );
    }

    pub(super) fn tell_self(
        &mut self,
        agent: &str,
        kind: &str,
        body: &str,
        about: &ToSelf,
    ) -> Outcome<()> {
        let name = text(self.agent(agent)?, "name");
        let title = if kind == "handoff" {
            format!("Handoff for {name}")
        } else {
            format!("Handoff requested from {name}")
        };
        let letter = known(json!({
            "id": uuid(),
            "kind": kind,
            "user": about.user,
            "chat": about.chat,
            "from": "Blackseal",
            "fromId": agent,
            "toId": agent,
            "toName": name,
            "title": title,
            "body": cut(body, 20_000),
            "depth": about.depth,
            "at": self.now,
            "read": true,
            "agentRead": false,
            "wake": true,
            "files": [],
        }));
        self.store.mail.insert(0, letter.clone());
        if self.wake(&letter).is_none() && !self.not_off("autoWake") {
            self.hold(text(&letter, "id"), OFF, None);
        }
        self.save();
        self.sync();
        Ok(())
    }

    pub(super) fn set_automatic(&mut self, on: bool) {
        self.store.state.insert("autoWake".into(), on.into());
        if on {
            return self.soon(Self::pump);
        }
        let waiting: Vec<String> = self.wakes.waiting.keys().cloned().collect();
        for task in waiting {
            self.finish_waiting(&task, None);
        }
        for id in mem::take(&mut self.wakes.queue) {
            if self
                .letter(&id)
                .is_some_and(|letter| marked(letter, "user"))
            {
                self.wakes.add(&id);
            } else if let Some(letter) = self.letter_mut(&id) {
                letter.insert("held".into(), OFF.into());
            }
        }
    }

    pub(super) fn resume_waiting(&mut self) {
        let now = self.now;
        let since = self.store.state.entry("wakesSince");
        let since = since.or_insert_with(|| now.into());
        let since = since.as_f64().unwrap_or_default().max(float(now - GRACE));
        let unsure: BTreeSet<String> = self
            .store
            .mail
            .iter()
            .filter(|letter| marked(letter, "dispatching"))
            .map(|letter| text(letter, "id").to_owned())
            .collect();
        for id in &unsure {
            if let Some(letter) = self.letter_mut(id) {
                letter.shift_remove("dispatching");
            }
            self.hold(
                id,
                "Delivery uncertain after restart. Check the conversation before sending again.",
                None,
            );
        }
        for letter in &self.store.mail {
            if marked(letter, "wake")
                && marked(letter, "toId")
                && !["agentRead", "held", "auto"]
                    .iter()
                    .any(|name| marked(letter, name))
                && number(letter, "at") >= since
            {
                self.wakes.add(text(letter, "id"));
            }
        }
        if !self.not_off("autoWake") {
            self.set_automatic(false);
        }
        self.soon(Self::pump);
        self.after(TICK, Self::tick_wakes);
    }

    pub(super) fn release_message(&mut self, id: &str) -> Outcome {
        let letter = self.letter_mut(id);
        let Some(letter) = letter.filter(|letter| truthy(letter.get("held"))) else {
            return fail("That message isn't waiting.");
        };
        letter.shift_remove("held");
        letter.insert("user".into(), true.into());
        letter.insert("startTries".into(), 0.into());
        self.wakes.add(id);
        self.pump();
        Ok(Value::Null)
    }

    pub(super) fn check_inline(&mut self, pane: &Value) -> Outcome<()> {
        if let Some((why, _)) = self.reason_to_hold(pane, false) {
            return Err(why.into());
        }
        if self.wakes.starting.contains_key(text(pane, "id")) || !self.has_room() {
            return fail("Automatic turns are busy. Use normal delegation to queue this task.");
        }
        Ok(())
    }

    pub(super) fn waiting_wakes(&self) -> usize {
        self.wakes.queue.len() + self.wakes.starting.len()
    }

    pub(super) fn stop_wakes(&mut self) {
        let waiting: Vec<String> = self.wakes.waiting.keys().cloned().collect();
        for task in waiting {
            self.finish_waiting(&task, None);
        }
        for (_, receipt) in mem::take(&mut self.wakes.receipts) {
            self.cancel(Some(receipt.timer));
        }
        self.wakes.queue.clear();
    }

    pub(super) fn user_wake(
        &mut self,
        to: &str,
        (kind, title, body): (&str, &str, &str),
        extra: Map<String, Value>,
    ) -> Outcome<Delivered> {
        let name = text(self.agent(to)?, "name");
        let id = uuid();
        let mut letter = json!({
            "id": id,
            "kind": kind,
            "user": true,
            "from": "You",
            "toId": to,
            "toName": name,
            "title": title,
            "body": cut(body, 12_000),
            "depth": 0,
            "at": self.now,
            "read": true,
            "agentRead": false,
            "wake": true,
            "files": [],
        });
        if let Some(letter) = letter.as_object_mut() {
            letter.extend(extra);
        }
        self.store.mail.insert(0, letter.clone());
        let delivery = self.wake(&letter);
        if let Some(letter) = self.letter_mut(&id) {
            letter.insert("delivery".into(), delivery.clone().into());
        }
        self.save();
        self.sync();
        Ok(Delivered { id, delivery })
    }

    pub(super) fn letter(&self, id: &str) -> Option<&Value> {
        self.store
            .mail
            .iter()
            .find(|letter| text(letter, "id") == id)
    }

    pub(super) fn letter_mut(&mut self, id: &str) -> Option<&mut Map<String, Value>> {
        self.store
            .mail
            .iter_mut()
            .find(|letter| text(letter, "id") == id)?
            .as_object_mut()
    }
}
