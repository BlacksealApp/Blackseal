use std::{
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, PoisonError},
};

use serde_json::{Map, Value, json};

use super::{Answer, Desk, Kind, Outcome, chatty, fail, recall::understand, text, uuid};
use crate::{
    code_index::{self, CodeIndex},
    docket,
    files::is_secret,
    history,
    limits::float,
    search_budget::{Budget, Page, Step},
    store::truthy,
    text::{cut, trim},
};

const ATTACHED: usize = 12;
const SCOPE: [&str; 5] = ["mode", "reason", "expandedAt", "readFiles", "readLines"];

#[derive(Default)]
pub(crate) struct Search {
    pub turn: code_index::Turn,
    budget: Budget,
}

pub(crate) type Searches = Arc<Mutex<Search>>;

pub(super) struct Caller {
    pub agent: String,
    pub serial: Option<u64>,
    pub cwd: String,
    pub search: Searches,
}

struct Looked {
    result: Outcome,
    task: Map<String, Value>,
}

fn lock<T>(shared: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    shared.lock().unwrap_or_else(PoisonError::into_inner)
}

fn within(
    budget: &mut Budget,
    name: &str,
    args: &Value,
    search: impl FnOnce(&mut Page, usize) -> Outcome,
) -> Outcome {
    let empty = Map::new();
    match budget.begin(name, args.as_object().unwrap_or(&empty))? {
        Step::Paused(paused) => Ok(paused),
        Step::Search { mut page, left } => {
            let result = search(&mut page, left)?;
            Ok(budget.finish(page, result)?)
        }
    }
}

fn converse(mut request: Value, args: &Value, base: &Path, page: &Page) -> Outcome {
    let searching = text(args, "action") == "search";
    if searching {
        let seen = page.seen.iter().filter_map(|key| {
            let key: Value = serde_json::from_str(key).ok()?;
            let (id, n) = (key.get(2)?.as_str()?, key.get(3)?.as_u64()?);
            Some(json!([id, n]))
        });
        let seen: Vec<Value> = seen.collect();
        if let Some(ask) = request.get_mut("ask").and_then(Value::as_object_mut) {
            ask.insert("seen".into(), seen.into());
        }
        if truthy(args.get("semantic")) {
            understand(&mut request, base, text(args, "query"));
        }
    }
    match history::answer(request) {
        Ok(Value::Null) => fail("No conversation with that id in Blackseal folders."),
        Ok(answer) => Ok(answer),
        Err(error) => fail(error.to_string()),
    }
}

fn find_code(
    index: &Mutex<Option<CodeIndex>>,
    turn: &mut code_index::Turn,
    (cwd, args, dir): (&str, &Value, &Path),
    page: &mut Page,
    left: usize,
) -> Outcome {
    let mut index = lock(index);
    if index.is_none() {
        *index = Some(CodeIndex::new()?);
    }
    let Some(index) = index.as_mut() else {
        return fail("Code lookup is unavailable.");
    };
    let mut place = code_index::Page {
        start: usize::try_from(page.start).unwrap_or(usize::MAX),
        seen: std::mem::take(&mut page.seen),
        advance: usize::try_from(page.advance).unwrap_or(usize::MAX),
    };
    let result = index.lookup(cwd, turn, args, Some(dir), &mut place, left);
    page.seen = place.seen;
    page.advance = u64::try_from(place.advance).unwrap_or(u64::MAX);
    Ok(result?)
}

impl Desk {
    pub(super) fn caller(&self, token: &str) -> Option<Caller> {
        if token.is_empty() {
            return None;
        }
        self.jobs.iter().find(|job| job.key == token).map_or_else(
            || self.idle_caller(token),
            |job| {
                Some(Caller {
                    agent: job.agent.clone(),
                    serial: Some(job.serial),
                    cwd: job.cwd.clone(),
                    search: Arc::clone(&job.search),
                })
            },
        )
    }

    pub(super) fn tool(&mut self, token: &str, name: &str, args: &Value, answer: Answer) {
        let Some(caller) = self.caller(token) else {
            return answer(self, fail("Inactive session"));
        };
        self.tool_for(&caller, name, args, answer);
    }

