use std::{
    fs,
    path::{Path, PathBuf},
    sync::mpsc,
    time::Duration,
};

use jiff::Timestamp;
use serde_json::{Map, Value, json};

use super::{Desk, Outcome, fail, text};
use crate::{
    limits::coerced,
    process::{Child, Env, Program},
    store::truthy,
    text::units,
};

const CODEX_DAYS: i64 = 14;
const DAY: i64 = 86_400_000;
const LARGEST: u64 = 200 << 20;
const SESSIONS_KEPT: usize = 600;
const TERMS: usize = 16;
const NEIGHBORS: Duration = Duration::from_millis(2_500);
const IGNORED: &str = "a an the was were is are did do does what which how why when where who we you i they our my it this that about to in for by on of and or with from should would could can have has had earlier previous prior please";
const GROUPS: [&str; 16] = [
    "decision decisions decide decided choose chose chosen choice pick picked agreed approved settled",
    "reject rejected decline declined avoid skipped ruled",
    "local locally offline device private privacy confidential",
    "remote cloud server hosted external",
    "send sent transmit upload uploaded share shared sharing egress",
    "keep kept retain retained retaining retention store stored storage persist persistence save saved preserve",
    "delete deleted remove removed erase purge",
    "history transcript transcripts conversations conversation chats chat messages",
    "search searching lookup retrieval find locate",
    "repository repositories repo code source codebase",
    "usage spending cost costs billing price",
    "limit limits quota cap budget ceiling",
    "team teammates roster members personnel staff",
    "rollback revert restore undo",
    "enable enabled activate optin",
    "disable disabled deactivate optout",
];

#[derive(Clone)]
pub(super) struct Transcripts {
    pub claude: PathBuf,
    pub codex: PathBuf,
    pub antigravity: PathBuf,
}

pub(super) fn slug(cwd: &str) -> String {
    cwd.chars()
        .flat_map(|c| {
            let plain = c.is_ascii_alphanumeric();
            std::iter::repeat_n(if plain { c } else { '-' }, c.len_utf16())
        })
        .collect()
}

pub(super) fn is_session(id: &str) -> bool {
    (8..=64).contains(&id.len())
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn newest_first(dir: &Path) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .map(|entry| entry.path())
        .collect();
    dirs.sort_by(|one, other| other.cmp(one));
    dirs
}

fn rollout(id: &str, codex: &Path) -> Option<PathBuf> {
    let end = format!("-{id}.jsonl");
    newest_first(&codex.join("sessions"))
        .iter()
        .flat_map(|year| newest_first(year))
        .flat_map(|month| newest_first(&month))
        .find_map(|day| {
            fs::read_dir(day)
                .ok()?
                .flatten()
                .find(|entry| entry.file_name().to_string_lossy().ends_with(&end))
                .map(|entry| entry.path())
        })
}

impl Transcripts {
    pub(super) fn locate(
        &self,
        provider: &str,
        session: &str,
        cwd: &str,
    ) -> Option<(PathBuf, f64)> {
        if !is_session(session) {
            return None;
        }
        let name = format!("{session}.jsonl");
        let file = match provider {
            "claude" => self.claude.join("projects").join(slug(cwd)).join(name),
            "antigravity" => self.antigravity.join(name),
            _ => rollout(session, &self.codex)?,
        };
        let info = fs::metadata(&file).ok()?;
        if info.len() > LARGEST {
            return None;
        }
        let changed = Timestamp::try_from(info.modified().ok()?).ok()?;
        let at = changed.as_nanosecond() / 1_000;
        let at = i64::try_from(at).ok()?;
        Some((file, crate::limits::float(at) / 1_000.0))
    }
}

fn terms(query: &str) -> Vec<String> {
    let query = query.to_lowercase();
    let mut terms: Vec<String> = Vec::new();
    for term in query.split(|c: char| !c.is_alphanumeric()) {
        let known = terms.iter().any(|known| known == term);
        if !term.is_empty() && !known && !IGNORED.split(' ').any(|word| word == term) {
            terms.push(term.to_owned());
        }
    }
    terms.truncate(TERMS);
    terms
}

