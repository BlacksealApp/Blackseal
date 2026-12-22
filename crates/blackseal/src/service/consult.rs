use std::{path::PathBuf, time::Duration};

use serde_json::{Value, json};

use super::{
    Answer, Desk, Job, Kind, Outcome, fail,
    pipes::{Opening, Reader, codex_overrides},
    text, tools, uuid,
};
use crate::{
    agents,
    chat::{Event, Message, Part, Place, Provider, Setup},
    clock::Timer,
    process::Env,
    providers::{Places, Source, discover},
    store::truthy,
    task_usage::{self, Begin},
    text::{cut, trim, units},
};

const TIMEOUT: Duration = Duration::from_secs(75);
const QUESTION_CHARS: usize = 4_000;
const ANSWER_CHARS: usize = 3_200;
const TOO_LONG: &str = "Answer exceeds 3,200 characters. Use full delegation.";
const RULES: &str =
    "Return only the requested text. Use only the supplied task. No tools or external actions.";

pub(super) struct Advice {
    advisor: String,
    name: String,
    sender: String,
    caller: u64,
    inline: bool,
    texts: Vec<(String, String)>,
    failure: String,
    reply: String,
    killed: bool,
    parent: Option<String>,
    tasks: Option<task_usage::Session>,
    timer: Option<Timer>,
    answer: Option<Answer>,
}

struct Plan {
    advice: Advice,
    exe: PathBuf,
    provider: Provider,
    args: Vec<String>,
    env: Env,
    text: String,
}

