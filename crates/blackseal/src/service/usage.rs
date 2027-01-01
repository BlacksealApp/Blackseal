use std::{
    collections::VecDeque,
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    process::Command,
    sync::Arc,
    time::Duration,
};

use jiff::{Timestamp, tz::TimeZone};
use serde_json::{Map, Value, json};

use super::{Answer, Desk, Outcome, Step, text, uuid};
use crate::{
    ledger::{Meter, Sources},
    limits::{claude_window, coerced, float, json_number, reset_seconds, rounded, save_limits},
    openrouter::{self, Budget, Status},
    store::{private, read_json, truthy, write_atomic},
    trends::{self, LimitLog, Trend, parse_gemini_limits},
    worktree::capture,
};

const TICK: Duration = Duration::from_millis(4500);
const GEMINI_EVERY: Duration = Duration::from_secs(180);
const GEMINI_TIMEOUT: Duration = Duration::from_secs(20);
const GEMINI_WAIT: Duration = Duration::from_secs(4);
const GEMINI_FRESH: i64 = 120_000;
const FRESH: i64 = 60_000;
const DAY: i64 = 86_400_000;
const TREND_DAYS: u32 = 28;
const SPEND_DAYS: i64 = 35;
const REMEMBERED: usize = 2000;

pub(super) struct Usage {
    claude: PathBuf,
    gemini: PathBuf,
    gemini_log: PathBuf,
    openrouter: PathBuf,
    cache: PathBuf,
    log: LimitLog,
    meter: Option<Meter>,
    stats: Value,
    sent: String,
    gemini_running: bool,
    gemini_at: Option<i64>,
    gemini_waiting: Vec<Step>,
    status: Option<Status>,
    status_waiting: Vec<Answer<()>>,
    trend: Option<(i64, Arc<Trend>)>,
    trend_waiting: Vec<Answer>,
    requests: VecDeque<(String, f64)>,
}

impl Usage {
    pub(super) fn new(data: &Path, now: i64) -> Self {
        Self {
            claude: data.join("claude-limits.json"),
            gemini: data.join("gemini-limits.json"),
            gemini_log: data.join("gemini-usage.jsonl"),
            openrouter: data.join("openrouter-budget.json"),
            cache: data.join("usage-cache"),
            log: LimitLog::open(&data.join("limit-history.json"), trends::KEEP_DAYS),
            meter: Some(Meter::new(now)),
            stats: Value::Null,
            sent: String::new(),
            gemini_running: false,
            gemini_at: None,
            gemini_waiting: Vec::new(),
            status: None,
            status_waiting: Vec::new(),
            trend: None,
            trend_waiting: Vec::new(),
            requests: VecDeque::new(),
        }
    }

    fn whole(&mut self, agent: &str, usage: &Value) -> f64 {
        let Some(request) = usage.get("request").filter(|request| truthy(Some(request))) else {
            return number(usage, "fresh");
        };
        let all =
            number(request, "uncached") + number(request, "cached") + number(request, "output");
        let Some(id) = request.get("id").filter(|id| !id.is_null()) else {
            return all;
        };
        let key = format!("{agent}:{}", crate::transcript::string(Some(id)));
        let known = self
            .requests
            .iter()
            .position(|(known, _)| *known == key)
            .and_then(|place| self.requests.remove(place));
        let before = known
            .filter(|_| truthy(usage.get("repeat")))
            .map_or(0.0, |(_, before)| before);
        self.requests.push_back((key, all.max(before)));
        if self.requests.len() > REMEMBERED {
            self.requests.pop_front();
        }
        (all - before).max(0.0)
    }

    fn read_claude(&self, now: i64, zone: &TimeZone) -> Option<Value> {
        let saved = read_json(&self.claude).ok()??;
        let window = |name, minutes| {
            claude_window(
                saved.get("rate_limits")?.get(name),
                minutes,
                float(now),
                zone,
            )
        };
        let (primary, secondary) = (window("five_hour", 300), window("seven_day", 10080));
        (primary.is_some() || secondary.is_some())
            .then(|| json!({ "primary": primary, "secondary": secondary, "at": saved.get("at") }))
    }

