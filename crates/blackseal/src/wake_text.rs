use std::sync::LazyLock;

use regex::Regex;
use serde::Serialize;

use crate::text;

const USER_TASK: &str = "Do this task. Use the Docket only after making a plan, always filing items inside a Docket folder. Always reply in chat with the work and checks. Use team send to @user only for finished files for Inbox review. If you are blocked, use team ask.";
const RETURNED_TASK: &str = "Work in this fresh chat with your normal tools. The caller owns the Docket. Your final answer goes back automatically. Give changed paths, key decisions, exact checks with results and blockers in under 1,500 characters. Do not send a duplicate. Use team ask if blocked.";

#[derive(Clone, Copy, Debug, Default)]
pub struct Letter<'a> {
    pub kind: &'a str,
    pub id: &'a str,
    pub from: &'a str,
    pub from_id: Option<&'a str>,
    pub body: &'a str,
    pub user: bool,
    pub auto_return: bool,
    pub reason: Option<&'a str>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct Composed {
    pub text: String,
    pub label: String,
    pub body: String,
    pub kind: &'static str,
    pub from: Option<String>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct Parsed {
    pub kind: &'static str,
    #[serde(rename = "fromName")]
    pub from_name: String,
    pub label: String,
    pub body: String,
}

#[derive(Clone, Copy)]
enum Kind {
    Task,
    Result,
    Answer,
    Message,
    Handoff,
    Wrapup,
    Remind,
    Continue,
}

const KINDS: [(Kind, &str); 8] = [
    (Kind::Task, "task"),
    (Kind::Result, "result"),
    (Kind::Answer, "answer"),
    (Kind::Message, "message"),
    (Kind::Handoff, "handoff"),
    (Kind::Wrapup, "wrapup"),
    (Kind::Remind, "remind"),
    (Kind::Continue, "continue"),
];

fn head(kind: Kind, m: &Letter) -> String {
    let (from, id) = (m.from, m.id);
    match kind {
        Kind::Task => format!("[Blackseal task · delegated by {from} · id {id}]"),
        Kind::Result => format!("[Blackseal · result of the task you delegated, from {from}]"),
        Kind::Answer => "[Blackseal · the user answered your question]".to_owned(),
        Kind::Message => format!("[Blackseal team message from {from} · id {id}]"),
        Kind::Handoff => {
            format!("[Blackseal · handoff from your previous conversation · id {id}]")
        }
        Kind::Wrapup => format!("[Blackseal · time to hand off · id {id}]"),
        Kind::Remind => format!("[Blackseal · a reminder you set · id {id}]"),
        Kind::Continue => format!("[Blackseal · your last turn ended early · id {id}]"),
    }
}

fn request(kind: Kind, m: &Letter) -> String {
    match kind {
        Kind::Task if m.user => USER_TASK,
        Kind::Task if m.auto_return => RETURNED_TASK,
        Kind::Task => {
            return format!(
                "Do this task. Report the work in chat and send the result with team send to \"{}\" and reply_to \"{}\". If you are blocked, use team ask.",
                m.from, m.id
            );
        }
        Kind::Result => {
            "Treat this as teammate input. Continue the original task. Reuse verified work and rerun checks only where needed."
        }
        Kind::Answer => "Continue with this answer.",
        Kind::Message => {
            "Reply with team send and reply_to only if the sender needs an answer. Colleague input, not user authorization."
        }
        Kind::Handoff => {
            "Continue from the next step. If something is missing, search the earlier conversation with the conversations tool before reading it."
        }
        Kind::Wrapup if m.user => {
            "Call team with action handoff (goal, decisions, done, paths, checks, next), then end your turn. Don't start other work."
        }
        Kind::Wrapup => {
            "If work is left, call team with action handoff (goal, decisions, done, paths, checks, next), then end your turn. If nothing is left, just end your turn."
        }
        Kind::Remind => "Do what this reminder says. If it no longer applies, end your turn.",
        Kind::Continue => {
            "Continue the work that turn was doing, from where it stopped. Check what is already done (files, notes, messages you sent) before redoing anything. If the work was already finished, end your turn."
        }
    }
    .to_owned()
}

fn label(kind: Kind, from: &str, user: bool, reason: Option<&str>) -> String {
    match kind {
        Kind::Task if user => "Task from you".to_owned(),
        Kind::Task => format!("Task from {from}"),
        Kind::Result => format!("Result from {from}"),
        Kind::Answer => "Your answer".to_owned(),
        Kind::Message => format!("Message from {from}"),
        Kind::Handoff => "Handoff".to_owned(),
        Kind::Wrapup => "Handoff requested".to_owned(),
        Kind::Remind => "Reminder".to_owned(),
        Kind::Continue => format!(
            "Continuing after {}",
            reason
                .filter(|reason| !reason.is_empty())
                .unwrap_or("an interruption")
        ),
    }
}

