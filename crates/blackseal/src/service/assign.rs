use std::{
    sync::mpsc::{Sender, channel},
    time::Duration,
};

use serde_json::{Map, Value, json};

use super::{
    Answer, Desk, Outcome, chatty,
    consult::advisor_args,
    fail,
    pipes::{Opening, Reader, Said},
    text,
};
use crate::{
    chat::{Event, Message, Place, Provider, Setup},
    pick::{ROUTER_TIMEOUT_MS, candidates, pick},
    store::truthy,
    text::{trim, units},
};

const TASK_CHARS: usize = 12_000;

pub(super) struct Route {
    said: Said,
    answer: Sender<String>,
}

impl Desk {
    fn ask_router(&mut self, prompt: String, answer: Sender<String>) -> Option<u64> {
        let exe = self.env.binary("claude")?;
        let cwd = self.advisor_folder.to_string_lossy().into_owned();
        let target = json!({ "provider": "claude", "model": "haiku" });
        let setup = Setup {
            place: Place {
                cwd: cwd.clone(),
                home: self.home(),
            },
            ..Setup::default()
        };
        let env = self.env.agent();
        let opened = self.open_pipe(Opening {
            exe: &exe,
            provider: Provider::Claude,
            args: &advisor_args(&target, &[], false),
            cwd: &cwd,
            env: &env,
            setup,
            reader: Reader::Router(Route {
                said: Said::default(),
                answer,
            }),
        });
        let (serial, _) = opened.ok()?;
        let message = Message {
            text: prompt,
            images: Vec::new(),
        };
        self.pipes.get_mut(&serial)?.chat.send(message).ok()?;
        self.drive(serial);
        Some(serial)
    }

    pub(super) fn router_said(&mut self, serial: u64, event: Event) {
        let Some(pipe) = self.pipes.get_mut(&serial) else {
            return;
        };
        let Reader::Router(route) = &mut pipe.reader else {
            return;
        };
        match event {
            Event::Text { id, part } => route.said.hear(id, part),
            Event::Ask { id, .. } => pipe.chat.answer(&id, false, ""),
            Event::Done { .. } => {
                route.answer.send(route.said.whole()).ok();
                pipe.reader = Reader::Closed;
                pipe.chat.close();
            }
            _ => {}
        }
    }

    pub(super) fn assign(&mut self, task: &str, to: &str, answer: Answer) {
        if trim(task).is_empty() || units(task) > TASK_CHARS {
            return answer(self, fail("Describe the task in up to 12,000 characters."));
        }
        if !to.is_empty() {
            let result = self.assigned(task, to, "You chose");
            return answer(self, result);
        }
        let full: Vec<String> = self
            .panes()
            .to_vec()
            .iter()
            .filter(|pane| self.plan_used(pane) >= 100.0 || self.over_budget(pane))
            .map(|pane| text(pane, "id").to_owned())
            .collect();
        let field = candidates(
            &self.store.state,
            chatty,
            |id| self.job(id).is_some(),
            |pane| full.iter().any(|id| id == text(pane, "id")),
        );
        let router = self.env.binary("claude").is_some();
        let (claude_full, inbox) = (self.claude_full(), self.inbox.clone());
        let (request, task) = (task.to_owned(), task.to_owned());
        self.work(
            move || {
                pick(&request, &field, router, claude_full, |prompt, _| {
                    let ((said, reply), (begun, started)) = (channel(), channel());
                    let step = move |desk: &mut Self| {
                        begun.send(desk.ask_router(prompt, said)).ok();
                    };
                    inbox.send(Box::new(step)).ok()?;
                    let serial = started.recv().ok()??;
                    let wait = Duration::from_millis(ROUTER_TIMEOUT_MS);
                    let reply = reply.recv_timeout(wait).ok();
                    if reply.is_none() {
                        let late = move |desk: &mut Self| desk.stop_router(serial);
                        inbox.send(Box::new(late)).ok();
                    }
                    reply
                })
            },
            move |desk, choice| {
                let result = match choice {
                    Ok(choice) => desk.assigned(&task, &choice.id, &choice.why),
                    Err(error) => Err(error.into()),
                };
                answer(desk, result);
            },
        );
    }

    fn stop_router(&mut self, serial: u64) {
        if let Some(pipe) = self.pipes.get_mut(&serial) {
            pipe.chat.kill();
            self.drive(serial);
        }
    }

    fn assigned(&mut self, task: &str, to: &str, why: &str) -> Outcome {
        let title = format!("Task for {}", text(self.agent(to)?, "name"));
        let mut extra = Map::new();
        extra.insert("reason".into(), why.into());
        let sent = self.user_wake(to, ("task", &title, task), extra)?;
        Ok(json!({ "id": sent.id, "to": to, "why": why, "delivery": sent.delivery }))
    }

    pub(super) fn reassign(&mut self, id: &str, to: &str, answer: Answer) {
        match self.move_task(id, to) {
            Ok(body) => self.assign(&body, to, answer),
            Err(fault) => answer(self, Err(fault)),
        }
    }

    fn move_task(&mut self, id: &str, to: &str) -> Outcome<String> {
        let target = self.agent(to)?;
        let (name, able) = (text(target, "name").to_owned(), chatty(target));
        let task = self.letter_mut(id).filter(|task| {
            let is = |name: &str| truthy(task.get(name));
            let user = task.get("kind").and_then(Value::as_str) == Some("task") && is("user");
            let held = task.get("toId").and_then(Value::as_str) == Some(to);
            able && user && !is("reassigned") && !held
        });
        let Some(task) = task else {
            return fail("Choose another agent for this task.");
        };
        task.insert("reassigned".into(), true.into());
        let read = |name: &str| task.get(name).and_then(Value::as_str).unwrap_or_default();
        let (from, body) = (read("toId").to_owned(), read("body").to_owned());
        if self.found(&from).is_some() {
            let note = format!(
                "The user moved this task to {name}. Stop working on it and leave things tidy:\n\n{body}"
            );
            self.user_wake(&from, ("message", "Task reassigned", &note), Map::new())?;
        }
        Ok(body)
    }

    pub(super) fn answer_question(&mut self, args: &Value) -> Outcome<()> {
        let (id, reply) = (text(args, "id"), trim(text(args, "text")));
        let question = self
            .letter(id)
            .filter(|letter| text(letter, "kind") == "question" && !reply.is_empty());
        let Some(question) = question else {
            return fail("Choose or write an answer.");
        };
        if truthy(question.get("answer")) {
            return fail("Already answered.");
        }
        let from = text(question, "fromId").to_owned();
        if self.found(&from).is_none() {
            return fail("The agent that asked this was deleted.");
        }
        let reply = crate::text::cut(reply, 4_000);
        let title = format!("Re: {}", text(question, "title"));
        let body = format!(
            "Your question: {}\n\nAnswer: {reply}",
            text(question, "body")
        );
        let mut extra = Map::new();
        extra.insert("replyTo".into(), id.into());
        if let Some(origin) = question.get("origin").filter(|one| truthy(Some(one))) {
            extra.insert("chat".into(), origin.clone());
        }
        let at = self.now;
        if let Some(question) = self.letter_mut(id) {
            question.insert("answer".into(), reply.into());
            question.insert("answeredAt".into(), at.into());
            question.insert("read".into(), true.into());
        }
        self.user_wake(&from, ("answer", &title, &body), extra)?;
        Ok(())
    }
}
