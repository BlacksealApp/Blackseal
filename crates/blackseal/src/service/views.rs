use std::{
    collections::{HashMap, HashSet},
    fs,
    path::Path,
    process::Command,
    time::Duration,
};

use serde_json::{Map, Value, json};

use super::{Desk, Kind, text, workspace};
use crate::{
    agents,
    clock::Timer,
    keybinds,
    models::Models,
    names::{self, Defaults, Run},
    pick,
    process::{Life, Program},
    providers::{Places, discover},
    store::truthy,
    text::cut,
    transcript::Transcript,
    worktree::capture,
};

const SYNC: Duration = Duration::from_millis(30);
const PULSE: Duration = Duration::from_millis(150);
const MODELS_TIMEOUT: Duration = Duration::from_secs(30);
const MODELS_FRESH: i64 = 10 * 60_000;

pub(super) struct Sent {
    views: HashMap<String, String>,
    mail: HashMap<String, String>,
    shown: HashMap<String, Value>,
    pulses: HashSet<String>,
    syncing: Option<Timer>,
    models: Models,
    models_asked: Option<i64>,
    awake: Option<Life>,
}

impl Sent {
    pub(super) fn new(home: &Path) -> Self {
        Self {
            views: HashMap::new(),
            mail: HashMap::new(),
            shown: HashMap::new(),
            pulses: HashSet::new(),
            syncing: None,
            models: Models::new(home),
            models_asked: None,
            awake: None,
        }
    }

    fn changed_views(&mut self, all: Map<String, Value>) -> Map<String, Value> {
        all.into_iter()
            .filter(|(key, value)| {
                let text = value.to_string();
                if self.views.get(key) == Some(&text) {
                    return false;
                }
                self.views.insert(key.clone(), text);
                true
            })
            .collect()
    }

    fn changed_mail(&mut self, mail: &[Value]) -> Option<Value> {
        let mut set = Vec::new();
        let mut present = HashSet::new();
        for letter in mail {
            let id = text(letter, "id");
            present.insert(id);
            let written = letter.to_string();
            if self.mail.get(id) != Some(&written) {
                self.mail.insert(id.to_owned(), written);
                set.push(letter);
            }
        }
        let drop: Vec<String> = self
            .mail
            .extract_if(|id, _| !present.contains(id.as_str()))
            .map(|(id, _)| id)
            .collect();
        (!set.is_empty() || !drop.is_empty()).then(|| json!({ "set": set, "drop": drop }))
    }
}

fn verb(tool: &str) -> &str {
    match tool {
        "Bash" => "Running",
        "Read" | "WebFetch" => "Reading",
        "Write" => "Writing",
        "Edit" | "MultiEdit" => "Editing",
        "Grep" | "Search" => "Searching for",
        "Glob" => "Looking for",
        "List" => "Looking in",
        "WebSearch" => "Searching the web for",
        "Agent" | "Task" => "Handing off",
        other => other,
    }
}

fn activity(transcript: &Transcript) -> String {
    let field = |item: &Map<String, Value>, name: &str| {
        item.get(name)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned()
    };
    let running = transcript
        .items
        .iter()
        .rfind(|item| field(item, "kind") == "tool" && field(item, "status") == "running");
    if let Some(tool) = running {
        let name = field(tool, "name");
        let line = format!("{} {}", verb(&name), field(tool, "label"));
        return cut(crate::text::trim(&line), 120).to_owned();
    }
    if let Some(status) = transcript
        .status
        .as_ref()
        .and_then(Value::as_str)
        .filter(|status| !status.is_empty())
    {
        return status.to_owned();
    }
    let writing = transcript
        .items
        .last()
        .is_some_and(|last| field(last, "kind") == "text" && truthy(last.get("streaming")));
    if writing {
        "Writing a reply".into()
    } else {
        "Thinking".into()
    }
}

fn or_null(value: Option<&Value>) -> Value {
    value
        .filter(|value| truthy(Some(value)))
        .cloned()
        .unwrap_or_default()
}

