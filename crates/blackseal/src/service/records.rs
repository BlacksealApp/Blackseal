use std::collections::BTreeSet;

use serde_json::{Map, Value, json};

use super::{Desk, Kind, Outcome, chatty, fail, text, uuid};
use crate::{
    chat::{Event, Provider},
    history,
    limits::{float, json_number, rounded},
    replay::{self, Want},
    scope,
    store::{random, truthy},
    text::{collapse, cut, trim},
    transcript::Transcript,
    wake_text::{goal, parse},
    workspace::folder,
};

const KEPT: usize = 200;
const LIVE_KEPT: usize = 16;
const ADOPT_TRIES: usize = 6;
const TITLE: usize = 80;
const CONTEXT_KEPT: f64 = 30.0 * 86_400_000.0;
const GONE: &str = "That conversation is gone.";
pub(super) const GEMINI_WINDOW: f64 = 512_000.0;

fn claude_handoff_limit(window: Option<f64>) -> f64 {
    if window.is_some_and(|size| size >= 1_000_000.0) {
        400_000.0
    } else {
        150_000.0
    }
}

#[test]
fn claude_handoff_requires_a_long_window() {
    assert_eq!(
        claude_handoff_limit(None).to_bits(),
        150_000.0_f64.to_bits()
    );
    assert_eq!(
        claude_handoff_limit(Some(200_000.0)).to_bits(),
        150_000.0_f64.to_bits()
    );
    assert_eq!(
        claude_handoff_limit(Some(1_000_000.0)).to_bits(),
        400_000.0_f64.to_bits()
    );
}

fn strip_user_preamble(title: &str) -> &str {
    let lower = title.to_ascii_lowercase();
    for prefix in [
        "user (dash)",
        "user's latest request",
        "user's request",
        "user request",
    ] {
        if lower.starts_with(prefix) {
            let rest = title.get(prefix.len()..).unwrap_or(title);
            if let Some(after_quote) = rest.split_once('"').map(|(_, tail)| tail) {
                let cleaned = trim(after_quote.trim_end_matches('"'));
                if !cleaned.is_empty() {
                    return cleaned;
                }
            }
            if let Some((_, tail)) = rest.split_once(':') {
                let cleaned = trim(tail);
                if !cleaned.is_empty() {
                    return cleaned;
                }
            }
            if let Some((_, tail)) = rest.split_once('.') {
                let cleaned = trim(tail);
                if !cleaned.is_empty() {
                    return cleaned;
                }
            }
        }
    }
    title
}

pub(super) fn plain_title(title: &str) -> String {
    let collapsed = collapse(title);
    let trimmed = trim(&collapsed);
    cut(strip_user_preamble(trimmed), TITLE).to_owned()
}

fn number(value: Option<&Value>) -> f64 {
    value.and_then(Value::as_f64).unwrap_or_default()
}

fn mail_card(letter: &Value) -> Value {
    let delivery = text(letter, "kind") == "delivery";
    let title = if delivery {
        text(letter, "title").to_owned()
    } else {
        format!("From {}", text(letter, "from"))
    };
    json!({
        "mailId": letter.get("id"),
        "title": title,
        "text": letter.get("body"),
        "team": !delivery,
    })
}

fn insert_mail(events: &mut Vec<Value>, letter: &Value) {
    let at = number(letter.get("at"));
    let place = events
        .iter()
        .rposition(|event| number(event.get("at")) <= at)
        .map_or(0, |place| place + 1);
    let event = json!({ "kind": "mail", "value": mail_card(letter), "at": letter.get("at") });
    events.insert(place, event);
}

impl Desk {
    pub(super) fn records(&self, agent: &str) -> &[Value] {
        let list = self.state("chats").get(agent).and_then(Value::as_array);
        list.map_or(&[], Vec::as_slice)
    }

    fn edit_records<R>(
        &mut self,
        agent: &str,
        edit: impl FnOnce(&mut Vec<Value>) -> R,
    ) -> Option<R> {
        self.edit_map("chats", |chats| {
            let list = chats
                .entry(agent)
                .or_insert_with(|| Vec::<Value>::new().into());
            list.as_array_mut().map(edit)
        })
    }