    pub(super) fn tool_for(&mut self, caller: &Caller, name: &str, args: &Value, answer: Answer) {
        match name {
            "team" => self.team_tool(caller, args, answer),
            "code" | "conversations" => self.look(caller, name, args, answer),
            "desktop" => self.use_control(&caller.agent, caller.serial, args.clone(), answer),
            "computer" => self.computer_tool(&caller.agent, &caller.cwd, args, answer),
            "brain" => {
                let result = self.brain_tool(&caller.agent, args);
                answer(self, result);
            }
            "docket" => {
                let result = self.docket_tool(&caller.agent, args);
                answer(self, result);
            }
            _ => answer(self, fail("Unknown tool")),
        }
    }

    fn brain_tool(&mut self, agent: &str, args: &Value) -> Outcome {
        let mut args = args.clone();
        if !truthy(args.get("name"))
            && let Some(args) = args.as_object_mut()
        {
            args.shift_remove("name");
            if args.get("action").and_then(Value::as_str) == Some("brief") {
                let name = text(self.agent(agent)?, "name");
                args.insert("name".into(), format!("Briefs/{name}").into());
            }
        }
        let root = self.setting("brainRoot").to_owned();
        Ok(self.brain.tool(&root, &args)?)
    }

    pub(super) fn docket_tool(&mut self, agent: &str, args: &Value) -> Outcome {
        let task = self.task_of(agent);
        let row = self
            .rows
            .iter_mut()
            .find(|row| Some(&row.id) == task.as_ref() && row.agent == agent);
        let mut linked = Map::new();
        if let Some(row) = &row {
            linked.extend(row.docket.clone().map(|docket| ("docket".into(), docket)));
            let links = row.extra.get("links").cloned();
            linked.extend(links.map(|links| ("links".into(), links)));
        }
        let mut changed = false;
        let result = docket::tool(
            &mut self.store.state,
            agent,
            args,
            row.is_some().then_some(&mut linked),
            float(self.now),
            |_| changed = true,
        );
        if let Some(row) = row {
            if let Some(links) = linked.shift_remove("links") {
                row.extra.insert("links".into(), links);
            }
            row.docket = linked.shift_remove("docket");
            self.keep_rows();
        }
        if changed {
            self.save();
            self.sync();
        }
        Ok(result?)
    }

    fn look(&mut self, caller: &Caller, name: &str, args: &Value, answer: Answer) {
        let code = name == "code";
        let request = if code {
            let is_bot = self
                .found(&caller.agent)
                .is_some_and(|pane| text(pane, "provider") == "bot");
            if is_bot {
                if caller.cwd.is_empty() {
                    return answer(self, fail("Assign a project folder to this bot before using code lookup."));
                }
                let mut search = lock(&caller.search);
                if search.turn.task.is_empty() {
                    search.turn.task.insert("mode".into(), "deep".into());
                }
            } else {
                let task = !lock(&caller.search).turn.task.is_empty();
                if !truthy(self.store.state.get("usagePilot")) || !task {
                    return answer(self, fail("Code lookup requires an active pilot chat."));
                }
            }
            Value::Null
        } else {
            match self.recall(&caller.agent, args) {
                Ok(request) => request,
                Err(fault) => return answer(self, Err(fault)),
            }
        };
        let (index, base, dir) = (
            Arc::clone(&self.code),
            self.base.clone(),
            self.search_index(),
        );
        let (search, cwd) = (Arc::clone(&caller.search), caller.cwd.clone());
        let (agent, held) = (caller.agent.clone(), Arc::clone(&caller.search));
        let (name, args) = (name.to_owned(), args.clone());
        let shows = code && matches!(text(&args, "action"), "read" | "inspect");
        self.work(
            move || {
                let mut search = lock(&search);
                let Search { turn, budget } = &mut *search;
                let result = within(budget, &name, &args, |page, left| {
                    if code {
                        find_code(&index, turn, (&cwd, &args, &dir), page, left)
                    } else {
                        converse(request, &args, &base, page)
                    }
                });
                Looked {
                    result,
                    task: turn.task.clone(),
                }
            },
            move |desk, looked: Looked| {
                if code {
                    desk.keep_scope(&agent, &looked.task);
                }
                desk.save();
                if shows {
                    desk.sync();
                }
                let current = desk
                    .searches_of(&agent)
                    .is_none_or(|current| Arc::ptr_eq(&current, &held));
                let result = if current {
                    looked.result
                } else {
                    fail("Request changed.")
                };
                answer(desk, result);
            },
        );
    }

    fn searches_of(&self, agent: &str) -> Option<Searches> {
        self.job(agent).map(|job| Arc::clone(&job.search))
    }

