mod access;
mod assign;
mod bots;
mod changes;
mod chats;
mod consult;
mod control;
pub mod daemon;
pub mod worker {
    pub use super::peers::{
        WorkerConfig, WorkerHandle, is_pair_code, normalize_addr, pair_cli, redeem_pair_code,
        run_cli, start_worker, worker_id,
    };
}
mod follows;
mod handoff;
mod health;
mod hub;
mod mobile;
mod notes;
mod ops;
mod peers;
mod pipes;
mod previews;
mod recall;
mod records;
mod remote;
mod runs;
mod tailscale;
mod team;
mod terminals;
mod tools;
mod usage;
mod views;
mod wakes;

use std::{
    borrow::Cow,
    collections::BTreeMap,
    fmt, fs, io,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        mpsc::{Receiver, RecvTimeoutError, Sender},
    },
    thread,
    time::{Duration, Instant},
};

use jiff::{Timestamp, tz::TimeZone};
use serde::Deserialize;
use serde_json::{Map, Value};

use crate::{
    agents,
    brain::Brain,
    clock::{Timer, Timers},
    code_index::CodeIndex,
    files::Previews,
    launch::{Launcher, Paths},
    openrouter,
    process::{Env, Environment, Life},
    secrets::Secrets,
    store::{Store, create_dir, random, read_json},
    task_usage::Row,
    workspace,
};

const PROJECTS_KEPT: usize = 24;
const TOOLS: &str = "desk.sock";

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Fault(pub Cow<'static, str>);

impl fmt::Display for Fault {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str(&self.0)
    }
}

impl From<&'static str> for Fault {
    fn from(text: &'static str) -> Self {
        Self(text.into())
    }
}

impl From<String> for Fault {
    fn from(text: String) -> Self {
        Self(text.into())
    }
}

impl From<io::Error> for Fault {
    fn from(error: io::Error) -> Self {
        Self(error.to_string().into())
    }
}

impl From<openrouter::Error> for Fault {
    fn from(error: openrouter::Error) -> Self {
        Self(error.to_string().into())
    }
}

pub(crate) type Outcome<T = Value> = Result<T, Fault>;
pub(crate) type Step = Box<dyn FnOnce(&mut Desk) + Send>;
pub(crate) type Answer<T = Value> = Box<dyn FnOnce(&mut Desk, Outcome<T>) + Send>;

fn fail<T>(text: impl Into<Fault>) -> Outcome<T> {
    Err(text.into())
}

pub(crate) struct Waking {
    pub id: String,
    pub kind: String,
    pub fresh: f64,
    pub calls: u64,
    pub depth: i64,
    pub timer: Option<Timer>,
    pub stopped: bool,
}

pub(crate) enum Kind {
    Chat {
        session: u64,
        waking: Option<Waking>,
        consulted: Vec<String>,
    },
    Follow,
    Terminal,
    Advisor {
        advises: String,
        inline: bool,
    },
}

pub(crate) struct Job {
    pub agent: String,
    pub serial: u64,
    pub key: String,
    pub cwd: String,
    pub env: Env,
    pub provider: String,
    pub started_at: i64,
    pub life: Life,
    pub search: tools::Searches,
    pub kind: Kind,
}

impl Job {
    fn advisor(&self) -> bool {
        matches!(self.kind, Kind::Advisor { .. })
    }

    fn chat(&self) -> bool {
        matches!(self.kind, Kind::Chat { .. } | Kind::Follow)
    }
}

pub(crate) struct Desk {
    data: PathBuf,
    temp: PathBuf,
    base: PathBuf,
    advisor_folder: PathBuf,
    version: String,
    stamp: Option<Value>,
    store: Store,
    env: Arc<Environment>,
    zone: TimeZone,
    now: i64,
    inbox: Sender<Step>,
    timers: Timers<Step>,
    serial: u64,
    over: bool,
    jobs: Vec<Job>,
    pipes: BTreeMap<u64, pipes::Pipe>,
    screens: BTreeMap<String, terminals::Shown>,
    rows: Vec<Row>,
    secrets: Secrets,
    brain: Brain,
    code: Arc<Mutex<Option<CodeIndex>>>,
    previews: Previews,
    watching: Vec<previews::Watching>,
    merging: Arc<Mutex<()>>,
    views: views::Sent,
    usage: usage::Usage,
    control: control::Control,
    wakes: wakes::Wakes,
    chats: chats::Chats,
    launcher: Launcher,
    hub: hub::Hub,
    bot_api: bots::BotApi,
    remote_api: remote::RemoteApi,
    peers: peers::PeerJobs,
    workers: peers::WorkerHub,
    mobile: mobile::Mobile,
}

