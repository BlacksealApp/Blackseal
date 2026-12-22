use std::io;

use serde_json::{Value, json};

use super::{Answer, Desk, Outcome, fail, tools::Caller};
use crate::{
    chat::Event,
    openrouter::{Call, Reply},
    transcript::Transcript,
};

pub(super) fn https(_: Call) -> io::Result<Reply> {
    Err(io::Error::other("Not connected yet."))
}

impl Desk {
    pub(super) fn transcript_of(&self, _: &str) -> Option<&Transcript> {
        None
    }

    pub(super) fn planning(&self, _: &str) -> bool {
        false
    }

    pub(super) fn terminal_asking(&self, _: &str) -> bool {
        false
    }

    pub(super) fn resumes(&self, _: Option<&Value>) -> bool {
        false
    }

    pub(super) fn wake_limits(&self) -> Value {
        json!({})
    }

    pub(super) fn handoff_percent(&self) -> Value {
        75.into()
    }

    pub(super) fn for_reset(&self, _: &Value) -> bool {
        false
    }

    pub(super) fn ask(&mut self, _: &str, _: &Value, answer: Answer) {
        answer(self, fail("Open Blackseal on this computer first."));
    }

    pub(super) fn emit(&mut self, _: &str, _: &Value) {}

    pub(super) fn chat_of(&self, _: &str) -> Option<String> {
        None
    }

    pub(super) fn task_of(&self, _: &str) -> Option<String> {
        None
    }

    pub(super) fn show_status(&mut self, _: &str, _: &str) {}

    pub(super) fn show_mail(&mut self, _: &str, _: &Value) {}

    pub(super) fn heard(&mut self, _: &str, _: u64, _: Event) {}

    pub(super) fn chat_exited(&mut self, _: &str, _: u64, _: Option<i32>) {}

    pub(super) fn wake(&mut self, _: &Value) -> Option<String> {
        None
    }

    pub(super) fn schedule(&mut self, _: Value) {}

    pub(super) fn check_inline(&self, _: &Value) -> Outcome<()> {
        Ok(())
    }

    pub(super) fn pump(&mut self) {}

    pub(super) fn conversation(&self, _: &str) -> Option<(String, String)> {
        None
    }

    pub(super) fn idle_caller(&self, _: &str) -> Option<Caller> {
        None
    }

    pub(super) fn handoff(&mut self, _: &str, _: &Value, answer: Answer) {
        answer(self, fail("Not ported yet."));
    }

    pub(super) fn wait_for_result(&mut self, _: u64, result: Value, answer: Answer) {
        answer(self, Ok(result));
    }
}