fn advisor_args(target: &Value, off: &[String], inline: bool) -> Vec<String> {
    let mut args: Vec<String> = Vec::new();
    let mut add = |more: &[&str]| args.extend(more.iter().map(|&one| one.to_owned()));
    if text(target, "provider") == "claude" {
        add(&["--tools", "", "--strict-mcp-config"]);
        add(&["--mcp-config", r#"{"mcpServers":{}}"#]);
        add(&["--system-prompt", RULES]);
        if !inline {
            add(&["--no-session-persistence"]);
        }
        add(&["--max-turns", "1"]);
    } else {
        add(&["-c", r#"sandbox_mode="read-only""#]);
        add(&["-c", r#"approval_policy="never""#]);
        add(&["-c", r#"web_search="disabled""#]);
        add(&["-c", "features.multi_agent=false"]);
        for name in off {
            add(&["-c", &format!("mcp_servers.{name}.enabled=false")]);
        }
    }
    let model = text(target, "model");
    if !model.is_empty() {
        add(&["--model", model]);
    }
    args
}

impl Desk {
    pub(super) fn consult(&mut self, sender: &str, args: &Value, inline: bool, answer: Answer) {
        let begun = self
            .plan_consult(sender, args, inline)
            .and_then(|plan| self.begin_consult(plan));
        match begun {
            Ok(serial) => {
                if let Some(Reader::Advisor(advice)) = self.reader(serial) {
                    advice.answer = Some(answer);
                }
                self.drive(serial);
            }
            Err(fault) => {
                self.pump();
                answer(self, Err(fault));
            }
        }
    }

    fn reader(&mut self, serial: u64) -> Option<&mut Reader> {
        self.pipes.get_mut(&serial).map(|pipe| &mut pipe.reader)
    }

    fn plan_consult(&mut self, sender: &str, args: &Value, inline: bool) -> Outcome<Plan> {
        if !inline && !self.not_off("consults") {
            return fail("Second opinions are turned off in Settings → Team.");
        }
        let Some(caller) = self.job(sender).filter(|job| job.chat()) else {
            return fail("Inline tasks and consultations require an active chat.");
        };
        let (serial, env) = (caller.serial, caller.env.clone());
        let to = text(args, "to");
        if trim(to).is_empty() {
            return fail("Name the agent to consult.");
        }
        let busy = |id: &str| self.job(id).is_some();
        let advisor = agents::resolve(&self.store.state, busy, to, sender, inline)?;
        let target = self.agent(&advisor)?.clone();
        let provider = match text(&target, "provider") {
            "claude" => Provider::Claude,
            "codex" => Provider::Codex,
            _ => return fail("Consult an agent that runs on Claude or Codex."),
        };
        if truthy(target.get("endpoint")) {
            return fail("Consult an agent that runs on Claude or Codex.");
        }
        if inline {
            if provider != Provider::Claude {
                return fail("Inline delegation requires a Claude agent.");
            }
            self.check_delegation(sender, &advisor, self.depth(sender) + 1)?;
            self.check_inline(&target)?;
        }
        if self.job(&advisor).is_some() {
            return fail("That agent is busy. Leave its current work uninterrupted.");
        }
        let message = text(args, "message");
        if trim(message).is_empty() || units(message) > QUESTION_CHARS {
            return fail("Give one self-contained question up to 4,000 characters.");
        }
        let Some(exe) = self.env.binary(text(&target, "provider")) else {
            return fail("Provider unavailable.");
        };
        if !inline && !self.note_consulted(serial, &advisor) {
            return fail("One consultation per advisor per turn.");
        }
        let off: Vec<String> = if provider == Provider::Codex {
            discover(&Places::new(&self.env.home, &self.env.cli()))
                .into_iter()
                .filter(|server| server.source == Source::Codex)
                .map(|server| server.name)
                .collect()
        } else {
            Vec::new()
        };
        let text = if inline {
            message.to_owned()
        } else {
            format!(
                "Give {} a concise second opinion in under 180 words. Use only the question below. Do not use tools, delegate, or change files.\n\n{message}",
                self::text(self.agent(sender)?, "name")
            )
        };
        Ok(Plan {
            exe,
            provider,
            args: advisor_args(&target, &off, inline),
            env: if inline { self.env.agent() } else { env },
            text,
            advice: Advice {
                name: self::text(&target, "name").to_owned(),
                advisor,
                sender: sender.to_owned(),
                caller: serial,
                inline,
                texts: Vec::new(),
                failure: String::new(),
                reply: String::new(),
                killed: false,
                parent: self.task_of(sender),
                tasks: None,
                timer: None,
                answer: None,
            },
        })
    }

    fn begin_consult(&mut self, plan: Plan) -> Outcome<u64> {
        let cwd = self.advisor_folder.to_string_lossy().into_owned();
        let (config, config_model) = codex_overrides(&plan.args);
        let setup = Setup {
            place: Place {
                cwd: cwd.clone(),
                home: self.home(),
            },
            config,
            config_model,
            ..Setup::default()
        };
        let Advice {
            advisor,
            name,
            sender,
            inline,
            ..
        } = &plan.advice;
        let job = (advisor.clone(), sender.clone(), *inline);
        let status = format!("Consulting {name}…");
        let (serial, life) = self.open_pipe(Opening {
            exe: &plan.exe,
            provider: plan.provider,
            args: &plan.args,
            cwd: &cwd,
            env: &plan.env,
            setup,
            reader: Reader::Advisor(Box::new(plan.advice)),
        })?;
        let (agent, advises, inline) = job;
        self.jobs.push(Job {
            agent,
            serial,
            key: String::new(),
            cwd,
            env: plan.env,
            provider: if plan.provider == Provider::Claude {
                "claude".into()
            } else {
                "codex".into()
            },
            started_at: self.now,
            life,
            search: tools::Searches::default(),
            kind: Kind::Advisor {
                advises: advises.clone(),
                inline,
            },
        });
        if let Some(pipe) = self.pipes.get_mut(&serial) {
            pipe.chat.send(Message {
                text: plan.text,
                images: Vec::new(),
            })?;
        }
        let timer = self.after(TIMEOUT, move |desk| desk.stop_advice(serial));
        if let Some(Reader::Advisor(advice)) = self.reader(serial) {
            advice.timer = Some(timer);
        }
        self.show_status(&advises, &status);
        self.sync();
        Ok(serial)
    }

    pub(super) fn stop_advice(&mut self, serial: u64) {
        if let Some(pipe) = self.pipes.get_mut(&serial) {
            if let Reader::Advisor(advice) = &mut pipe.reader {
                advice.killed = true;
            }
            pipe.chat.kill();
            self.drive(serial);
        }
    }

    pub(super) fn advisor_said(&mut self, serial: u64, event: Event) {
        let Some(pipe) = self.pipes.get_mut(&serial) else {
            return;
        };
        let Reader::Advisor(advice) = &mut pipe.reader else {
            return;
        };
        match event {
            Event::Text { id, part } => {
                let place = advice.texts.iter().position(|(known, _)| *known == id);
                let place = place.unwrap_or_else(|| {
                    advice.texts.push((id, String::new()));
                    advice.texts.len() - 1
                });
                if let Some((_, text)) = advice.texts.get_mut(place) {
                    match part {
                        Part::Delta(more) => text.push_str(&more),
                        Part::Whole(whole) => *text = whole,
                    }
                }
            }
            Event::Usage(usage) => {
                let usage = serde_json::to_value(*usage).unwrap_or_default();
                self.advisor_usage(serial, &usage);
            }
            Event::Ask { id, .. } => pipe.chat.answer(&id, false),
            Event::Error(error) => advice.failure = error,
            Event::Done { stopped, error } => {
                let whole = advice.texts.iter().map(|(_, text)| text.as_str());
                let whole = whole.collect::<Vec<_>>().join("\n\n");
                let reply = trim(&whole);
                if !reply.is_empty() && !stopped {
                    if advice.inline && units(reply) > ANSWER_CHARS {
                        TOO_LONG.clone_into(&mut advice.failure);
                    }
                    cut(reply, ANSWER_CHARS).clone_into(&mut advice.reply);
                }
                if let Some(error) = error.filter(|error| !error.is_empty()) {
                    advice.failure = error;
                }
                let reader = std::mem::replace(&mut pipe.reader, Reader::Closed);
                pipe.chat.close();
                if let Reader::Advisor(advice) = reader {
                    self.advised(serial, *advice, stopped);
                }
            }
            _ => {}
        }
    }

    fn advisor_usage(&mut self, serial: u64, usage: &Value) {
        let Some(Reader::Advisor(advice)) =
            self.pipes.get_mut(&serial).map(|pipe| &mut pipe.reader)
        else {
            return;
        };
        let agent = advice.advisor.clone();
        if let Some(request) = usage.get("request").filter(|value| truthy(Some(value))) {
            let docket = self.store.state.get("docket").and_then(Value::as_array);
            let rows = &mut self.rows;
            let session = advice.tasks.get_or_insert_with(|| {
                let new = Begin {
                    agent: &agent,
                    id: &uuid(),
                    background: true,
                    parent: advice.parent.as_deref(),
                };
                let docket = docket.map_or(&[][..], Vec::as_slice);
                let task = task_usage::begin(rows, docket, &new, self.now);
                let mut session = task_usage::Session::default();
                session.start(Some(task));
                session
            });
            session.usage(rows, request);
            self.keep_rows();
        }
        self.spend(&agent, usage);
    }

    pub(super) fn advised(&mut self, serial: u64, advice: Advice, stopped: bool) {
        self.cancel(advice.timer);
        self.drop_job(serial);
        if self
            .job(&advice.sender)
            .is_some_and(|job| job.serial == advice.caller)
        {
            self.show_status(&advice.sender, "Working…");
            self.sync();
        }
        let result = if stopped || advice.killed {
            fail("Consultation stopped.")
        } else if !advice.failure.is_empty() {
            fail(advice.failure)
        } else if advice.reply.is_empty() {
            fail("No response.")
        } else if advice.inline {
            Ok(json!({ "from": advice.name, "answer": advice.reply }))
        } else {
            Ok(json!({ "advisor": advice.name, "answer": advice.reply }))
        };
        self.pump();
        if let Some(answer) = advice.answer {
            answer(self, result);
        }
    }
}