    fn read_gemini(&self, now: i64) -> Option<Value> {
        let saved = read_json(&self.gemini).ok()??;
        let window = |name| gemini_window(saved.get(name)?, float(now));
        let (primary, secondary) = (window("primary"), window("secondary"));
        let at = saved.get("at").filter(|at| truthy(Some(at))).cloned();
        (primary.is_some() || secondary.is_some()).then(|| {
            json!({ "primary": primary, "secondary": secondary, "at": at.unwrap_or_else(|| now.into()) })
        })
    }

    fn status(&mut self) -> Option<&Status> {
        if self.status.is_none() {
            self.status = read_json(&self.openrouter)
                .ok()
                .flatten()
                .and_then(|saved| serde_json::from_value(saved).ok());
        }
        self.status.as_ref()
    }
}

fn number(value: &Value, name: &str) -> f64 {
    value.get(name).and_then(Value::as_f64).unwrap_or(0.0)
}

fn day(at: i64, zone: &TimeZone) -> String {
    Timestamp::from_millisecond(at).map_or_else(
        |_| String::new(),
        |at| at.to_zoned(zone.clone()).strftime("%Y-%m-%d").to_string(),
    )
}

fn gemini_window(window: &Value, now: f64) -> Option<Value> {
    if !truthy(Some(window)) {
        return None;
    }
    let used = coerced(window.get("used_percent")).filter(|used| used.is_finite())?;
    let reset = coerced(window.get("resets_at")).filter(|reset| reset.is_finite() && *reset > 0.0);
    let passed = reset.is_some_and(|reset| reset * 1000.0 < now);
    Some(json!({
        "window_minutes": coerced(window.get("window_minutes")).map(json_number),
        "used_percent": json_number(if passed { 0.0 } else { used }),
        "resets_at": reset.filter(|_| !passed).map(json_number),
    }))
}

fn limit_updates(info: &Value, zone: &TimeZone) -> Map<String, Value> {
    let mut windows = info
        .get("unifiedWindows")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let name = text(info, "rateLimitType");
    if let Some(all) = info.as_object().filter(|_| !name.is_empty()) {
        let detail = windows.get(name).cloned();
        let mut merged = all.clone();
        let reset =
            reset_seconds(detail.as_ref(), zone).or_else(|| reset_seconds(Some(info), zone));
        if let Some(Value::Object(detail)) = detail {
            merged.extend(detail);
        }
        merged.insert("resetsAt".into(), reset.map(json_number).into());
        windows.insert(name.to_owned(), merged.into());
    }
    let mut updates = Map::new();
    for name in ["five_hour", "seven_day"] {
        let window = windows.get(name);
        let used = if window.is_some_and(|window| text(window, "status") == "rejected") {
            Some(100.0)
        } else {
            window
                .and_then(|window| coerced(window.get("utilization")))
                .map(|used| rounded(used * 100.0))
                .filter(|used| used.is_finite())
        };
        let reset = reset_seconds(window, zone);
        if used.is_none() && reset.is_none() {
            continue;
        }
        let mut update = Map::from_iter([("resets_at".to_owned(), reset.map(json_number).into())]);
        if let Some(used) = used {
            update.insert("used_percentage".into(), json_number(used));
        }
        updates.insert(name.to_owned(), update.into());
    }
    updates
}

impl Desk {
    pub(super) fn claude_limits(&self, info: &Value) {
        let updates = limit_updates(info, &self.zone);
        if !updates.is_empty() {
            save_limits(
                &self.usage.claude,
                &updates.into(),
                float(self.now),
                &self.zone,
            )
            .ok();
        }
    }

    pub(super) fn record_gemini(&self, usage: &Value, model: &str) {
        if usage
            .get("id")
            .and_then(Value::as_str)
            .is_some_and(crate::usage::is_gemini_summary)
        {
            return;
        }
        let count = |name| {
            coerced(usage.get(name))
                .filter(|count| count.is_finite())
                .unwrap_or(0.0)
        };
        let (input, output) = (count("input"), count("output"));
        if input == 0.0 && output == 0.0 {
            return;
        }
        let id = usage
            .get("id")
            .filter(|id| truthy(Some(id)))
            .cloned()
            .unwrap_or_else(|| uuid().into());
        let at = Timestamp::from_millisecond(self.now).unwrap_or_default();
        let line = json!({
            "timestamp": format!("{at:.3}"),
            "kind": "gemini_usage",
            "model": model,
            "provider": "gemini",
            "id": id,
            "input": json_number(input),
            "cached": json_number(count("cached").min(input)),
            "output": json_number(output),
        });
        private(OpenOptions::new().append(true).create(true))
            .open(&self.usage.gemini_log)
            .and_then(|mut file| file.write_all(format!("{line}\n").as_bytes()))
            .ok();
    }