    pub(super) fn record(&self, agent: &str, chat: &str) -> Option<&Value> {
        self.records(agent)
            .iter()
            .find(|record| text(record, "id") == chat)
    }

    pub(super) fn record_mut(
        &mut self,
        agent: &str,
        chat: &str,
    ) -> Option<&mut Map<String, Value>> {
        let chats = self.store.state.get_mut("chats")?;
        let mut records = chats.get_mut(agent)?.as_array_mut()?.iter_mut();
        records
            .find(|record| text(record, "id") == chat)?
            .as_object_mut()
    }

    pub(super) fn mark(&mut self, agent: &str, chat: &str, name: &str, value: impl Into<Value>) {
        if let Some(record) = self.record_mut(agent, chat) {
            record.insert(name.into(), value.into());
        }
    }

    pub(super) fn current(&self, agent: &str) -> Option<String> {
        let chat = text(self.state("currentChat"), agent);
        self.record(agent, chat).map(|_| chat.to_owned())
    }

    fn last_record(&self, agent: &str) -> Option<String> {
        let last = self.records(agent).last()?;
        Some(text(last, "id").to_owned())
    }

    pub(super) fn folder_of(&self, pane: &Value) -> String {
        folder(&self.store.state, pane).path
    }

    pub(super) fn add_record(&mut self, pane: &Value, fields: Value) -> String {
        let id = format!("c{:010x}", random() & 0xff_ffff_ffff);
        let mut record = json!({
            "id": id,
            "session": null,
            "openrouter": pane.pointer("/endpoint/kind").and_then(Value::as_str) == Some("openrouter"),
            "provider": pane.get("provider"),
            "cwd": self.folder_of(pane),
            "model": text(pane, "model"),
            "title": "",
            "at": self.now,
        });
        if let (Some(record), Value::Object(fields)) = (record.as_object_mut(), fields) {
            record.extend(fields);
        }
        let dropped = self.edit_records(text(pane, "id"), |list| {
            list.push(record);
            let over = list.len().saturating_sub(KEPT);
            list.drain(..over).collect::<Vec<_>>()
        });
        for old in dropped.into_iter().flatten() {
            self.chats.live.remove(text(&old, "id"));
        }
        id
    }

    pub(super) fn select(&mut self, agent: &str, chat: &str) {
        self.edit_map("currentChat", |current| {
            current.insert(agent.into(), chat.into());
        });
        self.save();
    }

    pub(super) fn leave_chat(&mut self, agent: &str) {
        self.edit_map("currentChat", |current| current.shift_remove(agent));
    }

    fn head_title(&self, record: &Value) -> Option<String> {
        let provider = Provider::named(text(record, "provider"))?;
        let (session, cwd) = (text(record, "session"), text(record, "cwd"));
        let found = replay::locate(provider, session, cwd, &self.dirs())?;
        let (title, first) = history::heading(provider, &found.file)?;
        let first = first.unwrap_or_default();
        let asked = parse(&first).map(|wake| goal(&wake.body).to_owned());
        let title = asked
            .filter(|goal| !goal.is_empty())
            .or(title)
            .unwrap_or(first);
        Some(plain_title(&title)).filter(|title| !title.is_empty())
    }

    pub(super) fn other_provider(pane: &Value, record: &Value) -> bool {
        truthy(record.get("session")) && record.get("provider") != pane.get("provider")
    }

    pub(super) fn previous_part(&self, agent: &str, chat: &str) -> Option<&Value> {
        let record = self.record(agent, chat)?;
        let parent = record.get("handoffFrom")?.as_str()?;
        if parent.is_empty() || parent == chat {
            return None;
        }
        self.records(agent)
            .iter()
            .take_while(|item| text(item, "id") != chat)
            .find(|item| text(item, "id") == parent)
    }

