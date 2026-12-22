use std::{path::Path, time::Duration};

use serde_json::{Value, json};

use super::{Answer, Desk, Job, Kind, Outcome, chatty, fail, runs::Wanted, text, tools};
use crate::{
    chat::Provider,
    clock::Timer,
    launch::{Run, title},
    limits::coerced,
    process::Program,
    replay::live_session,
    terminals::{FIRST_LOOK, FRAME, LOOK, Screen, Terminal, name_codex_thread},
    workspace,
};

const LSOF: &str = "/usr/sbin/lsof";

pub(super) struct Shown {
    pub conversation: Option<String>,
    serial: u64,
    screen: Screen,
    terminal: Option<Terminal>,
    run: Option<Run>,
    frame: Option<Timer>,
    look: Option<Timer>,
}

fn cells(value: Option<&Value>) -> u16 {
    let wanted = coerced(value).unwrap_or_default().trunc();
    if wanted == 0.0 || wanted.is_nan() {
        return 0;
    }
    format!("{:.0}", wanted.clamp(2.0, 500.0))
        .parse()
        .unwrap_or_default()
}

impl Desk {
    fn free_for_terminal(&self, id: &str) -> Outcome<&Value> {
        let pane = self.agent(id)?;
        match self.job(id).map(Job::advisor) {
            Some(true) => fail(format!(
                "{} is giving a second opinion. Try again in a moment.",
                text(pane, "name")
            )),
            Some(false) => fail(format!("{} is already running.", text(pane, "name"))),
            None => Ok(pane),
        }
    }

    pub(super) fn start_terminal(
        &mut self,
        id: &str,
        size: (Option<&Value>, Option<&Value>),
        answer: Answer,
    ) {
        let cwd = self
            .free_for_terminal(id)
            .and_then(|pane| Ok(workspace::working_directory(&self.store.state, pane)?));
        let cwd = match cwd {
            Ok(cwd) => cwd,
            Err(fault) => return answer(self, Err(fault)),
        };
        let size = (cells(size.0), cells(size.1));
        let agent = id.to_owned();
        let wanted = Wanted {
            agent: agent.clone(),
            cwd: cwd.clone(),
            terminal: true,
        };
        self.run_for(
            wanted,
            Box::new(move |desk, run| {
                let done = run.and_then(|run| desk.open_terminal(&agent, cwd, size, run));
                answer(desk, done.map(|()| Value::Null));
            }),
        );
    }

    fn open_terminal(&mut self, id: &str, cwd: String, size: (u16, u16), run: Run) -> Outcome<()> {
        let pane = self.free_for_terminal(id)?;
        let (provider, watched) = (text(pane, "provider").to_owned(), chatty(pane));
        let serial = self.next();
        let mut env = run.env.clone();
        env.insert("TERM".into(), "xterm-256color".into());
        env.insert("PWD".into(), cwd.clone().into());
        let (output, exit) = (self.inbox.clone(), self.inbox.clone());
        let (from, of) = (id.to_owned(), id.to_owned());
        let terminal = Terminal::start(
            Program {
                exe: &run.exe,
                args: &run.args,
                cwd: Path::new(&cwd),
                env: &env,
            },
            size.0,
            size.1,
            move |chunk| {
                let from = from.clone();
                output
                    .send(Box::new(move |desk| {
                        desk.terminal_said(&from, serial, &chunk);
                    }))
                    .ok();
            },
            move |code| {
                exit.send(Box::new(move |desk| desk.terminal_ended(&of, serial, code)))
                    .ok();
            },
        )?;
        self.jobs.push(Job {
            agent: id.to_owned(),
            serial,
            key: run.key.clone(),
            cwd,
            env: run.env.clone(),
            provider,
            started_at: self.now,
            life: terminal.life.clone(),
            search: tools::Searches::default(),
            kind: Kind::Terminal,
        });
        self.forget_terminal(id);
        self.screens.insert(
            id.to_owned(),
            Shown {
                conversation: None,
                serial,
                screen: Screen::started(),
                terminal: Some(terminal),
                run: Some(run),
                frame: None,
                look: None,
            },
        );
        if watched {
            self.look_after(id, serial, FIRST_LOOK);
        }
        self.sync();
        Ok(())
    }

    fn shown(&mut self, id: &str, serial: u64) -> Option<&mut Shown> {
        self.screens
            .get_mut(id)
            .filter(|shown| shown.serial == serial)
    }