    pub(super) fn refresh_gemini(&mut self, force: bool) {
        let recent = self
            .usage
            .gemini_at
            .is_some_and(|at| self.now - at < GEMINI_FRESH);
        if self.usage.gemini_running || (recent && !force) {
            return;
        }
        let Some(exe) = self.env.binary("agy") else {
            return;
        };
        self.usage.gemini_running = true;
        self.usage.gemini_at = Some(self.now);
        let env = self.env.cli();
        self.work(
            move || {
                let mut command = Command::new(exe);
                command.args(["usage", "--json"]).env_clear().envs(env);
                capture(&mut command, Some(GEMINI_TIMEOUT))
                    .ok()
                    .filter(|output| output.problem("agy usage").is_none())
                    .map(|output| output.stdout)
            },
            |desk, output| {
                desk.usage.gemini_running = false;
                if output.is_none() {
                    desk.usage.gemini_at = None;
                }
                let limits = output
                    .and_then(|output| serde_json::from_slice(&output).ok())
                    .and_then(|output| parse_gemini_limits(&output, float(desk.now), &desk.zone))
                    .and_then(|limits| serde_json::to_string(&limits).ok());
                if let Some(limits) = limits {
                    write_atomic(&desk.usage.gemini, &limits).ok();
                }
                desk.gemini_settled();
            },
        );
    }

    fn gemini_settled(&mut self) {
        for step in std::mem::take(&mut self.usage.gemini_waiting) {
            step(self);
        }
    }

    fn budget(&self) -> Option<Budget> {
        openrouter::valid_budget(self.state("openrouterBudget"))
            .ok()
            .filter(|budget| budget.amount.is_some())
    }

    fn openrouter_answer(&mut self, error: Option<&str>) -> Value {
        let saved = truthy(self.store.state.get("openrouterBudget"));
        let shown = saved.then(|| self.state("openrouterBudget").clone());
        let budget = self.budget();
        let status = self.usage.status();
        json!({
            "configured": true,
            "budget": shown,
            "status": status,
            "summary": status.map(|status| openrouter::summarize(status, budget.as_ref())),
            "error": error,
        })
    }

    pub(super) fn openrouter(&mut self, force: bool, answer: Answer) {
        let sealed = self.state("keys").get("openrouter").cloned();
        let Some(sealed) = sealed.filter(|sealed| truthy(Some(sealed))) else {
            let saved = truthy(self.store.state.get("openrouterBudget"));
            let budget = saved.then(|| self.state("openrouterBudget").clone());
            let value = json!({ "configured": false, "budget": budget, "status": null, "summary": null, "error": null });
            return answer(self, Ok(value));
        };
        let key = match self
            .secrets
            .open(sealed.as_str().unwrap_or_default(), "your OpenRouter key")
        {
            Ok(key) => key.to_owned(),
            Err(error) => {
                let value = json!({
                    "configured": true,
                    "budget": self.store.state.get("openrouterBudget"),
                    "status": null,
                    "summary": null,
                    "error": error.to_string(),
                });
                return answer(self, Ok(value));
            }
        };
        let now = self.now;
        let old = self
            .usage
            .status()
            .is_none_or(|status| now - status.at > FRESH);
        if !force && !old {
            let value = self.openrouter_answer(None);
            return answer(self, Ok(value));
        }
        self.usage.status_waiting.push(Box::new(|desk, done| {
            let value =
                desk.openrouter_answer(done.err().map(|error| error.to_string()).as_deref());
            answer(desk, Ok(value));
        }));
        if self.usage.status_waiting.len() > 1 {
            return;
        }
        self.work(
            move || openrouter::fetch_status(&key, now, |call| openrouter::get(&call)),
            |desk, fetched| {
                let done: Outcome<()> = fetched.map_err(Into::into).map(|status| {
                    if let Ok(saved) = serde_json::to_string(&status) {
                        write_atomic(&desk.usage.openrouter, &saved).ok();
                    }
                    desk.usage.status = Some(status);
                });
                for waiting in std::mem::take(&mut desk.usage.status_waiting) {
                    waiting(desk, done.clone());
                }
            },
        );
    }

    pub(super) fn forget_openrouter(&mut self) {
        self.usage.status = None;
        fs::remove_file(&self.usage.openrouter).ok();
    }