fn is_transport_http(config: &Value) -> &'static str {
    if truthy(config.get("url")) {
        "HTTP"
    } else {
        "stdio"
    }
}

impl Desk {
    pub(super) fn presence(&self, pane: &Value) -> Value {
        let id = text(pane, "id");
        let job = self.job(id);
        let transcript = self.transcript_of(id);
        let last = pane.get("last");
        let since = transcript
            .map(|transcript| &transcript.started_at)
            .filter(|at| truthy(Some(at)))
            .cloned()
            .or_else(|| job.map(|job| job.started_at.into()))
            .or_else(|| last?.get("at").cloned())
            .unwrap_or_default();
        let shown = |status: &str, activity: String| json!({ "status": status, "activity": activity, "since": since });
        if let Some(ask) = transcript.and_then(|transcript| transcript.asks.first()) {
            return shown("needs-you", format!("Asking to use {}", text(ask, "tool")));
        }
        if self.terminal_asking(id) {
            return shown("needs-you", "Waiting for an answer in the terminal".into());
        }
        if text(pane, "provider") == "bot" {
            let status = match text(pane, "botStatus") {
                "working" => "working",
                "idle" => "idle",
                _ => "stopped",
            };
            let note = text(pane, "botNote");
            let activity = if !note.is_empty() {
                note.to_owned()
            } else if status == "idle" {
                "Connected".to_owned()
            } else {
                "Waiting for daemon".to_owned()
            };
            return json!({
                "status": status,
                "activity": activity,
                "since": pane.get("botSeenAt"),
            });
        }
        if job.is_some_and(super::Job::advisor) {
            return shown("working", "Giving a second opinion".into());
        }
        let question = self.store.mail.iter().find(|letter| {
            text(letter, "kind") == "question"
                && text(letter, "fromId") == id
                && !truthy(letter.get("answer"))
        });
        if let Some(question) =
            question.filter(|question| job.is_none() || truthy(question.get("blocking")))
        {
            return json!({
                "status": "needs-you",
                "activity": format!("Asking: {}", cut(text(question, "body"), 100)),
                "since": question.get("at"),
            });
        }
        if let Some(job) = job {
            let doing = match job.kind {
                Kind::Terminal => "Terminal open".into(),
                _ => transcript.map_or_else(|| "Working".into(), activity),
            };
            return shown("working", doing);
        }
        let ended = last.map_or("", |last| text(last, "ended"));
        if ended == "error" || ended == "stopped" {
            return shown("stopped", "Stopped before finishing".into());
        }
        shown("idle", String::new())
    }

    pub(super) fn pulse(&mut self, id: &str) {
        if !self.views.pulses.insert(id.to_owned()) {
            return;
        }
        let id = id.to_owned();
        self.after(PULSE, move |desk| {
            desk.views.pulses.remove(&id);
            let Some(now) = desk.found(&id).map(|pane| desk.presence(pane)) else {
                return;
            };
            if desk.views.shown.get(&id) == Some(&now) {
                return;
            }
            let mut event = Map::from_iter([("agent".to_owned(), Value::from(id.clone()))]);
            if let Value::Object(fields) = &now {
                event.extend(fields.clone());
            }
            desk.views.shown.insert(id, now);
            desk.views.views.remove("live");
            desk.emit("live", &event.into());
        });
    }