    fn terminal_said(&mut self, id: &str, serial: u64, chunk: &str) {
        let first = self
            .shown(id, serial)
            .is_some_and(|shown| shown.screen.receive(chunk));
        if !first {
            return;
        }
        let agent = id.to_owned();
        let timer = self.after(FRAME, move |desk| desk.show_frame(&agent, serial));
        if let Some(shown) = self.shown(id, serial) {
            shown.frame = Some(timer);
        }
    }

    fn show_frame(&mut self, id: &str, serial: u64) {
        let Some(shown) = self.shown(id, serial) else {
            return;
        };
        shown.frame = None;
        let frame = shown.screen.frame();
        self.emit("output", &json!({ "agent": id, "chunk": frame.chunk }));
        if frame.asking_changed {
            self.sync();
        }
    }

    fn terminal_ended(&mut self, id: &str, serial: u64, code: i32) {
        if let Some(shown) = self.shown(id, serial) {
            shown.screen.ended();
            shown.terminal = None;
            shown.run = None;
            let look = shown.look.take();
            self.cancel(look);
        }
        if self.drop_job(serial).is_none() {
            return;
        }
        self.release_control(id);
        let ended = if code == 0 { "done" } else { "stopped" };
        let last = json!({ "at": self.now, "ended": ended });
        if let Some(pane) = self.agent_mut(id) {
            pane.insert("last".into(), last);
        }
        self.emit("exit", &json!({ "agent": id, "exitCode": code }));
        self.save();
        self.sync();
        self.pump();
    }

    fn look_after(&mut self, id: &str, serial: u64, wait: Duration) {
        let agent = id.to_owned();
        let timer = self.after(wait, move |desk| desk.look_for_session(agent, serial));
        if let Some(shown) = self.shown(id, serial) {
            shown.look = Some(timer);
        }
    }

    fn look_for_session(&mut self, id: String, serial: u64) {
        let Some(job) = self.job(&id).filter(|job| job.serial == serial) else {
            return;
        };
        let provider = match job.provider.as_str() {
            "claude" => Provider::Claude,
            "codex" => Provider::Codex,
            _ => return,
        };
        let Some(pid) = job.life.pid() else {
            return;
        };
        let dirs = self.dirs();
        self.work(
            move || live_session(provider, pid, &dirs, Path::new(LSOF)),
            move |desk, session| {
                desk.found_session(&id, serial, session);
                desk.look_after(&id, serial, LOOK);
            },
        );
    }

    fn found_session(&mut self, id: &str, serial: u64, session: Option<String>) {
        let Some(session) = session else { return };
        let Some(job) = self.job(id).filter(|job| job.serial == serial) else {
            return;
        };
        let (cwd, codex) = (job.cwd.clone(), job.provider == "codex");
        let Some(shown) = self.shown(id, serial) else {
            return;
        };
        if shown.conversation.as_ref() == Some(&session) {
            return;
        }
        shown.conversation = Some(session.clone());
        self.own_session(id, &session, &cwd);
        let Some(exe) = self.env.binary("codex").filter(|_| codex) else {
            return;
        };
        let (env, version) = (self.env.cli(), self.version.clone());
        let name = self.found(id).map_or_default(|pane| title(pane, ""));
        self.work(
            move || name_codex_thread(&exe, &env, &version, &session, &name),
            |_, _| {},
        );
    }

    pub(super) fn attach_terminal(&self, id: &str) -> Value {
        let shown = self.screens.get(id).map(|shown| shown.screen.attach());
        json!({
            "text": shown.as_ref().map_or("", |shown| shown.text),
            "running": shown.as_ref().is_some_and(|shown| shown.running),
        })
    }

    pub(super) fn terminal_asking(&self, id: &str) -> bool {
        self.screens
            .get(id)
            .is_some_and(|shown| shown.screen.asking())
    }

    pub(super) fn terminal_session(&self, id: &str) -> Option<&str> {
        self.screens.get(id)?.conversation.as_deref()
    }

    fn typing(&self, id: &str) -> Option<&Terminal> {
        let serial = self.job(id)?.serial;
        self.screens
            .get(id)
            .filter(|shown| shown.serial == serial)?
            .terminal
            .as_ref()
    }

    pub(super) fn write_terminal(&self, id: &str, text: &str) {
        if let Some(terminal) = self.typing(id) {
            let _ = terminal.write(text);
        }
    }

    pub(super) fn resize_terminal(&self, id: &str, size: (Option<&Value>, Option<&Value>)) {
        if let Some(terminal) = self.typing(id) {
            terminal.resize(cells(size.0), cells(size.1));
        }
    }

    pub(super) fn forget_terminal(&mut self, id: &str) {
        if let Some(shown) = self.screens.remove(id) {
            self.cancel(shown.frame);
            self.cancel(shown.look);
        }
    }
}