    pub(super) fn spend(&mut self, agent: &str, usage: &Value) {
        let total = self.usage.whole(agent, usage);
        let fresh = number(usage, "fresh");
        if fresh == 0.0 && total == 0.0 {
            return;
        }
        let today = day(self.now, &self.zone);
        let oldest = day(self.now - SPEND_DAYS * DAY, &self.zone);
        let call = usage.get("fresh").is_some_and(|fresh| !fresh.is_null())
            && !truthy(usage.get("repeat"));
        self.edit_map("spend", |spend| {
            let day = spend.entry(today).or_insert_with(|| json!({}));
            let before = day.get(agent).cloned().unwrap_or_default();
            let sum = before
                .get("total")
                .and_then(Value::as_f64)
                .unwrap_or_else(|| number(&before, "fresh"));
            let after = json!({
                "fresh": json_number(number(&before, "fresh") + fresh),
                "total": json_number(sum + total),
                "calls": json_number(number(&before, "calls") + f64::from(u8::from(call))),
                "cost": json_number(number(&before, "cost")),
            });
            if let Some(day) = day.as_object_mut() {
                day.insert(agent.to_owned(), after);
            }
            spend.retain(|day, _| *day >= oldest);
        });
        self.save();
    }

    pub(super) fn limits_of(&self, pane: &Value) -> Option<Value> {
        if truthy(pane.get("endpoint")) {
            return None;
        }
        match text(pane, "provider") {
            "claude" => self.usage.read_claude(self.now, &self.zone),
            "antigravity" => self.usage.read_gemini(self.now),
            "codex" => self.usage.stats.pointer("/codex/limits").cloned(),
            _ => None,
        }
    }

    pub(super) fn plan_used(&self, pane: &Value) -> f64 {
        let Some(limits) = self.limits_of(pane) else {
            return 0.0;
        };
        let p = coerced(limits.pointer("/primary/used_percent"))
            .filter(|used| used.is_finite())
            .unwrap_or(0.0);
        let s = coerced(limits.pointer("/secondary/used_percent"))
            .filter(|used| used.is_finite())
            .unwrap_or(0.0);
        if s >= 100.0 { p.max(s) } else { p }
    }

    pub(super) fn plan_resets(&self, pane: &Value) -> f64 {
        let fallback = float(self.now + 15 * 60_000);
        let Some(limits) = self.limits_of(pane) else {
            return fallback;
        };
        let window = |ptr: &str| {
            let used = coerced(limits.pointer(&format!("{ptr}/used_percent")))
                .filter(|u| u.is_finite())
                .unwrap_or(0.0);
            let reset = coerced(limits.pointer(&format!("{ptr}/resets_at")))
                .filter(|r| r.is_finite() && *r > 0.0);
            (used, reset)
        };
        let (p_used, p_reset) = window("/primary");
        let (s_used, s_reset) = window("/secondary");
        let chosen = if s_used >= 100.0
            && let Some(s) = s_reset
        {
            Some(match p_reset {
                Some(p) if p_used >= 100.0 => p.max(s),
                _ => s,
            })
        } else {
            p_reset.or(s_reset)
        };
        chosen.map_or(fallback, |reset| reset * 1000.0 + 60_000.0)
    }

    pub(super) fn claude_full(&self) -> bool {
        self.usage
            .read_claude(self.now, &self.zone)
            .and_then(|limits| limits.pointer("/primary/used_percent")?.as_f64())
            .is_some_and(|used| used >= 100.0)
    }

    pub(super) fn over_budget(&mut self, pane: &Value) -> bool {
        if pane.pointer("/endpoint/kind").and_then(Value::as_str) != Some("openrouter") {
            return false;
        }
        let budget = self.budget();
        self.usage
            .status()
            .is_some_and(|status| openrouter::summarize(status, budget.as_ref()).over)
    }

    pub(super) fn trend(&mut self, answer: Answer) {
        self.refresh_gemini(false);
        if !self.usage.gemini_running || self.usage.read_gemini(self.now).is_some() {
            return self.scan(answer);
        }
        self.usage
            .gemini_waiting
            .push(Box::new(|desk| desk.scan(answer)));
        self.after(GEMINI_WAIT, Self::gemini_settled);
    }