fn neighbors(base: &Path, query: &str) -> Option<Value> {
    if !cfg!(target_os = "macos") || units(query) > 200 {
        return None;
    }
    let (send, receive) = mpsc::channel();
    let child = Child::start(
        Program {
            exe: &base.join("build/search"),
            args: &[],
            cwd: base,
            env: &Env::new(),
        },
        move |line| {
            send.send(line.to_owned()).ok();
        },
        |_| {},
    )
    .ok()?;
    let _ = child
        .input?
        .send(json!(terms(query)).to_string().into_bytes());
    let line = receive.recv_timeout(NEIGHBORS).ok();
    if line.is_none() {
        let _ = child.life.terminate();
    }
    serde_json::from_str(&line?).ok()
}

type Weights = Vec<(String, f64)>;

fn concepts(query: &str, related: Option<&Value>) -> Vec<Weights> {
    let mut concepts: Vec<(String, Weights)> = Vec::new();
    for term in terms(query) {
        let group = GROUPS
            .iter()
            .find(|group| group.split(' ').any(|word| word == term));
        let key = group.map_or(term.as_str(), |group| {
            group.split(' ').next().unwrap_or_default()
        });
        let place = concepts.iter().position(|(known, _)| known == key);
        let place = place.unwrap_or_else(|| {
            let words = group.map_or(term.as_str(), |group| group).split(' ');
            let weights = words.map(|word| (word.to_owned(), 0.85)).collect();
            concepts.push((key.to_owned(), weights));
            concepts.len() - 1
        });
        let Some((_, weights)) = concepts.get_mut(place) else {
            continue;
        };
        match weights.iter_mut().find(|(word, _)| *word == term) {
            Some((_, weight)) => *weight = 1.0,
            None => weights.push((term.clone(), 1.0)),
        }
        let close = related.and_then(|related| related.get(&term)?.as_array());
        for word in close.into_iter().flatten().filter_map(Value::as_str) {
            if !weights.iter().any(|(known, _)| known == word) {
                weights.push((word.to_owned(), 0.45));
            }
        }
    }
    concepts.into_iter().map(|(_, weights)| weights).collect()
}

pub(super) fn understand(request: &mut Value, base: &Path, query: &str) {
    let related = neighbors(base, query);
    if let Some(ask) = request.get_mut("ask").and_then(Value::as_object_mut) {
        ask.insert("concepts".into(), json!(concepts(query, related.as_ref())));
    }
}

fn whole(value: Option<&Value>) -> Option<i64> {
    let value = value.filter(|value| value.is_number())?;
    value.as_i64().or_else(|| {
        let number = value.as_f64().filter(|number| number.fract() == 0.0)?;
        format!("{number:.0}").parse().ok()
    })
}

fn question(args: &Value, now: i64) -> Outcome {
    let action = text(args, "action");
    match action {
        "list" => Ok(json!({ "action": action })),
        "read" => {
            let id = text(args, "id");
            if !is_session(id) {
                return fail("Pass a conversation id from conversations list.");
            }
            Ok(json!({
                "action": action,
                "id": id,
                "from": whole(args.get("from")),
                "to": whole(args.get("to")),
                "all": args.get("all") == Some(&Value::Bool(true)),
            }))
        }
        "search" => {
            let query = text(args, "query");
            let query = if units(query) <= 200 { query } else { "" };
            let query = query.to_lowercase();
            let words: Vec<&str> = query
                .split(|c: char| c.is_whitespace() || c == '\u{feff}')
                .filter(|word| !word.is_empty())
                .collect();
            if words.is_empty() {
                return fail("Pass the words to search for, up to 200 characters.");
            }
            let days = coerced(args.get("days")).filter(|days| *days > 0.0);
            let since = days.map_or(0, |days| {
                let back = Duration::try_from_secs_f64(days * 86_400.0).unwrap_or(Duration::MAX);
                let back = i64::try_from(back.as_millis()).unwrap_or(i64::MAX);
                now.saturating_sub(back).max(0)
            });
            Ok(json!({
                "action": action,
                "words": words,
                "concepts": null,
                "agent": text(args, "agent").to_lowercase(),
                "since": since,
                "seen": [],
            }))
        }
        _ => fail("Use action list, search or read."),
    }
}

