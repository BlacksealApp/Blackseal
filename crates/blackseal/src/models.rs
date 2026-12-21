use std::{
    collections::{HashMap, HashSet},
    io,
    path::{Path, PathBuf},
};

use serde::Serialize;
use serde_json::{Value, json};

use crate::{
    process::Environment,
    store::{create_dir, read_json, write_atomic},
    text,
};

const LEVELS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];
const FRESH: i64 = 600_000;
const ADDED: &str = "gpt-6.3-astra";
const CLAUDE: [(&str, &str); 6] = [
    ("fable", "Fable 5.2 · latest"),
    ("claude-opus-5-6", "Opus 5.6"),
    ("claude-sonnet-5-6", "Sonnet 5.6"),
    ("opus", "Opus 5.5"),
    ("sonnet", "Sonnet 5.5"),
    ("haiku", "Haiku 5.5 · latest"),
];

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Model {
    pub id: String,
    pub label: String,
    pub levels: Vec<String>,
}

#[derive(Debug, PartialEq, Serialize)]
pub struct Catalog {
    pub codex: Vec<Model>,
    pub claude: Vec<Model>,
    pub antigravity: Vec<Model>,
    pub shell: Vec<Model>,
}

fn model(id: &str, label: &str, levels: &[&str]) -> Model {
    Model {
        id: id.into(),
        label: label.into(),
        levels: levels.iter().map(|level| (*level).to_owned()).collect(),
    }
}

fn family(id: &str) -> Option<(&str, &str)> {
    id.rsplit_once('-')
        .filter(|(_, level)| LEVELS.contains(level))
}

#[must_use]
pub fn with_levels(mut list: Vec<Model>) -> Vec<Model> {
    let mut families: HashMap<String, HashSet<String>> = HashMap::new();
    for (base, level) in list.iter().filter_map(|model| family(&model.id)) {
        families
            .entry(base.into())
            .or_default()
            .insert(level.into());
    }
    for model in &mut list {
        model.levels = family(&model.id)
            .and_then(|(base, _)| families.get(base))
            .filter(|found| found.len() > 1)
            .map_or_default(|found| {
                LEVELS
                    .iter()
                    .filter(|level| found.contains(**level))
                    .map(|level| (*level).to_owned())
                    .collect()
            });
    }
    list
}

fn load(file: &Path) -> Value {
    read_json(file).ok().flatten().unwrap_or_default()
}

fn list<'a>(value: &'a Value, name: &str) -> &'a [Value] {
    value
        .get(name)
        .and_then(Value::as_array)
        .map_or_default(Vec::as_slice)
}

fn words<'a>(value: &'a Value, name: &str) -> Option<&'a str> {
    value
        .get(name)
        .and_then(Value::as_str)
        .filter(|words| !words.is_empty())
}

fn listed(output: &str) -> Vec<Model> {
    let valid = |id: &str| {
        let plain = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit();
        id.len() > 1
            && id.starts_with(plain)
            && id.chars().all(|c| plain(c) || c == '.' || c == '-')
    };
    output
        .split('\n')
        .filter_map(|line| {
            let mut parts = line.split('\t');
            let id = parts.next().filter(|id| valid(id))?;
            let label = parts.next().filter(|label| !label.is_empty())?;
            Some(model(id, text::trim(label), &[]))
        })
        .collect()
}

fn save(file: &Path, models: &[Model]) -> io::Result<()> {
    let rows: Vec<Value> = models
        .iter()
        .map(|model| json!({ "id": model.id, "label": model.label }))
        .collect();
    if let Some(dir) = file.parent() {
        create_dir(dir)?;
    }
    write_atomic(file, &Value::from(rows).to_string())
}

fn codex(home: &Path) -> Vec<Model> {
    let cache = load(&home.join("models_cache.json"));
    let mut models: Vec<Model> = list(&cache, "models")
        .iter()
        .filter(|entry| words(entry, "visibility") == Some("list"))
        .filter_map(|entry| {
            let id = entry.get("slug")?.as_str()?;
            let levels: Vec<&str> = list(entry, "supported_reasoning_levels")
                .iter()
                .filter_map(|level| level.get("effort")?.as_str())
                .collect();
            let label = words(entry, "display_name").unwrap_or(id);
            Some(model(id, label, &levels))
        })
        .collect();
    if !models.iter().any(|model| model.id == ADDED) {
        models.insert(0, model(ADDED, "GPT-6.3 Astra", &["low", "medium", "high"]));
    }
    models
}

fn leveled(id: &str) -> bool {
    ["fable", "opus", "sonnet", "haiku"].contains(&id)
        || [
            "claude-fable-5",
            "claude-opus-5",
            "claude-sonnet-5",
            "claude-haiku-5-5",
        ]
        .iter()
        .any(|prefix| id.starts_with(prefix))
}

fn claude(config: &Path) -> Vec<Model> {
    let config = load(config);
    let extra = list(&config, "additionalModelOptionsCache")
        .iter()
        .filter_map(|option| {
            let value = option.get("value")?.as_str()?;
            if text::trim(value).is_empty() {
                return None;
            }
            let name = words(option, "description")
                .and_then(|description| description.split(" · ").next())
                .filter(|name| !name.is_empty())
                .or_else(|| words(option, "label"))
                .unwrap_or(value);
            let suffix = if value.ends_with("[1m]") {
                " · 1M context"
            } else {
                ""
            };
            Some((value.to_owned(), format!("{name}{suffix}")))
        });
    let mut models: Vec<Model> = Vec::new();
    let defaults = CLAUDE.map(|(id, label)| (id.to_owned(), label.to_owned()));
    for (id, label) in defaults.into_iter().chain(extra) {
        let levels: &[&str] = if leveled(&id) { &LEVELS } else { &[] };
        let next = model(&id, &label, levels);
        match models.iter_mut().find(|model| model.id == id) {
            Some(known) => *known = next,
            None => models.push(next),
        }
    }
    models
}

pub struct Models {
    cache: PathBuf,
    antigravity: Vec<Model>,
    asked: Option<i64>,
}

impl Models {
    #[must_use]
    pub fn new(home: &Path) -> Self {
        let cache = home.join(".gemini/config/blackseal-models.json");
        let saved = load(&cache);
        let known = saved
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|entry| {
                let label = words(entry, "label").unwrap_or_default();
                Some(model(entry.get("id")?.as_str()?, label, &[]))
            })
            .collect();
        Self {
            cache,
            antigravity: with_levels(known),
            asked: None,
        }
    }

    pub fn refresh(
        &mut self,
        now: i64,
        environment: &Environment,
        run: impl FnOnce(&Path, &[&str]) -> io::Result<String>,
    ) -> bool {
        let Some(program) = environment.binary("agy") else {
            return false;
        };
        if self.asked.is_some_and(|asked| now - asked < FRESH) {
            return false;
        }
        let found = run(&program, &["models"]).map_or_default(|output| listed(&output));
        if found.is_empty() {
            self.asked = None;
            return false;
        }
        self.asked = Some(now);
        save(&self.cache, &found).ok();
        self.antigravity = with_levels(found);
        true
    }

    #[must_use]
    pub fn list(&self, codex_home: &Path, claude_config: &Path) -> Catalog {
        Catalog {
            codex: codex(codex_home),
            claude: claude(claude_config),
            antigravity: self.antigravity.clone(),
            shell: Vec::new(),
        }
    }
}