    fn scan(&mut self, answer: Answer) {
        if let Some((_, trend)) = self
            .usage
            .trend
            .as_ref()
            .filter(|(at, _)| self.now - at <= FRESH)
        {
            let value = self.summary(trend);
            return answer(self, value);
        }
        self.usage.trend_waiting.push(answer);
        if self.usage.trend_waiting.len() > 1 {
            return;
        }
        let env = self.env.cli();
        let dirs = trends::dirs(
            |name| env.get(std::ffi::OsStr::new(name)).cloned(),
            &self.env.home,
            Some(&self.usage.gemini_log),
        );
        let (now, zone, cache) = (self.now, self.zone.clone(), self.usage.cache.clone());
        let mut sessions = crate::usage::Sessions::default();
        for pane in self.panes() {
            let agent = text(pane, "id");
            for record in self.records(agent) {
                let router = record
                    .get("openrouter")
                    .and_then(Value::as_bool)
                    .unwrap_or_else(|| {
                        pane.pointer("/endpoint/kind").and_then(Value::as_str) == Some("openrouter")
                    });
                sessions.link(
                    text(record, "session"),
                    agent,
                    text(record, "model"),
                    router,
                );
            }
        }
        self.work(
            move || trends::scan_linked(TREND_DAYS, now, &zone, dirs, cache, &sessions),
            move |desk, trend| {
                desk.usage.trend = trend.map(|trend| (now, Arc::new(trend)));
                let value = match &desk.usage.trend {
                    Some((_, trend)) => desk.summary(trend),
                    None => super::fail("Blackseal couldn't read the usage logs."),
                };
                for waiting in std::mem::take(&mut desk.usage.trend_waiting) {
                    waiting(desk, value.clone());
                }
            },
        );
    }

    fn summary(&self, trend: &Trend) -> Outcome {
        let summary = trends::summarize(
            trend,
            self.usage.log.rows(),
            &self.usage.stats,
            self.now,
            &self.zone,
        );
        let shown = |error: serde_json::Error| super::Fault::from(error.to_string());
        let mut value = serde_json::to_value(summary).map_err(shown)?;
        if let Value::Object(value) = &mut value {
            for (name, part) in [
                ("hours", serde_json::to_value(&trend.hours)),
                ("costs", serde_json::to_value(&trend.costs)),
                ("claudeUsage", serde_json::to_value(&trend.claude_usage)),
                ("reread", serde_json::to_value(&trend.reread)),
                ("days", serde_json::to_value(trend.days)),
            ] {
                value.insert(name.into(), part.map_err(shown)?);
            }
        }
        Ok(value)
    }

    fn tick(&mut self) {
        self.after(TICK, Self::tick);
        let Some(mut meter) = self.usage.meter.take() else {
            return;
        };
        let sources = Sources {
            claude: self.claude_home().join("projects"),
            codex: self.codex_home().join("sessions"),
            gemini: self.env.home.join(".gemini/tmp"),
            gemini_file: Some(self.usage.gemini_log.clone()),
        };
        let (now, zone) = (self.now, self.zone.clone());
        self.work(
            move || {
                let stats = serde_json::to_value(meter.tick(&sources, now, &zone));
                (meter, stats.unwrap_or_default())
            },
            |desk, (meter, stats)| {
                desk.usage.meter = Some(meter);
                desk.measured(stats);
            },
        );
    }

    fn measured(&mut self, mut stats: Value) {
        let limits = [
            ("claude", self.usage.read_claude(self.now, &self.zone)),
            ("gemini", self.usage.read_gemini(self.now)),
        ];
        for (name, limits) in limits {
            if let Some(limits) = limits
                && let Some(Value::Object(bucket)) = stats.get_mut(name)
            {
                bucket.insert("limits".into(), limits);
            }
        }
        self.usage.log.record(&stats, self.now);
        self.usage.log.save().ok();
        let written = stats.to_string();
        self.usage.stats.clone_from(&stats);
        if self.usage.sent != written {
            self.usage.sent = written;
            self.emit("usage", &stats);
        }
    }

    pub(super) fn usage_stats(&self) -> Value {
        self.usage.stats.clone()
    }

    pub(super) fn begin_usage(&mut self) {
        self.tick();
        self.refresh_gemini(true);
        self.after(GEMINI_EVERY, Self::watch_gemini);
    }

    fn watch_gemini(&mut self) {
        self.refresh_gemini(false);
        self.after(GEMINI_EVERY, Self::watch_gemini);
    }
}