    fn keep_scope(&mut self, agent: &str, task: &Map<String, Value>) {
        let id = task.get("id").and_then(Value::as_str).unwrap_or_default();
        let row = self.rows.iter_mut();
        let row = row
            .filter(|row| row.agent == agent)
            .find(|row| row.id == id);
        if let Some(row) = row {
            for name in SCOPE {
                if let Some(value) = task.get(name) {
                    row.extra.insert(name.to_owned(), value.clone());
                }
            }
            self.keep_rows();
        }
    }

    fn team_tool(&mut self, caller: &Caller, args: &Value, answer: Answer) {
        let (id, action) = (&caller.agent, text(args, "action"));
        if action == "send" && text(args, "to") == "@user" {
            let result = self.send_to_user(caller, args);
            return answer(self, result);
        }
        let files = args.get("files").and_then(Value::as_array);
        if files.is_some_and(|files| !files.is_empty()) {
            return answer(self, fail("Attachments are for @user only."));
        }
        let inline = action == "delegate" && args.get("inline") == Some(&Value::Bool(true));
        if action == "consult" || inline {
            return self.consult(id, args, inline, answer);
        }
        if action == "request_access" {
            let result = self.request_access(id, args);
            return answer(self, result);
        }
        if action == "handoff" {
            return self.handoff(id, args, answer);
        }
        let result = match self.team(id, args) {
            Ok(result) => result,
            Err(fault) => return answer(self, Err(fault)),
        };
        let waits = action == "delegate" && args.get("wait") == Some(&Value::Bool(true));
        let job = self
            .job(id)
            .filter(|job| waits && matches!(job.kind, Kind::Chat { .. }))
            .map(|job| job.serial);
        if let Some(serial) = job
            && self.found(id).is_some_and(chatty)
        {
            return self.wait_for_result(serial, result, answer);
        }
        if action == "ask" {
            let from = self.found(id).and_then(|pane| pane.get("name")).cloned();
            let title = cut(text(args, "message"), 200);
            self.emit(
                "arrived",
                &json!({
                    "id": result.get("id"),
                    "kind": "question",
                    "agent": id,
                    "from": from,
                    "title": title,
                }),
            );
        }
        answer(self, Ok(result));
    }

    fn attachable(&self, cwd: &str, file: &Value) -> Outcome<String> {
        let shown = file
            .as_str()
            .map_or_else(|| file.to_string(), str::to_owned);
        let full: PathBuf = fs::canonicalize(Path::new(cwd).join(&shown))?;
        if !fs::metadata(&full)?.is_file() {
            return fail(format!("Choose a regular file: {shown}"));
        }
        let full = full.to_string_lossy().into_owned();
        let launch = self.data.join("launch");
        let folders = [self.temp.to_string_lossy(), launch.to_string_lossy()];
        let folders: Vec<&str> = folders.iter().map(AsRef::as_ref).collect();
        if is_secret(&full, &self.home(), &folders) {
            return fail(format!("Blackseal won't attach credential files: {shown}"));
        }
        Ok(full)
    }

    fn send_to_user(&mut self, caller: &Caller, args: &Value) -> Outcome {
        let message = text(args, "message");
        if trim(message).is_empty() {
            return fail("Include a message for the user.");
        }
        let files = match args.get("files") {
            None => &[][..],
            Some(Value::Array(files)) => files,
            Some(_) => return fail("Pass files as a list of paths."),
        };
        if files.is_empty() {
            return fail("Reply in chat. Inbox is only for finished files for review.");
        }
        let files = files
            .iter()
            .take(ATTACHED)
            .map(|file| self.attachable(&caller.cwd, file))
            .collect::<Outcome<Vec<String>>>()?;
        let name = text(self.agent(&caller.agent)?, "name").to_owned();
        let title = match trim(text(args, "title")) {
            "" => trim(message).split('\n').next().unwrap_or_default(),
            title => title,
        };
        let (id, title) = (uuid(), cut(title, 150));
        let letter = json!({
            "id": id,
            "kind": "delivery",
            "from": name,
            "fromId": caller.agent,
            "title": title,
            "body": cut(message, 60_000),
            "files": files,
            "cwd": caller.cwd,
            "at": self.now,
            "read": false,
        });
        let event = json!({
            "id": id,
            "kind": "delivery",
            "agent": caller.agent,
            "from": name,
            "title": title,
        });
        self.store.mail.insert(0, letter);
        self.emit("arrived", &event);
        self.save();
        self.sync();
        Ok(json!({ "id": id, "to": "@user", "delivery": "Sent to the user’s Inbox." }))
    }
}