    pub(super) fn earlier_chat(&mut self, agent: &str, chat: &str) -> Outcome {
        self.agent(agent)?;
        let previous = self.previous_part(agent, chat).ok_or(GONE)?;
        let id = text(previous, "id").to_owned();
        let cached = self.chats.live.contains_key(&id);
        self.load(agent, &id);
        let items: Vec<_> = self
            .chats
            .live
            .get(&id)
            .into_iter()
            .flat_map(|t| &t.items)
            .filter(|item| {
                matches!(
                    item.get("kind").and_then(Value::as_str),
                    Some("user" | "text" | "note" | "error" | "mail")
                )
            })
            .collect();
        let part = json!({
            "id": id,
            "previous": self.previous_part(agent, &id).map(|p| text(p, "id")),
            "items": items,
        });
        if !cached {
            self.chats.live.remove(&id);
        }
        Ok(part)
    }

    fn describe(&mut self, agent: &str, chat: &str) -> Value {
        let untitled = self
            .record(agent, chat)
            .filter(|record| !truthy(record.get("title")) && truthy(record.get("session")));
        if let Some(record) = untitled {
            let title = self.head_title(record);
            let title = title.unwrap_or_else(|| "Untitled conversation".into());
            self.mark(agent, chat, "title", title);
        }
        let (Some(record), Some(pane)) = (self.record(agent, chat), self.found(agent)) else {
            return Value::Null;
        };
        let title = Some(text(record, "title")).filter(|title| !title.is_empty());
        let mut description = json!({
            "id": chat,
            "title": title.unwrap_or("New conversation"),
            "at": record.get("at"),
            "provider": record.get("provider"),
            "cwd": record.get("cwd"),
            "started": truthy(record.get("session")),
            "current": text(self.state("currentChat"), agent) == chat,
            "readOnly": Self::other_provider(pane, record),
        });
        if let Some(previous) = self.previous_part(agent, chat)
            && let Some(fields) = description.as_object_mut()
        {
            fields.insert("previous".into(), text(previous, "id").into());
        }
        description
    }

    pub(super) fn chats(&mut self, agent: &str) -> Outcome {
        self.agent(agent)?;
        let records = self.records(agent).iter();
        let ids: Vec<String> = records
            .map(|record| text(record, "id").to_owned())
            .collect();
        let mut list: Vec<Value> = ids.iter().map(|id| self.describe(agent, id)).collect();
        list.sort_by(|a, b| number(b.get("at")).total_cmp(&number(a.get("at"))));
        Ok(list.into())
    }

    pub(super) fn conversation(&self, agent: &str) -> Option<(String, String)> {
        let job = self.job(agent)?;
        let session = match job.kind {
            Kind::Terminal => self.terminal_session(agent),
            Kind::Chat { .. } => {
                let chat = &self.chats.sessions.get(agent)?.record;
                self.record(agent, chat)
                    .map(|record| text(record, "session"))
            }
            _ => None,
        };
        let session = session.filter(|session| !session.is_empty())?;
        Some((job.provider.clone(), session.to_owned()))
    }

    fn adopt_earlier(&mut self, pane: &Value) -> Option<String> {
        let agent = text(pane, "id");
        if !self.records(agent).is_empty() || !chatty(pane) {
            return None;
        }
        let place = folder(&self.store.state, pane);
        if place.missing {
            return None;
        }
        let provider = Provider::named(text(pane, "provider"))?;
        let jobs = self.jobs.iter().filter_map(|job| {
            Some(replay::Job {
                pane: job.agent.clone(),
                provider: Provider::named(&job.provider)?,
                cwd: Some(job.cwd.clone()),
                session: self.conversation(&job.agent).map(|(_, session)| session),
            })
        });
        let want = Want {
            agent,
            provider,
            cwd: &place.path,
        };
        let now = jiff::Timestamp::from_millisecond(self.now).unwrap_or_default();
        let found = replay::find(
            &self.store.state,
            &jobs.collect::<Vec<_>>(),
            want,
            &self.dirs(),
            &now.to_zoned(self.zone.clone()),
        );
        let found = found.into_iter().take(ADOPT_TRIES).find_map(|earlier| {
            let mut record = json!({
                "session": earlier.id,
                "provider": earlier.provider.name(),
                "cwd": earlier.cwd,
                "at": json_number(earlier.updated),
            });
            let title = self.head_title(&record)?;
            record.as_object_mut()?.insert("title".into(), title.into());
            Some(record)
        });
        Some(self.add_record(pane, found?))
    }