    fn agent_view(&self, pane: &Value, run: &Run) -> Value {
        let id = text(pane, "id");
        let job = self.job(id);
        let usage = self
            .transcript_of(id)
            .map(|transcript| &transcript.usage)
            .filter(|usage| truthy(Some(usage)));
        json!({
            "id": id,
            "name": pane.get("name"),
            "roles": pane.get("roles"),
            "provider": pane.get("provider"),
            "endpoint": or_null(pane.get("endpoint")),
            "command": text(pane, "command"),
            "model": pane.get("model"),
            "effort": text(pane, "effort"),
            "runs": run,
            "label": names::label(pane, run),
            "tier": pick::tier(pane),
            "tierSet": truthy(pane.get("tier")),
            "assign": or_null(pane.get("assign")),
            "maxSubagents": or_null(pane.get("maxSubagents")),
            "subagents": pane.get("subagents").filter(|v| v.is_array()).cloned().unwrap_or_else(|| json!([])),
            "accessGrants": pane.get("accessGrants").filter(|v| v.is_array()).cloned().unwrap_or_else(|| json!([])),
            "activeChildren": self.active_children(id),
            "resumes": self.resumes(Some(pane)),
            "enabled": pane.get("enabled"),
            "ownFolder": or_null(pane.get("cwd")),
            "folder": workspace::folder(&self.store.state, pane),
            "worktree": or_null(pane.get("worktree")),
            "look": or_null(pane.get("look")),
            "last": or_null(pane.get("last")),
            "usedAt": pane.get("usedAt").filter(|at| truthy(Some(at))).cloned().unwrap_or_else(|| 0.into()),
            "running": job.is_some(),
            "terminal": job.is_some_and(|job| matches!(job.kind, Kind::Terminal)),
            "chatty": super::chatty(pane),
            "bot": (text(pane, "provider") == "bot").then(|| json!({
                "status": text(pane, "botStatus"),
                "note": text(pane, "botNote"),
                "seenAt": pane.get("botSeenAt").cloned().unwrap_or(Value::Null),
            })),
            "plan": self.planning(id),
            "handoffs": pane.get("handoffs").and_then(Value::as_u64).unwrap_or_default(),
            "lastHandoffAt": or_null(pane.get("lastHandoffAt")),
            "context": usage.map(|usage| json!({ "used": usage.get("used"), "window": usage.get("window") })),
        })
    }

    fn active_children(&self, parent: &str) -> Vec<Value> {
        let mut list: Vec<Value> = self
            .store
            .mail
            .iter()
            .filter(|letter| {
                text(letter, "kind") == "task"
                    && text(letter, "fromId") == parent
                    && !truthy(letter.get("answered"))
            })
            .filter_map(|letter| {
                let child_id = text(letter, "toId");
                if child_id.is_empty() {
                    return None;
                }
                let child_pane = self.found(child_id)?;
                let running = self.job(child_id).is_some();
                let ask_in_chat = self
                    .transcript_of(child_id)
                    .is_some_and(|transcript| !transcript.asks.is_empty());
                let needs = ask_in_chat || self.terminal_asking(child_id);
                let status = if needs {
                    "needs-you"
                } else if running {
                    "working"
                } else {
                    "queued"
                };
                let body = text(letter, "body");
                let snippet: String = body.lines().next().unwrap_or_default().chars().take(100).collect();
                let worktree = child_pane.get("worktree").filter(|wt| truthy(Some(wt)));
                let branch = worktree
                    .and_then(|wt| wt.get("branch"))
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let auto_wt = worktree
                    .and_then(|wt| wt.get("auto"))
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let started_at = letter
                    .get("at")
                    .and_then(Value::as_f64)
                    .unwrap_or_default();
                Some(json!({
                    "id": child_id,
                    "source": "blackseal",
                    "mailId": text(letter, "id"),
                    "name": text(child_pane, "name"),
                    "task": snippet,
                    "status": status,
                    "startedAt": started_at,
                    "branch": branch,
                    "autoWorktree": auto_wt,
                }))
            })
            .collect();
        if let Some(session) = self.chats.sessions.get(parent) {
            for child in &session.native_children {
                let status = match child.status {
                    crate::chat::Status::Running => "working",
                    crate::chat::Status::Done => "done",
                    crate::chat::Status::Error => "error",
                };
                let mut item = json!({
                    "id": child.id,
                    "source": child.source,
                    "name": child.name,
                    "task": child.task,
                    "step": child.step,
                    "status": status,
                    "startedAt": child.started_at,
                    "branch": "",
                    "autoWorktree": false,
                });
                if let Some(map) = item.as_object_mut() {
                    if let Some(model) = &child.model {
                        map.insert("model".into(), json!(model));
                    }
                    if let Some(output) = &child.output {
                        map.insert("output".into(), json!(output));
                    }
                    if !child.log.is_empty() {
                        map.insert("log".into(), json!(child.log));
                    }
                }
                list.push(item);
            }
        }
        list
    }

