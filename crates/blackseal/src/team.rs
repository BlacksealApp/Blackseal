use std::fmt;

use serde_json::{Map, Value};

use crate::{agents, pick::tier, store::truthy};

const MAX_DEPTH: u32 = 2;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Refusal {
    Solo,
    Level {
        target: String,
        theirs: u8,
        mine: u8,
    },
    Depth,
}

#[must_use]
pub fn level(tier: u8) -> &'static str {
    match tier {
        3 => "top",
        2 => "mid",
        _ => "bottom",
    }
}

impl fmt::Display for Refusal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Solo => f.write_str(
                "You work solo: the user set you not to assign tasks. Do this yourself or ask the user.",
            ),
            Self::Level { target, theirs, mine } => write!(
                f,
                "{target} is {} level and you are {}. Delegating to the same level or above needs permission in the agent’s settings. Send a message instead, or ask the user.",
                level(*theirs),
                level(*mine)
            ),
            Self::Depth => f.write_str("Delegation goes two levels deep at most. Do this yourself."),
        }
    }
}

impl std::error::Error for Refusal {}

#[must_use]
pub fn may_delegate(state: &Map<String, Value>, from: &str, to: &str) -> bool {
    let Some(giver) = agents::find(state, from) else {
        return false;
    };
    let mine = tier(giver);
    let theirs = tier(agents::find(state, to).unwrap_or(&Value::Null));
    let assign = giver
        .get("assign")
        .filter(|assign| truthy(Some(assign)))
        .map(|assign| assign.as_str().unwrap_or_default());
    if assign == Some("solo") {
        return false;
    }
    if theirs < mine {
        return true;
    }
    let allowed = |setting: &str| state.get(setting) == Some(&Value::Bool(true));
    if theirs == mine {
        assign.map_or_else(|| allowed("delegateSame"), |assign| assign != "below")
    } else {
        assign.map_or_else(|| allowed("delegateUp"), |assign| assign == "any")
    }
}

pub fn check_delegation(
    state: &Map<String, Value>,
    sender: &str,
    to: &str,
    depth: u32,
) -> Result<(), Refusal> {
    let me = agents::find(state, sender).unwrap_or(&Value::Null);
    let target = agents::find(state, to).unwrap_or(&Value::Null);
    if me.get("assign").and_then(Value::as_str) == Some("solo") {
        return Err(Refusal::Solo);
    }
    if !may_delegate(state, sender, to) {
        return Err(Refusal::Level {
            target: target
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            theirs: tier(target),
            mine: tier(me),
        });
    }
    if depth > MAX_DEPTH {
        return Err(Refusal::Depth);
    }
    Ok(())
}