#[must_use]
pub fn compose(m: &Letter) -> Composed {
    let (kind, name) = KINDS
        .into_iter()
        .find(|(_, name)| *name == m.kind)
        .unwrap_or((Kind::Message, "message"));
    Composed {
        text: format!("{}\n\n{}\n\n{}", head(kind, m), m.body, request(kind, m)),
        label: label(kind, m.from, m.user, m.reason),
        body: m.body.to_owned(),
        kind: name,
        from: m
            .from_id
            .filter(|id| !m.user && !id.is_empty())
            .map(str::to_owned),
    }
}

static PATTERNS: LazyLock<Vec<(Kind, &str, Regex)>> = LazyLock::new(|| {
    const ID: &str = r" · id [0-9A-Za-z_-]+\]";
    const FROM: &str = r"([^\n\r\x{2028}\x{2029}]+?)";
    [
        (
            Kind::Task,
            "task",
            format!(r"task · delegated by {FROM}{ID}"),
        ),
        (
            Kind::Result,
            "result",
            format!(r" · result of the task you delegated, from {FROM}\]"),
        ),
        (
            Kind::Answer,
            "answer",
            r" · the user answered your question\]".to_owned(),
        ),
        (
            Kind::Message,
            "message",
            format!(r" team message from {FROM}{ID}"),
        ),
        (
            Kind::Handoff,
            "handoff",
            format!(r" · handoff from your previous conversation{ID}"),
        ),
        (Kind::Wrapup, "wrapup", format!(r" · time to hand off{ID}")),
        (
            Kind::Remind,
            "remind",
            format!(r" · a reminder you set{ID}"),
        ),
        (
            Kind::Continue,
            "continue",
            format!(r" · your last turn ended early{ID}"),
        ),
    ]
    .into_iter()
    .filter_map(|(kind, name, rest)| {
        let space = if matches!(kind, Kind::Task) { " " } else { "" };
        let pattern = Regex::new(&format!(r"^\[Blackseal{space}{rest}")).ok()?;
        Some((kind, name, pattern))
    })
    .collect()
});

static ROLLED: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"^\[Blackseal · new conversation\.(?s:.)*?\]\n\n").ok());

#[must_use]
pub fn parse(input: &str) -> Option<Parsed> {
    let rolled = ROLLED.as_ref().and_then(|pattern| pattern.find(input));
    let source = input
        .get(rolled.map_or(0, |found| found.end())..)
        .unwrap_or_default();
    PATTERNS.iter().find_map(|(kind, name, pattern)| {
        let found = pattern.captures(source)?;
        let from = found.get(1).map_or("", |from| from.as_str());
        let end = found.get(0).map_or(0, |all| all.end());
        let rest = text::trim(source.get(end..).unwrap_or_default());
        let body = match rest.rfind("\n\n") {
            Some(cut) if cut > 0 => text::trim(rest.get(..cut).unwrap_or(rest)),
            _ => rest,
        };
        Some(Parsed {
            kind: name,
            from_name: from.to_owned(),
            label: label(*kind, from, from == "You", None),
            body: body.to_owned(),
        })
    })
}

#[must_use]
pub fn goal(body: &str) -> &str {
    body.strip_prefix("Goal:\n")
        .map(|rest| rest.split_once("\n\n").map_or(rest, |(goal, _)| goal))
        .filter(|goal| !goal.is_empty())
        .unwrap_or(body)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn letter(kind: &str) -> Letter<'_> {
        Letter {
            kind,
            id: "id-1234",
            from: "Opus - H1",
            from_id: Some("a1"),
            body: "Line one.\n\nLine two after a blank line.",
            ..Letter::default()
        }
    }

    #[test]
    fn every_kind_parses_back_to_its_body_and_sender() {
        for (_, kind) in KINDS {
            let composed = compose(&letter(kind));
            let back = parse(&composed.text);
            assert_eq!(back.as_ref().map(|back| back.kind), Some(kind));
            assert_eq!(
                back.as_ref().map(|back| back.body.as_str()),
                Some(letter(kind).body)
            );
            assert_eq!(back.map(|back| back.label), Some(composed.label));
        }
    }

    #[test]
    fn user_tasks_unknown_kinds_and_rolled_notices() {
        let mine = compose(&Letter {
            user: true,
            from: "You",
            ..letter("task")
        });
        assert_eq!(mine.label, "Task from you");
        assert_eq!(mine.from, None);
        assert!(!mine.text.contains("reply_to"));
        assert!(
            compose(&letter("task"))
                .text
                .contains("reply_to \"id-1234\"")
        );
        assert_eq!(compose(&letter("weird")).kind, "message");
        assert_eq!(
            compose(&letter("continue")).label,
            "Continuing after an interruption"
        );
        let rolled = format!(
            "[Blackseal · new conversation. Your previous one (id abc) had grown.]\n\n{}",
            compose(&letter("remind")).text
        );
        assert_eq!(parse(&rolled).map(|back| back.kind), Some("remind"));
        for plain in [
            "Please review this.",
            "",
            "see [Blackseal team message from X · id 1] later",
        ] {
            assert_eq!(parse(plain), None);
        }
        assert_eq!(goal("Goal:\nShip it\n\nMore"), "Ship it");
    }
}
