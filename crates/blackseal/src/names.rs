use std::{collections::HashMap, fs, path::Path};

use regex::Regex;
use serde::Serialize;
use serde_json::{Map, Value};

use crate::{
    limits::spread,
    store::{read_json, truthy},
    text,
};

#[derive(Debug, Default, PartialEq, Serialize)]
pub struct Setting {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(rename = "perModel", skip_serializing_if = "Option::is_none")]
    pub per_model: Option<Map<String, Value>>,
}

#[derive(Debug, Default, PartialEq, Serialize)]
pub struct Defaults {
    pub codex: Setting,
    pub claude: Setting,
}

#[derive(Debug, Default, PartialEq, Serialize)]
pub struct Run {
    pub model: String,
    pub effort: String,
}

#[must_use]
pub fn defaults(codex_home: &Path, claude_dir: &Path) -> Defaults {
    let mut out = Defaults::default();
    if let Some(top) = fs::read(codex_home.join("config.toml"))
        .ok()
        .and_then(|bytes| toml::from_str::<toml::Table>(&String::from_utf8_lossy(&bytes)).ok())
    {
        let read = |key| {
            top.get(key)
                .and_then(toml::Value::as_str)
                .map(str::to_owned)
        };
        out.codex.model = read("model");
        out.codex.effort = read("model_reasoning_effort");
    }
    if let Ok(Some(settings)) = read_json(&claude_dir.join("settings.json")) {
        let read = |key| settings.get(key).and_then(Value::as_str).map(str::to_owned);
        out.claude.model = read("model");
        out.claude.effort = read("effortLevel");
        out.claude.per_model = settings
            .get("modelSettings")
            .filter(|per| per.is_object() || per.is_array())
            .map(|per| {
                spread(Some(per))
                    .into_iter()
                    .filter_map(|(name, set)| {
                        let effort = set.get("effortLevel")?.as_str()?;
                        Some((name.to_lowercase(), effort.into()))
                    })
                    .collect()
            });
    }
    out
}

fn capital(word: &str) -> String {
    let mut chars = word.chars();
    match chars.next() {
        Some(first) if first.len_utf16() == 1 => first.to_uppercase().chain(chars).collect(),
        _ => word.into(),
    }
}

fn bare(model: &str) -> String {
    let cut = model
        .len()
        .checked_sub(4)
        .and_then(|at| model.split_at_checked(at))
        .filter(|(_, end)| end.eq_ignore_ascii_case("[1m]"));
    cut.map_or(model, |(start, _)| start).to_lowercase()
}

#[must_use]
pub fn model_word(model: &str, provider: &str) -> String {
    let id = bare(model);
    if id.is_empty() {
        return match provider {
            "codex" => "Codex",
            "claude" => "Claude",
            "gemini" | "antigravity" => "Gemini",
            "openrouter" => "OpenRouter",
            "local" => "Local",
            _ => "Shell",
        }
        .into();
    }
    if let Some(claude) = id
        .split('-')
        .find(|part| ["fable", "opus", "sonnet", "haiku"].contains(part))
    {
        return capital(claude);
    }
    let word = id
        .split(['-', '_', '/', ':'])
        .rfind(|word| {
            word.contains(|c: char| c.is_ascii_lowercase()) && !["gpt", "claude"].contains(word)
        })
        .unwrap_or(&id);
    capital(word)
}

#[must_use]
pub fn level_letter(effort: &str) -> String {
    match effort {
        "minimal" => "N",
        "low" => "L",
        "medium" => "M",
        "high" => "H",
        "xhigh" => "X",
        "max" => "Mx",
        "ultra" => "U",
        "persistent" => "P",
        other => {
            return capital(
                other
                    .get(..other.chars().next().map_or(0, char::len_utf8))
                    .unwrap_or_default(),
            );
        }
    }
    .into()
}

fn words<'a>(pane: &'a Value, name: &str) -> &'a str {
    pane.get(name).and_then(Value::as_str).unwrap_or_default()
}

fn plain(pane: &Value) -> bool {
    ["shell", "command"].contains(&words(pane, "provider"))
}

fn run(pane: &Value, fallback: &Defaults) -> Run {
    if plain(pane) {
        return Run::default();
    }
    let provider = words(pane, "provider");
    let setting = match provider {
        _ if truthy(pane.get("endpoint")) => None,
        "codex" => Some(&fallback.codex),
        "claude" => Some(&fallback.claude),
        _ => None,
    };
    let own = Some(words(pane, "model")).filter(|model| !model.is_empty());
    let model = own
        .or_else(|| setting?.model.as_deref())
        .unwrap_or_default();
    let mut effort = words(pane, "effort");
    if effort.is_empty()
        && let Some(per) = setting.and_then(|setting| setting.per_model.as_ref())
    {
        let word = model_word(model, provider).to_lowercase();
        let named = |value: Option<&'_ Value>| value.and_then(Value::as_str).map(str::to_owned);
        let found = named(per.get(&bare(model)))
            .filter(|found| !found.is_empty())
            .or_else(|| {
                let family = per
                    .iter()
                    .find(|(name, _)| name.split(['-', '_']).any(|part| part == word));
                named(family.map(|(_, value)| value))
            })
            .unwrap_or_default();
        if !found.is_empty() {
            return Run {
                model: model.into(),
                effort: found,
            };
        }
    }
    if effort.is_empty() {
        effort = setting
            .and_then(|setting| setting.effort.as_deref())
            .unwrap_or_default();
    }
    Run {
        model: model.into(),
        effort: effort.into(),
    }
}