    pub(super) fn presentable(&self, mut event: Value) -> Value {
        if text(&event, "kind") != "user" {
            return event;
        }
        let whole = event.pointer("/value/text").and_then(Value::as_str);
        let whole = scope::strip(whole.unwrap_or_default()).to_owned();
        if let Some(wake) = parse(&whole) {
            let named = |pane: &&Value| text(pane, "name") == wake.from_name;
            let from = self
                .panes()
                .iter()
                .find(named)
                .and_then(|pane| pane.get("id"));
            let value = json!({
                "text": wake.body,
                "wake": { "kind": wake.kind, "label": wake.label, "from": from },
            });
            if let Some(event) = event.as_object_mut() {
                event.insert("value".into(), value);
            }
        } else if let Some(text) = event.pointer_mut("/value/text") {
            *text = whole.into();
        }
        event
    }

    fn load(&mut self, agent: &str, chat: &str) {
        if self.chats.live.contains_key(chat) {
            return;
        }
        let record = self.record(agent, chat).cloned().unwrap_or_default();
        let model = Some(text(&record, "model")).filter(|model| !model.is_empty());
        let saved = Provider::named(text(&record, "provider")).and_then(|provider| {
            let saved = replay::Saved {
                provider,
                session: text(&record, "session"),
                cwd: text(&record, "cwd"),
                model,
            };
            replay::load(saved, &self.home(), &self.dirs())
        });
        let (_, saved) = saved.unwrap_or_default();
        let events = saved.events.into_iter();
        let mut events: Vec<Value> = events.map(|event| self.presentable(event)).collect();
        for letter in &self.store.mail {
            if text(letter, "noticeChat") == chat {
                insert_mail(&mut events, letter);
            }
        }
        let extra = json!({ "usage": saved.usage, "model": saved.model });
        let transcript = Transcript::from_events(&events, &extra);
        self.chats.live.insert(chat.to_owned(), transcript);
    }

    pub(super) fn transcript(&mut self, agent: &str, chat: &str) -> Option<&Transcript> {
        self.load(agent, chat);
        self.chats.live.get(chat)
    }

    pub(super) fn transcript_of(&self, agent: &str) -> Option<&Transcript> {
        let session = self
            .chats
            .sessions
            .get(agent)
            .map(|session| &session.record);
        let follow = || self.chats.follows.get(agent).map(|follow| &follow.record);
        let chat = session.or_else(follow).cloned();
        self.chats.live.get(&chat.or_else(|| self.current(agent))?)
    }

    pub(super) fn forget_quiet(&mut self) {
        let sessions = self.chats.sessions.values().map(|session| &session.record);
        let follows = self.chats.follows.values().map(|follow| &follow.record);
        let open: BTreeSet<String> = sessions.chain(follows).cloned().collect();
        self.chats.live.retain(|chat, _| open.contains(chat));
    }

    pub(super) fn say(&mut self, agent: &str, chat: &str, kind: &str, value: Value) -> Value {
        self.load(agent, chat);
        let value = match value {
            Value::Object(told) if kind == "user" => {
                let mut value = Map::new();
                value.insert("key".into(), uuid().into());
                value.extend(told);
                value.into()
            }
            value => value,
        };
        let at = self.now;
        if let Some(transcript) = self.chats.live.get_mut(chat) {
            transcript.apply(kind, Some(&value), &at.into());
        }
        let seq = self.record(agent, chat).map(|record| record.get("seq"));
        let seq = seq.flatten().and_then(Value::as_u64).unwrap_or_default() + 1;
        self.mark(agent, chat, "seq", seq);
        self.emit(
            "chat",
            &json!({ "agent": agent, "chat": chat, "seq": seq, "at": at, "kind": kind, "value": value }),
        );
        self.pulse(agent);
        value
    }