fn text<'a>(value: &'a Value, name: &str) -> &'a str {
    value.get(name).and_then(Value::as_str).unwrap_or_default()
}

fn folder_at(dir: &str) -> Outcome<String> {
    if !Path::new(dir).is_absolute() || !workspace::is_folder(dir) {
        return fail("That folder no longer exists. Choose another.");
    }
    Ok(fs::canonicalize(dir)?.to_string_lossy().into_owned())
}

fn uuid() -> String {
    let high = random() & !0xf000 | 0x4000;
    let low = random() & !(0b11 << 62) | (0b10 << 62);
    format!(
        "{:08x}-{:04x}-{:04x}-{:04x}-{:012x}",
        high >> 32,
        high >> 16 & 0xffff,
        high & 0xffff,
        low >> 48,
        low & 0xffff_ffff_ffff
    )
}

fn now() -> i64 {
    Timestamp::now().as_millisecond()
}

fn stamp(base: &Path) -> Option<Value> {
    read_json(&base.join("update.json"))
        .ok()
        .flatten()
        .filter(|stamp| stamp.get("source").is_some_and(Value::is_string))
}

fn configured(env: &Env, name: &str, home: &Path, folder: &str) -> PathBuf {
    env.get(std::ffi::OsStr::new(name))
        .filter(|value| !value.is_empty())
        .map_or_else(|| home.join(folder), PathBuf::from)
}

pub(crate) struct Start<'a> {
    pub data: &'a Path,
    pub temp: &'a Path,
    pub base: &'a Path,
    pub home: &'a Path,
    pub env: Env,
    pub program: PathBuf,
    pub hub: hub::Hub,
    pub inbox: Sender<Step>,
}

impl Desk {
    fn open(start: Start<'_>) -> Outcome<Self> {
        let store = Store::open(start.data)?;
        let data = fs::canonicalize(start.data)?;
        let organization = data.join("Organization");
        create_dir(&organization)?;
        let advisor_folder = start.temp.join("advisor");
        create_dir(&advisor_folder)?;
        let version = read_json(&start.base.join("package.json"))
            .ok()
            .flatten()
            .map_or_default(|package| text(&package, "version").to_owned());
        let env = Arc::new(Environment::new(&data, start.home, start.env));
        let stamp = stamp(start.base);
        let launcher = Launcher::new(
            Paths {
                data: data.clone(),
                temp: start.temp.to_owned(),
                base: start.base.to_owned(),
                build: stamp.as_ref().map(|stamp| text(stamp, "source").into()),
                socket: start.temp.join(TOOLS),
                limits: data.join("claude-limits.json"),
                program: start.program,
            },
            Arc::clone(&env),
        )?;
        let mut desk = Self {
            env,
            launcher,
            hub: start.hub,
            temp: start.temp.to_owned(),
            base: start.base.to_owned(),
            advisor_folder,
            version,
            stamp,
            store,
            zone: TimeZone::system(),
            now: now(),
            inbox: start.inbox,
            timers: Timers::default(),
            serial: 0,
            over: false,
            jobs: Vec::new(),
            pipes: BTreeMap::new(),
            screens: BTreeMap::new(),
            rows: Vec::new(),
            secrets: Secrets::new(),
            brain: Brain::default(),
            code: Arc::default(),
            previews: Previews::new(&start.home.to_string_lossy()),
            watching: Vec::new(),
            merging: Arc::default(),
            views: views::Sent::new(start.home),
            usage: usage::Usage::new(&data, now()),
            control: control::Control::default(),
            wakes: wakes::Wakes::default(),
            chats: chats::Chats::default(),
            bot_api: bots::BotApi::default(),
            remote_api: remote::RemoteApi::default(),
            peers: peers::PeerJobs::default(),
            workers: peers::WorkerHub::default(),
            mobile: mobile::Mobile::default(),
            data,
        };
        desk.prepare(&organization)?;
        desk.migrate_wakes();
        desk.migrate_chats();
        Ok(desk)
    }