    fn locations(&self) -> Vec<Value> {
        let library = self.env.home.join("Library");
        let mut found = vec![(
            "iCloud Drive".to_owned(),
            library.join("Mobile Documents/com~apple~CloudDocs"),
        )];
        if let Ok(clouds) = fs::read_dir(library.join("CloudStorage")) {
            let mut clouds: Vec<_> = clouds
                .flatten()
                .map(|cloud| {
                    (
                        cloud.file_name().to_string_lossy().into_owned(),
                        cloud.path(),
                    )
                })
                .filter(|(name, _)| !name.starts_with('.'))
                .collect();
            clouds.sort();
            found.append(&mut clouds);
        }
        found
            .into_iter()
            .filter(|(_, dir)| dir.exists())
            .map(|(name, dir)| json!({ "name": name, "path": dir.to_string_lossy() }))
            .collect()
    }

    pub(super) fn defaults(&self) -> Defaults {
        names::defaults(&self.codex_home(), &self.claude_home())
    }

    pub(super) fn reload_models(&mut self, home: &Path) {
        self.views.models = Models::new(home);
        self.views.models_asked = None;
    }

    pub(super) fn antigravity_models(&mut self) -> Vec<String> {
        let (codex, claude) = (self.codex_home(), self.claude_home());
        let listed = self.views.models.list(&codex, &claude).antigravity;
        listed.into_iter().map(|model| model.id).collect()
    }

    fn refresh_models(&mut self) {
        if self
            .views
            .models_asked
            .is_some_and(|asked| self.now - asked < MODELS_FRESH)
        {
            return;
        }
        let Some(exe) = self.env.binary("agy") else {
            return;
        };
        self.views.models_asked = Some(self.now);
        let env = self.env.cli();
        self.work(
            move || {
                let mut command = Command::new(exe);
                command.arg("models").env_clear().envs(env);
                capture(&mut command, Some(MODELS_TIMEOUT))
                    .ok()
                    .filter(|output| output.problem("agy models").is_none())
                    .map(|output| String::from_utf8_lossy(&output.stdout).into_owned())
            },
            |desk, output| {
                let env = desk.env.clone();
                let changed = output.is_some_and(|output| {
                    desk.views.models.refresh(desk.now, &env, |_, _| Ok(output))
                });
                if changed {
                    desk.sync();
                } else {
                    desk.views.models_asked = None;
                }
            },
        );
    }

    fn tools_view(&self) -> Value {
        let has = |name| self.env.binary(name).is_some();
        let servers: Vec<Value> = self
            .list("servers")
            .iter()
            .map(|server| {
                let kept = ["name", "source", "kind", "original"]
                    .into_iter()
                    .filter_map(|name| Some((name.to_owned(), server.get(name)?.clone())));
                Value::Object(kept.collect())
            })
            .collect();
        let available: Vec<Value> = discover(&Places::new(&self.env.home, &self.env.cli()))
            .iter()
            .map(|found| {
                json!({
                    "name": found.name,
                    "source": found.source.name(),
                    "kind": is_transport_http(&found.config),
                })
            })
            .collect();
        json!({
            "installed": {
                "claude": has("claude"),
                "codex": has("codex"),
                "antigravity": has("agy"),
                "github": has("gh"),
                "node": has("node"),
            },
            "servers": servers,
            "available": available,
        })
    }