    pub(super) fn say_event(&mut self, agent: &str, chat: &str, event: &Event) {
        let mut event = serde_json::to_value(event).unwrap_or_default();
        let value = event.get_mut("value").map_or(Value::Null, Value::take);
        self.say(agent, chat, text(&event, "kind"), value);
    }

    pub(super) fn note_chat(&mut self, agent: &str, note: &str) {
        if let Some(chat) = self.current(agent) {
            self.say(agent, &chat, "note", note.into());
        }
    }

    pub(super) fn show_status(&mut self, agent: &str, status: &str) {
        if let Some(session) = self.chats.sessions.get(agent) {
            let chat = session.record.clone();
            self.say(agent, &chat, "status", status.into());
        }
    }

    pub(super) fn usual_chat(&mut self, pane: &Value) -> String {
        let agent = text(pane, "id");
        self.current(agent)
            .or_else(|| self.last_record(agent))
            .or_else(|| self.adopt_earlier(pane))
            .unwrap_or_else(|| self.add_record(pane, Value::Null))
    }

    pub(super) fn show_mail(&mut self, agent: &str, letter: &Value) {
        let Some(pane) = self.found(agent).filter(|pane| chatty(pane)).cloned() else {
            return;
        };
        let open = self.chats.sessions.get(agent);
        let chat = open.map(|session| session.record.clone());
        let chat = chat.unwrap_or_else(|| self.usual_chat(&pane));
        self.say(agent, &chat, "mail", mail_card(letter));
        if let Some(letter) = self.letter_mut(text(letter, "id")) {
            letter.insert("noticeChat".into(), chat.into());
        }
    }

    pub(super) fn open_chat(&mut self, agent: &str, chat: &str) -> Outcome {
        let pane = self.agent(agent)?.clone();
        if self.chats.live.len() > LIVE_KEPT {
            self.forget_quiet();
        }
        let chat = match self.record(agent, chat) {
            Some(_) => chat.to_owned(),
            None => self.usual_chat(&pane),
        };
        self.select(agent, &chat);
        self.load(agent, &chat);
        self.follow_if_busy(agent, &chat);
        let described = self.describe(agent, &chat);
        let transcript = self.chats.live.get(&chat);
        let transcript = serde_json::to_value(transcript).unwrap_or_default();
        let seq = self
            .record(agent, &chat)
            .and_then(|record| record.get("seq"));
        Ok(json!({
            "agent": agent,
            "chat": described,
            "seq": seq.cloned().unwrap_or_else(|| 0.into()),
            "transcript": transcript,
            "plan": self.planning(agent),
        }))
    }

    pub(super) fn new_chat(&mut self, agent: &str, drafts: &[Value]) -> Outcome {
        let pane = self.agent(agent)?.clone();
        let blank = self.records(agent).iter().find(|record| {
            let id = text(record, "id");
            let live = self.chats.live.get(id);
            !truthy(record.get("session"))
                && !drafts.iter().any(|draft| draft.as_str() == Some(id))
                && live.is_none_or(|live| live.items.is_empty())
                && !self
                    .store
                    .mail
                    .iter()
                    .any(|letter| text(letter, "noticeChat") == id)
        });
        let chat = if let Some(blank) = blank {
            let chat = text(blank, "id").to_owned();
            self.refresh_blank(&pane, &chat);
            self.mark(agent, &chat, "at", self.now);
            chat
        } else {
            self.add_record(&pane, Value::Null)
        };
        self.select(agent, &chat);
        self.sync();
        self.open_chat(agent, &chat)
    }

    pub(super) fn refresh_blank(&mut self, pane: &Value, chat: &str) {
        let (agent, cwd) = (text(pane, "id"), self.folder_of(pane));
        self.mark(agent, chat, "provider", text(pane, "provider"));
        self.mark(agent, chat, "cwd", cwd);
    }

    pub(super) fn rename_chat(&mut self, agent: &str, chat: &str, title: &str) -> Outcome {
        if self.record(agent, chat).is_none() {
            return fail(GONE);
        }
        let title = plain_title(title);
        if !title.is_empty() {
            self.mark(agent, chat, "title", title);
        }
        self.save();
        self.chats(agent)
    }