    fn begin(&mut self) {
        self.prime();
        self.learn_tools();
        self.begin_usage();
        self.resume_waiting();
        self.watch_idle();
        self.sync_bot_api();
        self.sync_remote_api();
        self.start_mobile_if_enabled();
    }

    fn close(&mut self) {
        if self.over {
            return;
        }
        self.over = true;
        self.let_sleep();
        self.stop_wakes();
        self.close_previews();
        self.bot_api.stop();
        self.remote_api.stop();
        self.peers.stop_all();
        self.stop_mobile();
        self.revoke();
        self.close_chats();
        for job in &self.jobs {
            let _ = job.life.hang_up();
        }
        self.launcher.stop();
        if let Err(error) = self.store.flush() {
            eprintln!("Could not close cleanly: {error}");
        }
    }

    fn prepare(&mut self, organization: &Path) -> Outcome<()> {
        let organization = fs::canonicalize(organization)?;
        let home = self.home();
        let state = &mut self.store.state;
        for list in ["projects", "panes", "servers", "docket"] {
            if !state.get(list).is_some_and(Value::is_array) {
                state.insert(list.into(), Value::Array(Vec::new()));
            }
        }
        let root = workspace::initialize(state, &organization.to_string_lossy())?;
        agents::migrate(state);
        let cwd = state.get("cwd").and_then(Value::as_str);
        if cwd.is_none_or(|cwd| cwd.is_empty() || cwd == home) {
            let organization = state.get("organization").cloned().unwrap_or_default();
            state.insert("cwd".into(), organization);
        }
        if workspace::owns_brain(state) {
            agents::migrate_briefs(state);
            agents::seed_briefs(state);
            agents::seed_roles(Path::new(&root))?;
        }
        let cwd = self.setting("cwd").to_owned();
        self.remember_project(&cwd);
        self.store.state.shift_remove("open");
        self.rows = self
            .list("taskUsage")
            .iter()
            .filter_map(|row| Row::deserialize(row).ok())
            .collect();
        Ok(())
    }

    fn home(&self) -> String {
        self.env.home.to_string_lossy().into_owned()
    }

    fn codex_home(&self) -> PathBuf {
        configured(&self.env.cli(), "CODEX_HOME", &self.env.home, ".codex")
    }

    fn claude_home(&self) -> PathBuf {
        configured(
            &self.env.cli(),
            "CLAUDE_CONFIG_DIR",
            &self.env.home,
            ".claude",
        )
    }

    fn remember_project(&mut self, dir: &str) {
        if dir.is_empty() || dir == self.home() || dir == self.setting("organization") {
            return;
        }
        self.edit_list("projects", |projects| {
            projects.retain(|project| project.as_str() != Some(dir));
            projects.insert(0, dir.into());
            projects.truncate(PROJECTS_KEPT);
        });
    }

    fn state(&self, name: &str) -> &Value {
        self.store.state.get(name).unwrap_or(&Value::Null)
    }

    fn setting(&self, name: &str) -> &str {
        self.state(name).as_str().unwrap_or_default()
    }

    fn on(&self, name: &str) -> bool {
        self.state(name) == &Value::Bool(true)
    }

    fn not_off(&self, name: &str) -> bool {
        self.state(name) != &Value::Bool(false)
    }

    fn list(&self, name: &str) -> &[Value] {
        self.state(name).as_array().map_or(&[], Vec::as_slice)
    }

    fn edit_list<R>(&mut self, name: &str, edit: impl FnOnce(&mut Vec<Value>) -> R) -> R {
        let value = self.store.state.entry(name).or_insert(Value::Null);
        let mut list = match value.take() {
            Value::Array(list) => list,
            _ => Vec::new(),
        };
        let result = edit(&mut list);
        *value = list.into();
        result
    }

    fn edit_map<R>(&mut self, name: &str, edit: impl FnOnce(&mut Map<String, Value>) -> R) -> R {
        let value = self.store.state.entry(name).or_insert(Value::Null);
        let mut map = match value.take() {
            Value::Object(map) => map,
            _ => Map::new(),
        };
        let result = edit(&mut map);
        *value = map.into();
        result
    }

