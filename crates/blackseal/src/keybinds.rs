use std::{collections::HashSet, fmt::Write, io};

use serde::Serialize;
use serde_json::{Map, Value};

use crate::text;

const WINDOWS: bool = cfg!(windows);
const LONGEST: usize = 48;

#[derive(Debug, Serialize)]
pub struct Shortcut {
    pub id: &'static str,
    pub label: &'static str,
    pub hint: &'static str,
    pub default: &'static str,
    pub scope: &'static str,
}

const fn shortcut(
    scope: &'static str,
    id: &'static str,
    default: &'static str,
    label: &'static str,
    hint: &'static str,
) -> Shortcut {
    Shortcut {
        id,
        label,
        hint,
        default,
        scope,
    }
}

const SIDEBAR: &str = if WINDOWS { "Cmd+Alt+S" } else { "Cmd+Ctrl+S" };

#[rustfmt::skip]
static ALL: [Shortcut; 20] = [
    shortcut("app", "usage", "Cmd+U", "Usage", "Quotas, token history, and OpenRouter budget"),
    shortcut("app", "commands", "Cmd+K", "Search and commands", "Find agents, notes and actions"),
    shortcut("app", "mail", "Cmd+I", "Inbox", "Open finished work and questions"),
    shortcut("app", "brain", "Cmd+B", "Notes", "Open shared notes"),
    shortcut("app", "settings", "Cmd+,", "Settings", "Open Blackseal settings"),
    shortcut("app", "grid", "Cmd+G", "Workspace", "Show all open agent panels"),
    shortcut("app", "home", "Cmd+0", "Home", "Go to Home"),
    shortcut("app", "newAgent", "Cmd+Shift+N", "New agent", "Create an agent"),
    shortcut("app", "newNote", "Cmd+Alt+N", "New note", "Create a shared note"),
    shortcut("app", "sidebar", SIDEBAR, "Show or hide sidebar", "Toggle the sidebar"),
    shortcut("chat", "newChat", "Cmd+N", "New conversation", "Start fresh with the open agent"),
    shortcut("chat", "chats", "Cmd+J", "Conversation history", "Open past conversations with the open agent"),
    shortcut("chat", "jump", "Cmd+Alt+ArrowDown", "Jump to latest", "Scroll to the newest message"),
    shortcut("chat", "stop", "Cmd+.", "Stop reply", "Stop the open agent's current reply"),
    shortcut("chat", "terminal", "Cmd+T", "Show or hide terminal", "Switch between the conversation and its terminal"),
    shortcut("chat", "inspector", "Cmd+Shift+I", "Agent info", "Show or hide details for the open agent"),
    shortcut("pane", "dictate", "Cmd+Shift+D", "Dictate", "Start or stop voice dictation"),
    shortcut("composer", "attach", "Cmd+O", "Add files", "Attach files to the message"),
    shortcut("composer", "plan", "Cmd+Shift+P", "Plan first", "Toggle planning before changes"),
    shortcut("composer", "fastMode", "Alt+F", "Fast mode", "Toggle fast mode in the chat composer"),
];

const MODIFIERS: [&str; 4] = ["Cmd", "Ctrl", "Alt", "Shift"];

#[rustfmt::skip]
const RESERVED: [&str; 48] = [
    "Cmd+Q", "Cmd+W", "Cmd+H", "Cmd+M", "Cmd+Alt+H", "Cmd+Alt+M", "Cmd+Shift+Q", "Cmd+Ctrl+Q",
    "Cmd+C", "Cmd+V", "Cmd+X", "Cmd+A", "Cmd+Z", "Cmd+Shift+Z",
    "Cmd+Tab", "Cmd+Shift+Tab", "Cmd+Space", "Cmd+Alt+Space", "Ctrl+Space", "Cmd+Ctrl+Space",
    "Cmd+`", "Cmd+Shift+`", "Cmd+Ctrl+F", "Cmd+Alt+D",
    "Cmd+Shift+3", "Cmd+Shift+4", "Cmd+Shift+5", "Cmd+Shift+6",
    "Cmd+-", "Cmd+=", "Cmd+Shift+=", "Cmd+Alt+0", "Cmd+Alt+Q", "Cmd+Alt+Shift+V",
    "Cmd+R", "Cmd+Shift+R", "Cmd+Alt+I", "Cmd+Alt+J", "Cmd+Alt+C",
    "Cmd+1", "Cmd+2", "Cmd+3", "Cmd+4", "Cmd+5", "Cmd+6", "Cmd+7", "Cmd+8", "Cmd+9",
];

fn refuse<T>(message: impl Into<String>) -> io::Result<T> {
    Err(io::Error::other(message.into()))
}

pub fn shortcuts() -> impl Iterator<Item = &'static Shortcut> {
    ALL.iter().filter(|one| !WINDOWS || one.id != "dictate")
}