    pub(super) fn remove_chat(&mut self, agent: &str, chat: &str) -> Outcome {
        if self.record(agent, chat).is_none() {
            return self.chats(agent);
        }
        let open = self.chats.sessions.get(agent);
        if open.is_some_and(|session| session.record == chat) {
            if self.replying(agent) {
                return fail("Stop this conversation before removing it.");
            }
            self.close_chat(agent);
        }
        self.drop_record(agent, chat);
        if text(self.state("currentChat"), agent) == chat {
            self.leave_chat(agent);
        }
        self.save();
        self.chats(agent)
    }

    pub(super) fn drop_record(&mut self, agent: &str, chat: &str) {
        self.edit_records(agent, |list| {
            list.retain(|record| text(record, "id") != chat);
        });
        self.chats.live.remove(chat);
    }

    pub(super) fn forget_records(&mut self, agent: &str) {
        for record in self
            .edit_records(agent, std::mem::take)
            .into_iter()
            .flatten()
        {
            self.chats.live.remove(text(&record, "id"));
        }
        self.edit_map("chats", |chats| chats.shift_remove(agent));
        self.leave_chat(agent);
    }

    pub(super) fn own(&mut self, agent: &str, chat: &str, session: &str) {
        let Some(pane) = self.found(agent).cloned() else {
            return;
        };
        let (provider, at) = (text(&pane, "provider"), self.now);
        self.mark(agent, chat, "session", session);
        self.mark(agent, chat, "provider", provider);
        self.mark(agent, chat, "at", at);
        let cwd = self
            .record(agent, chat)
            .and_then(|record| record.get("cwd"));
        let cwd = cwd.cloned();
        let name = pane.get("name");
        let owner = json!({ "agent": name, "agentId": agent, "provider": provider, "cwd": cwd });
        self.edit_map("sessions", |sessions| {
            sessions.insert(session.into(), owner);
        });
        let last = json!({ "id": session, "provider": provider, "cwd": cwd });
        self.edit_map("lastSessionById", |all| all.insert(agent.into(), last));
        self.save();
        self.sync();
    }

    pub(super) fn own_session(&mut self, agent: &str, session: &str, cwd: &str) {
        let known = self.records(agent).iter();
        let mut known = known.filter(|record| text(record, "session") == session);
        if let Some(known) = known.next() {
            let chat = text(known, "id").to_owned();
            self.chats.live.remove(&chat);
            self.mark(agent, &chat, "at", self.now);
            if text(self.state("currentChat"), agent) != chat {
                self.select(agent, &chat);
            }
            return;
        }
        let Some(pane) = self.found(agent).cloned() else {
            return;
        };
        let chat = self.add_record(&pane, json!({ "cwd": cwd }));
        self.own(agent, &chat, session);
        self.select(agent, &chat);
    }

    pub(super) fn context_of(&self, record: &Value) -> f64 {
        let seen = self.state("agyContext").get(text(record, "session"));
        let seen = number(seen.and_then(|seen| seen.get("tokens")));
        number(record.get("context")).max(seen)
    }

    pub(super) fn handoff_percent(&self) -> Value {
        let set = Some(self.state("handoffPercent")).filter(|set| !set.is_null());
        set.cloned().unwrap_or_else(|| 75.into())
    }

    pub(super) fn size_limit(&self, record: &Value) -> f64 {
        let tokens = number(Some(self.state("handoffTokens")));
        if tokens != 0.0 && !truthy(Some(self.state("handoffPercent"))) {
            return tokens;
        }
        let window = Some(number(record.get("contextWindow"))).filter(|size| *size != 0.0);
        let fallback = if text(record, "provider") == "antigravity" {
            GEMINI_WINDOW
        } else {
            200_000.0
        };
        let percent = number(Some(&self.handoff_percent()));
        let size = rounded(window.unwrap_or(fallback) * percent / 100.0);
        if text(record, "provider") == "claude" && !truthy(Some(self.state("handoffPercent"))) {
            size.min(claude_handoff_limit(window))
        } else {
            size
        }
    }