    fn panes(&self) -> &[Value] {
        self.list("panes")
    }

    fn found(&self, id: &str) -> Option<&Value> {
        agents::find(&self.store.state, id)
    }

    fn agent(&self, id: &str) -> Outcome<&Value> {
        self.found(id)
            .ok_or_else(|| "That agent was deleted.".into())
    }

    fn agent_mut(&mut self, id: &str) -> Option<&mut Map<String, Value>> {
        self.store
            .state
            .get_mut("panes")?
            .as_array_mut()?
            .iter_mut()
            .find(|pane| text(pane, "id") == id)?
            .as_object_mut()
    }

    fn save(&mut self) {
        self.store.save();
    }

    fn job(&self, agent: &str) -> Option<&Job> {
        self.jobs.iter().find(|job| job.agent == agent)
    }

    fn drop_job(&mut self, serial: u64) -> Option<Job> {
        let place = self.jobs.iter().position(|job| job.serial == serial)?;
        Some(self.jobs.remove(place))
    }

    fn stop_advisors_of(&mut self, agent: &str) {
        let advisors: Vec<u64> = self
            .jobs
            .iter()
            .filter(|job| matches!(&job.kind, Kind::Advisor { advises, .. } if advises == agent))
            .map(|job| job.serial)
            .collect();
        for serial in advisors {
            self.stop_advice(serial);
        }
    }

    fn note_consulted(&mut self, serial: u64, advisor: &str) -> bool {
        let job = self.jobs.iter_mut().find(|job| job.serial == serial);
        if let Some(Kind::Chat { consulted, .. }) = job.map(|job| &mut job.kind) {
            if consulted.iter().any(|known| known == advisor) {
                return false;
            }
            consulted.push(advisor.to_owned());
        }
        true
    }

    fn keep_rows(&mut self) {
        let rows = serde_json::to_value(&self.rows).unwrap_or_default();
        self.store.state.insert("taskUsage".into(), rows);
    }

    fn next(&mut self) -> u64 {
        self.serial += 1;
        self.serial
    }

    fn after(&mut self, wait: Duration, step: impl FnOnce(&mut Self) + Send + 'static) -> Timer {
        self.timers.set(Instant::now() + wait, Box::new(step))
    }

    fn cancel(&mut self, timer: Option<Timer>) {
        if let Some(timer) = timer {
            self.timers.cancel(timer);
        }
    }

    fn soon(&mut self, step: impl FnOnce(&mut Self) + Send + 'static) {
        self.after(Duration::ZERO, step);
    }

    fn work<T: Send + 'static>(
        &self,
        job: impl FnOnce() -> T + Send + 'static,
        then: impl FnOnce(&mut Self, T) + Send + 'static,
    ) {
        let inbox = self.inbox.clone();
        thread::spawn(move || {
            let done = job();
            inbox.send(Box::new(move |desk| then(desk, done))).ok();
        });
    }

    fn serve(&mut self, steps: &Receiver<Step>) {
        while !self.over {
            let now_at = Instant::now();
            let wait = [
                self.timers.wait(now_at),
                self.store
                    .due()
                    .map(|due| due.saturating_duration_since(now_at)),
            ]
            .into_iter()
            .flatten()
            .min();
            let step = match wait {
                Some(wait) => match steps.recv_timeout(wait) {
                    Ok(step) => Some(step),
                    Err(RecvTimeoutError::Timeout) => None,
                    Err(RecvTimeoutError::Disconnected) => return,
                },
                None => match steps.recv() {
                    Ok(step) => Some(step),
                    Err(_) => return,
                },
            };
            self.now = now();
            if let Some(step) = step {
                step(self);
            }
            if let Some(step) = self.timers.due(Instant::now()) {
                step(self);
            }
            if self.store.due().is_some_and(|due| due <= Instant::now())
                && let Err(error) = self.store.settle()
            {
                eprintln!("{error}");
            }
        }
    }
}

fn chatty(pane: &Value) -> bool {
    matches!(text(pane, "provider"), "claude" | "codex" | "antigravity")
}