fn modifier(part: &str) -> Option<&'static str> {
    Some(match part {
        "ctrl" | "control" => "Ctrl",
        "alt" | "option" | "opt" => "Alt",
        "shift" => "Shift",
        "cmd" | "command" | "meta" | "super" => "Cmd",
        _ => return None,
    })
}

fn function_key(part: &str) -> Option<u8> {
    let digits = part.strip_prefix(['f', 'F'])?;
    let plain = matches!(digits.len(), 1 | 2) && digits.bytes().all(|byte| byte.is_ascii_digit());
    digits.parse().ok().filter(|_| plain)
}

fn key(part: &str) -> Option<String> {
    if let [byte] = part.as_bytes() {
        let up = char::from(byte.to_ascii_uppercase());
        return (up.is_ascii_alphanumeric() || ",./;'[]\\-=`".contains(up)).then(|| up.into());
    }
    if let Some(number) = function_key(part) {
        return (1..=12).contains(&number).then(|| format!("F{number}"));
    }
    let named = match part.to_lowercase().as_str() {
        "space" => "Space",
        "tab" => "Tab",
        "enter" | "return" => "Enter",
        "arrowup" | "up" => "ArrowUp",
        "arrowdown" | "down" => "ArrowDown",
        "arrowleft" | "left" => "ArrowLeft",
        "arrowright" | "right" => "ArrowRight",
        "comma" => ",",
        "period" => ".",
        "slash" => "/",
        "semicolon" => ";",
        "quote" => "'",
        "bracketleft" => "[",
        "bracketright" => "]",
        "backslash" => "\\",
        "minus" => "-",
        "equal" => "=",
        "backquote" => "`",
        _ => return None,
    };
    Some(named.into())
}

pub fn normalize(combo: Option<&Value>) -> io::Result<String> {
    let combo = match combo {
        None | Some(Value::Null) => return Ok(String::new()),
        Some(Value::String(combo)) if text::units(combo) <= LONGEST => combo,
        Some(_) => return refuse("Invalid keyboard shortcut."),
    };
    let parts: Vec<&str> = combo
        .split('+')
        .map(text::trim)
        .filter(|part| !part.is_empty())
        .collect();
    if parts.is_empty() {
        return Ok(String::new());
    }
    let mut held = HashSet::new();
    let mut chosen = None;
    for part in parts {
        if let Some(name) = modifier(&part.to_lowercase()) {
            held.insert(name);
        } else if chosen.is_some() {
            return refuse("Use one key with optional modifiers.");
        } else if let Some(key) = key(part) {
            chosen = Some(key);
        } else {
            return refuse(format!("Unsupported key: {part}"));
        }
    }
    let Some(key) = chosen else {
        return refuse("Include a key with the modifier.");
    };
    if function_key(&key).is_none() && !["Cmd", "Ctrl", "Alt"].iter().any(|m| held.contains(m)) {
        return refuse(if WINDOWS {
            "Include Ctrl or Alt in the shortcut."
        } else {
            "Include ⌘, ⌃, or ⌥ in the shortcut."
        });
    }
    let mut out = String::new();
    for name in MODIFIERS.into_iter().filter(|name| held.contains(name)) {
        out += name;
        out.push('+');
    }
    out += &key;
    if RESERVED.contains(&out.as_str()) {
        let system = if WINDOWS { "Windows" } else { "macOS" };
        return refuse(format!(
            "{} is reserved by {system} or Blackseal.",
            format(&out)
        ));
    }
    Ok(out)
}

#[must_use]
pub fn format(combo: &str) -> String {
    if combo.is_empty() {
        return "Unset".into();
    }
    let mut out = String::new();
    for part in combo.split('+') {
        let shown = match (WINDOWS, part) {
            (true, "Cmd") => "Ctrl",
            (true, "Ctrl") => "Win",
            (false, "Ctrl") => "⌃",
            (false, "Alt") => "⌥",
            (false, "Shift") => "⇧",
            (false, "Cmd") => "⌘",
            (false, "Tab") => "⇥",
            (false, "Enter") => "↩",
            (false, "ArrowUp") => "↑",
            (false, "ArrowDown") => "↓",
            (false, "ArrowLeft") => "←",
            (false, "ArrowRight") => "→",
            _ => part,
        };
        let gap = if WINDOWS && !out.is_empty() { "+" } else { "" };
        write!(out, "{gap}{shown}").ok();
    }
    out
}

fn allowed(id: &str, combo: &str) -> bool {
    id == "settings" || combo != "Cmd+,"
}