    fn settings_view(&self) -> Value {
        let keys: Map<String, Value> = self
            .state("keys")
            .as_object()
            .into_iter()
            .flat_map(Map::keys)
            .map(|name| (name.clone(), true.into()))
            .collect();
        let tokens = if truthy(self.store.state.get("handoffPercent")) {
            &Value::Null
        } else {
            self.state("handoffTokens")
        };
        let object = |name| match self.state(name) {
            Value::Null => json!({}),
            given => given.clone(),
        };
        let (bot_on, bot_host, bot_port) = self.bot_api_addr();
        let (remote_on, remote_host, remote_port) = self.remote_api_addr();
        let remote_has_token = self
            .store
            .state
            .get("remoteTokenHash")
            .and_then(Value::as_str)
            .is_some_and(|hash| !hash.is_empty());
        json!({
            "usagePilot": self.on("usagePilot"),
            "claudeCodingTools": self.on("claudeCodingTools"),
            "autoWake": self.not_off("autoWake"),
            "resumeAfterReset": self.resumes(None),
            "wakeLimits": self.wake_limits(),
            "handoffPercent": self.handoff_percent(),
            "handoffTokens": tokens,
            "escStops": self.on("escStops"),
            "autoWorktree": self.not_off("autoWorktree"),
            "autoCloseIdleMinutes": self.store.state.get("autoCloseIdleMinutes").and_then(Value::as_i64).unwrap_or(0),
            "autoCloseDelegated": self.on("autoCloseDelegated"),
            "botApiEnabled": bot_on,
            "botApiHost": bot_host,
            "botApiPort": bot_port,
            "botApiRunning": self.bot_api.running(),
            "remoteEnabled": remote_on,
            "remoteHost": remote_host,
            "remotePort": remote_port,
            "remoteRunning": self.remote_api.running(),
            "remoteHasToken": remote_has_token,
            "remoteLanIp": super::mobile::lan_ip(),
            "peer": self.peer_settings_json(),
            "mobile": self.mobile_status(),
            "tailscaleServeUrl": self.setting("tailscaleServeUrl"),
            "tailscaleServePort": or_null(self.store.state.get("tailscaleServePort")),
            "retentionDays": self.store.state.get("retentionDays").and_then(Value::as_i64).unwrap_or(0),
            "consults": self.not_off("consults"),
            "defaultMaxSubagents": or_null(self.store.state.get("defaultMaxSubagents")),
            "delegateSame": self.on("delegateSame"),
            "delegateUp": self.on("delegateUp"),
            "keys": keys,
            "openrouterBudget": or_null(self.store.state.get("openrouterBudget")),
            "keybinds": keybinds::resolve(self.store.state.get("keybinds")),
            "keybindDefs": keybinds::shortcuts().collect::<Vec<_>>(),
            "checks": object("checks"),
        })
    }

    fn timers_view(&self) -> Vec<Value> {
        self.list("timers")
            .iter()
            .map(|timer| {
                let mut shown = Map::new();
                for name in ["id", "kind", "toId", "at", "body", "reason"] {
                    if let Some(value) = timer.get(name) {
                        shown.insert(name.to_owned(), value.clone());
                    }
                }
                shown.insert("reset".into(), self.for_reset(timer).into());
                shown.into()
            })
            .collect()
    }

    fn live(&self) -> Map<String, Value> {
        self.panes()
            .iter()
            .map(|pane| (text(pane, "id").to_owned(), self.presence(pane)))
            .collect()
    }