impl Desk {
    pub(super) fn transcripts(&self) -> Transcripts {
        Transcripts {
            claude: self.claude_home(),
            codex: self.codex_home(),
            antigravity: self.data.join("chats").join("antigravity"),
        }
    }

    pub(super) fn search_index(&self) -> PathBuf {
        self.data.join("search-index")
    }

    fn known_folders(&self) -> Vec<String> {
        let mut folders: Vec<String> = Vec::new();
        let mut add = |folder: Option<&str>| {
            if let Some(folder) = folder.filter(|folder| !folder.is_empty())
                && !folders.iter().any(|known| known == folder)
            {
                folders.push(folder.to_owned());
            }
        };
        for name in ["cwd", "organization", "brainRoot"] {
            add(self.state(name).as_str());
        }
        for pane in self.panes() {
            add(self.job(text(pane, "id")).map(|job| job.cwd.as_str()));
            add(pane.get("cwd").and_then(Value::as_str));
            add(pane.pointer("/worktree/path").and_then(Value::as_str));
        }
        for project in self.list("projects") {
            add(project.as_str());
        }
        folders
    }

    pub(super) fn recall(&mut self, agent: &str, args: &Value) -> Outcome {
        let ask = question(args, self.now)?;
        let mut running = Map::new();
        let live: Vec<(String, Value, String, Value)> = self
            .panes()
            .iter()
            .filter_map(|pane| {
                let id = text(pane, "id");
                let (provider, session) = self.conversation(id)?;
                let name = pane.get("name").cloned().unwrap_or_default();
                Some((session, name, id.to_owned(), provider.into()))
            })
            .collect();
        self.edit_map("sessions", |sessions| {
            for (session, name, id, provider) in live {
                let yours = id == agent;
                let known = sessions
                    .entry(session.as_str())
                    .or_insert_with(|| json!({}));
                if !known.is_object() {
                    *known = json!({});
                }
                if let Some(known) = known.as_object_mut() {
                    known.insert("agent".into(), name);
                    known.insert("agentId".into(), id.into());
                    known.insert("provider".into(), provider);
                }
                running.insert(session, yours.into());
            }
            let mut extra = sessions.len().saturating_sub(SESSIONS_KEPT);
            sessions.retain(|_, _| {
                let keep = extra == 0;
                extra = extra.saturating_sub(1);
                keep
            });
        });
        let (mut agents, mut owned) = (Map::new(), Map::new());
        for (id, session) in self.state("sessions").as_object().into_iter().flatten() {
            let pane = self.found(text(session, "agentId"));
            let name = pane
                .and_then(|pane| pane.get("name"))
                .or_else(|| session.get("agent"))
                .filter(|name| truthy(Some(name)));
            if let Some(name) = name {
                agents.insert(id.clone(), name.clone());
            }
            if let Some(cwd) = session.get("cwd").filter(|cwd| truthy(Some(cwd))) {
                owned.insert(id.clone(), cwd.clone());
            }
        }
        let places = self.transcripts();
        let folders = self.known_folders();
        let projects = places.claude.join("projects");
        let claude: Vec<(PathBuf, &String)> = folders
            .iter()
            .map(|folder| (projects.join(slug(folder)), folder))
            .collect();
        let codex: Vec<PathBuf> = (0..CODEX_DAYS)
            .filter_map(|back| Timestamp::from_millisecond(self.now - back * DAY).ok())
            .map(|at| {
                let day = at.to_zoned(self.zone.clone()).strftime("%Y/%m/%d");
                places.codex.join("sessions").join(day.to_string())
            })
            .collect();
        Ok(json!({
            "cache": self.search_index().join("history"),
            "claude": claude,
            "codex": codex,
            "antigravity": places.antigravity,
            "folders": folders,
            "owned": owned,
            "agents": agents,
            "live": running,
            "ask": ask,
        }))
    }
}