    pub(super) fn note_context(&mut self, session: &str, tokens: f64) {
        if session.is_empty() || tokens == 0.0 {
            return;
        }
        let at = self.now;
        self.edit_map("agyContext", |all| {
            let seen = all.entry(session).or_insert_with(|| json!({}));
            if let Some(seen) = seen.as_object_mut() {
                seen.insert("tokens".into(), json_number(tokens));
                seen.insert("at".into(), at.into());
            }
            all.retain(|_, seen| number(seen.get("at")) >= float(at) - CONTEXT_KEPT);
        });
    }

    pub(super) fn warn_about_size(&mut self, agent: &str, chat: &str) {
        let Some(record) = self.record(agent, chat) else {
            return;
        };
        let size = self.context_of(record);
        let seen = self.state("agyContext").get(text(record, "session"));
        let warned = seen.is_some_and(|seen| truthy(seen.get("warned")));
        if size < self.size_limit(record) || truthy(record.get("warned")) || warned {
            return;
        }
        self.mark(agent, chat, "warned", true);
        let name = self.found(agent).map_or("", |pane| text(pane, "name"));
        let note = format!(
            "This conversation is {}K tokens, and every message reloads it. Ask {name} to hand off, or start a new conversation.",
            rounded(size / 1000.0)
        );
        self.say(agent, chat, "note", note.into());
    }

    pub(super) fn migrate_chats(&mut self) {
        if truthy(Some(self.state("chatsMigrated"))) {
            return;
        }
        let threads = self.state("threads").as_object().cloned();
        for (key, sessions) in threads.unwrap_or_default() {
            let Ok(parts) = serde_json::from_str::<Vec<Value>>(&key) else {
                continue;
            };
            let part = |at: usize| parts.get(at).and_then(Value::as_str).unwrap_or_default();
            let Some(pane) = self.found(part(0)).cloned() else {
                continue;
            };
            for session in sessions.as_array().into_iter().flatten() {
                let session = session.as_str().unwrap_or_default();
                self.adopt_session(&pane, session, (part(1), part(2), part(3)));
            }
        }
        let sessions = self.state("sessions").as_object().cloned();
        for (session, owner) in sessions.unwrap_or_default() {
            let pane = self.found(text(&owner, "agentId")).cloned();
            let Some(pane) = pane.filter(|_| text(&owner, "provider") == "antigravity") else {
                continue;
            };
            let usual = self.folder_of(&pane);
            let cwd = Some(text(&owner, "cwd")).filter(|cwd| !cwd.is_empty());
            self.adopt_session(&pane, &session, (cwd.unwrap_or(&usual), "antigravity", ""));
        }
        let agents: Vec<String> = self
            .panes()
            .iter()
            .map(|pane| text(pane, "id").to_owned())
            .collect();
        for agent in agents {
            self.edit_records(&agent, |list| {
                list.sort_by(|a, b| number(a.get("at")).total_cmp(&number(b.get("at"))));
            });
            let last = self.state("lastSessionById").get(&agent);
            let last = last.map_or("", |last| text(last, "id"));
            let mut records = self.records(&agent).iter();
            let resumed =
                records.find(|record| !last.is_empty() && text(record, "session") == last);
            let chat = resumed.map(|record| text(record, "id").to_owned());
            if let Some(chat) = chat.or_else(|| self.last_record(&agent)) {
                self.select(&agent, &chat);
            }
        }
        self.store.state.shift_remove("threads");
        self.store.state.insert("chatsMigrated".into(), true.into());
        self.save();
    }

    fn adopt_session(
        &mut self,
        pane: &Value,
        session: &str,
        (cwd, provider, model): (&str, &str, &str),
    ) {
        let mut known = self.records(text(pane, "id")).iter();
        if session.is_empty() || known.any(|record| text(record, "session") == session) {
            return;
        }
        let found = Provider::named(provider)
            .and_then(|provider| replay::locate(provider, session, cwd, &self.dirs()));
        if let Some(found) = found {
            let at = json_number(found.updated);
            let fields = json!({ "session": session, "provider": provider, "cwd": cwd, "model": model, "at": at });
            self.add_record(pane, fields);
        }
    }
}
