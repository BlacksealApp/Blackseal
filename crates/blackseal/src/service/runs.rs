use std::path::Path;

use serde_json::Value;

use super::{Answer, Desk, Outcome, fail, text};
use crate::{
    launch::{Request, Run, Tools, title},
    replay::Dirs,
};

pub(super) struct Wanted {
    pub agent: String,
    pub cwd: String,
    pub terminal: bool,
}

impl Desk {
    pub(super) fn dirs(&self) -> Dirs {
        Dirs {
            claude: self.claude_home(),
            codex: self.codex_home(),
            antigravity: Some(self.data.join("chats").join("antigravity")),
        }
    }

    pub(super) fn run_for(&mut self, wanted: Wanted, then: Answer<Run>) {
        let server = match self.agent(&wanted.agent) {
            Ok(pane) => self.launcher.model_server(pane),
            Err(fault) => return then(self, Err(fault)),
        };
        match server {
            None => self.run_with_tools(wanted, then),
            Some(server) => self.work(
                move || server.ensure(),
                move |desk, up| match up {
                    Ok(()) => desk.run_with_tools(wanted, then),
                    Err(error) => then(desk, Err(error.into())),
                },
            ),
        }
    }

    pub(super) fn learn_tools(&self) {
        let used = self
            .panes()
            .iter()
            .any(|pane| text(pane, "provider") == "antigravity");
        if !used {
            return;
        }
        if let Tools::Probe(probe) = self.launcher.antigravity_tools() {
            self.work(move || probe.run(), |_, _| {});
        }
    }

    fn run_with_tools(&mut self, wanted: Wanted, then: Answer<Run>) {
        let antigravity = match self.agent(&wanted.agent) {
            Ok(pane) => text(pane, "provider") == "antigravity",
            Err(fault) => return then(self, Err(fault)),
        };
        let tools = if antigravity {
            self.launcher.antigravity_tools()
        } else {
            Tools::Missing
        };
        match tools {
            Tools::Probe(probe) => self.work(
                move || probe.run(),
                move |desk, tools| {
                    let run = desk.run_now(&wanted, tools.as_deref());
                    then(desk, run);
                },
            ),
            Tools::Known(tools) => {
                let run = self.run_now(&wanted, Some(&tools));
                then(self, run);
            }
            Tools::Missing => {
                let run = self.run_now(&wanted, None);
                then(self, run);
            }
        }
    }

    fn run_now(&mut self, wanted: &Wanted, tools: Option<&[String]>) -> Outcome<Run> {
        if self.over {
            return fail("Blackseal is closing.");
        }
        let pane: Value = self.agent(&wanted.agent)?.clone();
        let models = if text(&pane, "provider") == "antigravity" {
            self.antigravity_models()
        } else {
            Vec::new()
        };
        Ok(self.launcher.prepare(&Request {
            state: &self.store.state,
            pane: &pane,
            cwd: Path::new(&wanted.cwd),
            terminal: wanted.terminal,
            title: &title(&pane, ""),
            tools,
            models: &models,
            secrets: &self.secrets,
        })?)
    }
}