#[must_use]
pub fn resolve(overrides: Option<&Value>) -> Map<String, Value> {
    let overrides = overrides.and_then(Value::as_object);
    let mut out: Map<String, Value> = shortcuts()
        .map(|one| (one.id.to_owned(), one.default.into()))
        .collect();
    let mut chosen = HashSet::new();
    let mut taken = HashSet::new();
    for one in shortcuts() {
        let Some(Ok(combo)) = overrides
            .and_then(|overrides| overrides.get(one.id))
            .map(|raw| normalize(Some(raw)))
        else {
            continue;
        };
        if !combo.is_empty() && (taken.contains(&combo) || !allowed(one.id, &combo)) {
            continue;
        }
        out.insert(one.id.into(), combo.clone().into());
        chosen.insert(one.id);
        taken.insert(combo);
    }
    for one in shortcuts() {
        if !chosen.contains(one.id) && taken.contains(one.default) {
            out.insert(one.id.into(), "".into());
        }
    }
    out
}

pub fn set(
    overrides: Option<&Value>,
    id: &str,
    combo: Option<&Value>,
) -> io::Result<Map<String, Value>> {
    let Some(this) = shortcuts().find(|one| one.id == id) else {
        return refuse("Unknown shortcut action.");
    };
    let combo = normalize(combo)?;
    if !combo.is_empty() {
        if !allowed(id, &combo) {
            return refuse(format!("{} is reserved for Settings.", format(&combo)));
        }
        let current = resolve(overrides);
        let holds = |other: &str| current.get(other).and_then(Value::as_str) == Some(&combo);
        if let Some(other) = shortcuts().find(|one| one.id != id && holds(one.id)) {
            return refuse(format!(
                "{} is already used by {}.",
                format(&combo),
                other.label
            ));
        }
    }
    let mut next = overrides
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    if combo == this.default {
        next.shift_remove(id);
    } else {
        next.insert(id.into(), combo.into());
    }
    Ok(next)
}

pub fn reset(overrides: Option<&Value>, id: Option<&str>) -> io::Result<Map<String, Value>> {
    let Some(id) = id.filter(|id| !id.is_empty()) else {
        return Ok(Map::new());
    };
    let Some(this) = shortcuts().find(|one| one.id == id) else {
        return refuse("Unknown shortcut action.");
    };
    set(overrides, id, Some(&this.default.into()))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::testing::{Outcome, Random, recorded};

    const PARTS: [&str; 26] = [
        "Cmd",
        "cmd",
        " Ctrl ",
        "alt",
        "Shift",
        "option",
        "K",
        "k",
        "J",
        ",",
        "comma",
        "F5",
        "f12",
        "F13",
        "Space",
        "up",
        "Enter",
        "",
        "é",
        "Q",
        "1",
        "\\",
        "return",
        "constructor",
        "Digit1",
        "u",
    ];

    fn combo(random: &mut Random) -> Value {
        match random.below(12) {
            0 => Value::Null,
            1 => json!(7),
            2 => "x".repeat(49).into(),
            3 | 4 => shortcuts()
                .nth(random.below(18))
                .map_or("", |one| one.default)
                .into(),
            _ => {
                let parts: Vec<_> = (0..=random.below(3)).map(|_| random.pick(&PARTS)).collect();
                parts.join("+").into()
            }
        }
    }

    #[test]
    fn shortcuts_match_the_javascript() -> Outcome {
        let mut random = Random(41);
        let ids: Vec<_> = shortcuts()
            .map(|one| one.id)
            .chain(["constructor", "none"])
            .collect();
        let cases: Vec<Value> = (0..1500)
            .map(|_| {
                let overrides: Map<String, Value> = (0..random.below(5))
                    .map(|_| (random.pick(&ids).to_owned(), combo(&mut random)))
                    .collect();
                json!([overrides, random.pick(&ids), combo(&mut random)])
            })
            .collect();
        let expected = recorded("shortcuts_match_the_javascript", 
            "keybinds.cjs",
            "const attempt = f => { try { return f(); } catch (e) { return e.message; } };
             return [lib.DEFS, input.map(([o, id, combo]) => [
               lib.resolve(o), attempt(() => lib.set(o, id, combo)), attempt(() => lib.reset(o, id))])];",
            &cases.clone().into(),
        )?;
        let shown = |result: io::Result<Map<String, Value>>| match result {
            Ok(map) => Value::from(map),
            Err(error) => error.to_string().into(),
        };
        let mine: Vec<Value> = cases
            .iter()
            .map(|case| {
                let id = case.get(1).and_then(Value::as_str).unwrap_or_default();
                json!([
                    resolve(case.get(0)),
                    shown(set(case.get(0), id, case.get(2))),
                    shown(reset(case.get(0), Some(id))),
                ])
            })
            .collect();
        assert_eq!(json!([shortcuts().collect::<Vec<_>>(), mine]), expected);
        Ok(())
    }
}