#[must_use]
pub fn effective(panes: &[Value], fallback: &Defaults) -> Vec<Run> {
    panes.iter().map(|pane| run(pane, fallback)).collect()
}

fn display_name(pane: &Value, run: &Run) -> String {
    match words(pane, "provider") {
        "shell" => "Shell".into(),
        "command" => {
            let command = Some(words(pane, "command"))
                .filter(|command| !command.is_empty())
                .unwrap_or("command");
            let program = text::trim(command)
                .split(text::space)
                .next()
                .unwrap_or_default()
                .trim_end_matches('/');
            capital(program.rsplit('/').next().unwrap_or_default())
        }
        provider => {
            let kind = pane
                .get("endpoint")
                .map(|endpoint| words(endpoint, "kind"))
                .filter(|kind| !kind.is_empty());
            model_word(&run.model, kind.unwrap_or(provider))
        }
    }
}

#[must_use]
pub fn names(panes: &[Value], fallback: &Defaults) -> Vec<String> {
    let runs = effective(panes, fallback);
    let words: Vec<String> = panes
        .iter()
        .zip(&runs)
        .map(|(pane, run)| display_name(pane, run))
        .collect();
    let mut total: HashMap<&str, usize> = HashMap::new();
    for word in &words {
        *total.entry(word).or_default() += 1;
    }
    let mut seen: HashMap<&str, usize> = HashMap::new();
    panes
        .iter()
        .zip(&runs)
        .zip(&words)
        .map(|((pane, run), word)| {
            let number = if total.get(word.as_str()).is_some_and(|total| *total > 1) {
                let count = seen.entry(word).or_default();
                *count += 1;
                count.to_string()
            } else {
                String::new()
            };
            let level = if plain(pane) {
                String::new()
            } else {
                level_letter(&run.effort)
            };
            if !level.is_empty() {
                format!("{word} - {level}{number}")
            } else if number.is_empty() {
                word.clone()
            } else {
                format!("{word} {number}")
            }
        })
        .collect()
}

fn gemini(model: &str) -> Option<String> {
    if model == "gemini-pro-orchestrator" {
        return Some("Orchestrator".into());
    }
    if let Some(name) = model.strip_prefix("gemini-pro-orchestrator-")
        && !name.is_empty()
        && name.chars().all(|c| c.is_ascii_lowercase())
    {
        return Some(format!("Orchestrator {}", capital(name)));
    }
    let pattern = Regex::new(r"^gemini-(?:[0-9]+(?:\.[0-9]+)?-)?([a-z]+)(?:-([a-z]+))?").ok()?;
    let found = pattern.captures(model)?;
    let level = match found.get(2).map(|level| level.as_str()) {
        Some("low") => " L",
        Some("medium") => " M",
        Some("high") => " H",
        Some("xhigh") => " XH",
        Some("max") => " Max",
        _ => "",
    };
    Some(capital(found.get(1)?.as_str()) + level)
}

#[must_use]
pub fn label(pane: &Value, run: &Run) -> String {
    if truthy(pane.get("endpoint")) && !run.model.is_empty() {
        let name = run.model.rsplit('/').next().unwrap_or_default();
        return text::cut(name, 28).into();
    }
    let model = words(pane, "model");
    if words(pane, "provider") == "antigravity" && !model.starts_with("claude-") {
        let model = Some(model)
            .filter(|model| !model.is_empty())
            .unwrap_or("gemini-4-neon-high");
        return gemini(model).unwrap_or_else(|| "Gemini".into());
    }
    let level = level_letter(&run.effort);
    let name = display_name(pane, run);
    if level.is_empty() {
        name
    } else {
        format!("{name} {level}")
    }
}

pub fn apply(panes: &mut [Value], fallback: &Defaults) -> bool {
    let next = names(panes, fallback);
    let mut changed = false;
    for (pane, name) in panes.iter_mut().zip(next) {
        if let Value::Object(pane) = pane
            && pane.get("name").and_then(Value::as_str) != Some(name.as_str())
        {
            pane.insert("name".into(), name.into());
            changed = true;
        }
    }
    changed
}
