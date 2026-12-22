use std::collections::BTreeMap;

pub(super) struct Turn {
    pub serial: u64,
    pub at: i64,
    pub wake: Option<String>,
    pub steered: Vec<String>,
    pub error: Option<String>,
    pub text: String,
    pub task: Option<String>,
}

pub(super) struct Session {
    pub serial: u64,
    pub record: String,
    pub turn: Option<Turn>,
    pub user_stopped: bool,
}

#[derive(Default)]
pub(super) struct Chats {
    pub sessions: BTreeMap<String, Session>,
}

impl Chats {
    pub(super) fn turn(&self, agent: &str) -> Option<&Turn> {
        self.sessions.get(agent)?.turn.as_ref()
    }

    pub(super) fn turn_mut(&mut self, agent: &str) -> Option<&mut Turn> {
        self.sessions.get_mut(agent)?.turn.as_mut()
    }
}