    fn views(&mut self) -> Map<String, Value> {
        self.refresh_models();
        let panes = self.panes();
        let runs = names::effective(panes, &self.defaults());
        let agents: Vec<Value> = panes
            .iter()
            .zip(&runs)
            .map(|(pane, run)| self.agent_view(pane, run))
            .collect();
        let projects: Vec<&Value> = self
            .list("projects")
            .iter()
            .filter(|dir| dir.as_str().is_some_and(workspace::is_folder))
            .collect();
        let catalog = self
            .views
            .models
            .list(&self.codex_home(), &self.claude_home());
        let either = |name: &str, empty: Value| match self.state(name) {
            Value::Null => empty,
            given => given.clone(),
        };
        let mut build = json!({ "version": self.version });
        if let (Some(stamp), Some(build)) = (&self.stamp, build.as_object_mut()) {
            for name in ["commit", "builtAt"] {
                if let Some(value) = stamp.get(name) {
                    build.insert(name.into(), value.clone());
                }
            }
        }
        let views = json!({
            "agents": agents,
            "live": self.live(),
            "workspace": {
                "folder": self.state("cwd"),
                "organization": self.state("organization"),
                "focusProject": truthy(self.store.state.get("focusProject")),
                "brain": self.state("brainRoot"),
                "projects": projects,
                "locations": self.locations(),
                "home": self.home(),
                "fresh": self.store.fresh && panes.is_empty(),
            },
            "models": catalog,
            "tools": self.tools_view(),
            "roles": agents::roles(Path::new(self.setting("brainRoot"))),
            "docket": either("docket", json!([])),
            "docketFolders": either("docketFolders", json!([])),
            "settings": self.settings_view(),
            "prefs": either("prefs", json!({})),
            "control": self.access(),
            "timers": self.timers_view(),
            "wakeLog": either("wakeLog", json!([])),
            "taskUsage": either("taskUsage", json!([])),
            "spend": either("spend", json!({})),
            "build": build,
        });
        match views {
            Value::Object(views) => views,
            _ => Map::new(),
        }
    }

    pub(super) fn sync(&mut self) {
        if self.views.syncing.is_none() {
            let timer = self.after(SYNC, Self::publish);
            self.views.syncing = Some(timer);
        }
    }

    pub(super) fn publish(&mut self) {
        let timer = self.views.syncing.take();
        self.cancel(timer);
        self.stay_awake();
        let views = self.views();
        let patch = self.views.changed_views(views);
        let mail = self.views.changed_mail(&self.store.mail);
        if let Some(Value::Object(live)) = patch.get("live") {
            self.views.shown = live.clone().into_iter().collect();
        }
        if !patch.is_empty() {
            self.emit("state", &patch.into());
        }
        if let Some(mail) = mail {
            self.emit("mail", &mail);
        }
    }

    pub(super) fn prime(&mut self) {
        let views = self.views();
        self.views.changed_views(views);
        self.views.changed_mail(&self.store.mail);
    }

    pub(super) fn snapshot(&mut self) -> Value {
        let mut all = self.views();
        let shown = |file: Option<&Path>| {
            file.and_then(Path::file_name)
                .map(|name| name.to_string_lossy().into_owned())
        };
        let damage = shown(self.store.mail_damage.as_deref());
        let recovered = self
            .store
            .recovered
            .as_deref()
            .map(|file| file.to_string_lossy().into_owned());
        let brain = workspace::is_folder(self.setting("brainRoot"));
        all.insert("mail".into(), self.store.mail.clone().into());
        all.insert("usage".into(), self.usage_stats());
        all.insert("recovered".into(), recovered.into());
        if damage.is_some() || self.store.mail_missing {
            all.insert("mailDamage".into(), damage.into());
        }
        all.insert("brainMissing".into(), (!brain).into());
        all.into()
    }

    fn stay_awake(&mut self) {
        let wanted = self.state("prefs").get("keepAwake") == Some(&Value::Bool(true))
            && self.jobs.iter().any(|job| job.chat() || job.advisor());
        if !wanted {
            self.let_sleep();
            return;
        }
        if self.views.awake.as_ref().is_some_and(Life::running) {
            return;
        }
        let args = ["-i", "-w", &std::process::id().to_string()].map(str::to_owned);
        let started = crate::process::Child::start(
            Program {
                exe: Path::new("/usr/bin/caffeinate"),
                args: &args,
                cwd: Path::new("/"),
                env: &self.env.cli(),
            },
            |_| {},
            |_| {},
        );
        self.views.awake = started.ok().map(|child| child.life);
    }

    pub(super) fn let_sleep(&mut self) {
        if let Some(life) = self.views.awake.take() {
            let _ = life.terminate();
        }
    }
}
