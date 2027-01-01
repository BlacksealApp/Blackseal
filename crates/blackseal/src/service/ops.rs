use std::{fs, path::Path, process::Command, time::Duration};

use serde_json::{Map, Value, json};

use super::{Answer, Desk, Kind, Outcome, fail, folder_at, text, wakes::Wake};
use crate::{
    agents, files,
    process::Env,
    scope::Mode,
    text::{trim, units},
    workspace,
    worktree::{self, Worktree, capture},
};

const MAX_MESSAGE: usize = 100_000;
const FILES_SENT: usize = 20;
const IMAGES_SENT: usize = 10;
const PICTURES: [&str; 5] = ["png", "jpg", "jpeg", "gif", "webp"];
const LIST_REPOS: [&str; 4] = [
    "api",
    "user/repos?sort=pushed&per_page=60",
    "--jq",
    "map(.full_name)",
];
const REPOS_WAIT: Duration = Duration::from_secs(15);
const CLONE_WAIT: Duration = Duration::from_mins(3);
const GET_GH: &str = if cfg!(windows) {
    "Install the GitHub CLI first: winget install GitHub.cli, then gh auth login."
} else {
    "Install the GitHub CLI first: brew install gh, then gh auth login."
};

fn find_codex_rollout(dir: &Path, suffix: &str, depth: u8) -> Option<std::path::PathBuf> {
    if depth > 4 {
        return None;
    }
    let entries = fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            if let Some(found) = find_codex_rollout(&path, suffix, depth + 1) {
                return Some(found);
            }
        } else if path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.ends_with(suffix))
        {
            return Some(path);
        }
    }
    None
}

fn read_codex_child(sessions: &Path, child_id: &str) -> Value {
    let suffix = format!("-{child_id}.jsonl");
    let Some(file) = find_codex_rollout(sessions, &suffix, 0) else {
        return json!({ "available": false });
    };
    let Ok(raw) = fs::read_to_string(file) else {
        return json!({ "available": false });
    };
    let mut last_answer = String::new();
    let mut messages = Vec::new();
    let mut tools = Vec::new();
    let mut status = "running";
    for line in raw.lines() {
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let payload = entry.get("payload").unwrap_or(&Value::Null);
        let ptype = text(payload, "type");
        if ptype == "task_complete" {
            status = "completed";
            let msg = trim(text(payload, "last_agent_message"));
            if !msg.is_empty() {
                msg.clone_into(&mut last_answer);
            }
        } else if ptype == "function_call" {
            let name = text(payload, "name");
            if !name.is_empty() {
                if tools.len() >= 30 {
                    tools.remove(0);
                }
                tools.push(name.to_owned());
            }
        } else if ptype == "item_completed" {
            let item = payload.get("item").unwrap_or(&Value::Null);
            if text(item, "type") == "AgentMessage"
                && let Some(parts) = item.get("content").and_then(Value::as_array)
            {
                let text_out: String = parts
                    .iter()
                    .filter(|p| text(p, "type") == "Text")
                    .map(|p| text(p, "text"))
                    .collect::<Vec<_>>()
                    .join("\n");
                let cleaned = trim(&text_out);
                if !cleaned.is_empty() {
                    if messages.len() >= 12 {
                        messages.remove(0);
                    }
                    messages.push(cleaned.to_owned());
                    if text(item, "phase") == "final_answer" {
                        cleaned.clone_into(&mut last_answer);
                    }
                }
            }
        }
    }
    json!({
        "available": true,
        "status": status,
        "lastAnswer": last_answer,
        "messages": messages,
        "tools": tools,
    })
}

pub(super) struct Sending {
    pub chat: String,
    pub text: String,
    pub shown: String,
    pub files: Vec<Value>,
    pub images: Vec<String>,
    pub mode: Option<Mode>,
    pub fast: bool,
    pub client: Value,
    pub wake: Option<Wake>,
}

pub(super) fn yes(args: &Value, name: &str) -> bool {
    args.get(name) == Some(&Value::Bool(true))
}

pub(super) fn array<'a>(args: &'a Value, name: &str) -> &'a [Value] {
    args.get(name)
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

fn is_picture(file: &str) -> bool {
    let path = Path::new(file);
    let end = path.extension().and_then(|end| end.to_str());
    end.is_some_and(|end| PICTURES.iter().any(|known| end.eq_ignore_ascii_case(known)))
        && path.is_file()
}

fn run(exe: &Path, args: &[&str], env: &Env, wait: Duration) -> Option<Vec<u8>> {
    let mut command = Command::new(exe);
    command.args(args).env_clear().envs(env);
    let output = capture(&mut command, Some(wait)).ok()?;
    output.problem("gh").is_none().then_some(output.stdout)
}

fn repository(repo: &str) -> Option<&str> {
    let sound = |part: &str| {
        !part.is_empty()
            && part
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '.' | '_'))
    };
    let (owner, name) = repo.split_once('/')?;
    (sound(owner) && sound(name) && !repo.contains("..")).then_some(name)
}

impl Desk {
    pub(super) fn operate(&mut self, op: &str, args: &Value, answer: Answer) {
        let nothing = Value::Object(Map::new());
        let args = if args.is_object() { args } else { &nothing };
        if let Some(result) = self.read(op, args).or_else(|| self.respond(op, args)) {
            return answer(self, result);
        }
        if let Some(result) = self.change(op, args) {
            if result.is_ok() {
                self.save();
                if op == "addAgent" {
                    self.publish();
                } else {
                    self.sync();
                }
            }
            return answer(self, result);
        }
        self.slow(op, args, answer);
    }

    fn read(&mut self, op: &str, args: &Value) -> Option<Outcome> {
        let id = text(args, "id");
        Some(match op {
            "findTools" => {
                self.env.recheck();
                let snapshot = self.snapshot();
                self.sync();
                let installed = snapshot.pointer("/tools/installed");
                Ok(json!({ "installed": installed }))
            }
            "snapshot" => Ok(self.snapshot()),
            "mobileStatus" => Ok(self.mobile_status()),
            "peerJobs" => Ok(json!({ "jobs": self.peers.list() })),
            "brief" => self.own_brief(id),
            "notes" => Ok(self.notes()),
            "noteFile" => self.note_file(text(args, "name")),
            "chats" => self.chats(id),
            "suggestName" => {
                let except = Some(id).filter(|id| !id.is_empty());
                Ok(agents::suggest(&self.store.state, except).into())
            }
            "terminal" => Ok(self.attach_terminal(id)),
            "role" => self.role(text(args, "name")),
            "mailFile" => Ok(self.mail_file(id, args.get("n"))),
            "mailFileBytes" => Self::file_bytes_json(&self.mail_file(id, args.get("n"))),
            "previewFile" => {
                let file = self.previews.resolve(id, text(args, "path"));
                Ok(file.map_or(
                    Value::Null,
                    |file| json!({ "path": file, "opens": files::opens_directly(&file) }),
                ))
            }
            "previewFileBytes" => {
                let file = self.previews.resolve(id, text(args, "path"));
                Self::file_bytes_json(&file.map_or(Value::Null, |path| json!({ "path": path })))
            }
            "updateFolder" => Ok(self
                .launcher
                .source_folder(&self.store.state)
                .map(|folder| folder.to_string_lossy().into_owned())
                .into()),
            "preview" => {
                let on = crate::store::truthy(args.get("on"));
                self.preview(args, on)
            }
            "attach" => self.adopt(id, args),
            _ => return None,
        })
    }

    fn respond(&mut self, op: &str, args: &Value) -> Option<Outcome> {
        let (id, chat) = (text(args, "id"), text(args, "chat"));
        let done = |()| Value::Null;
        Some(match op {
            "openChat" => self.open_chat(id, chat),
            "earlierChat" => self.earlier_chat(id, chat),
            "newChat" => self.new_chat(id, array(args, "drafts")),
            "renameChat" => self.rename_chat(id, chat, text(args, "title")),
            "removeChat" => self.remove_chat(id, chat),
            "permit" => {
                if let Some(ask) = args.get("ask") {
                    self.permit(id, ask, yes(args, "allow"), text(args, "keep"));
                }
                Ok(Value::Null)
            }
            "plan" => self.set_plan(id, yes(args, "on")),
            "stop" => {
                self.stop_agent(id);
                Ok(Value::Null)
            }
            "releaseMessage" => self.release_message(id),
            "cancelReminder" => self.cancel_reminder(id),
            "cancelResume" => match self.agent(id) {
                Ok(_) => {
                    self.drop_resumes(id);
                    Ok(Value::Null)
                }
                Err(fault) => Err(fault),
            },
            "grant" => self
                .grant(&json!({ "agent": args.get("id"), "all": yes(args, "all") }))
                .map(done),
            "revoke" => {
                self.revoke();
                Ok(Value::Null)
            }
            _ => return None,
        })
    }

    fn slow(&mut self, op: &str, args: &Value, answer: Answer) {
        let id = text(args, "id");
        match op {
            "usage" => self.trend(answer),
            "openrouter" => self.openrouter(yes(args, "force"), answer),
            "worktreeStatus" => self.look_at_copy(id, answer, |copy| {
                let status = worktree::status(copy);
                Ok(status.map_or_else(
                    |error| json!({ "error": error.to_string() }),
                    |status| serde_json::to_value(status).unwrap_or_default(),
                ))
            }),
            "worktreeDiff" => self.look_at_copy(id, answer, |copy| {
                Ok(serde_json::to_value(worktree::diff(copy)?).unwrap_or_default())
            }),
            "changes" => self.review_changes(id, text(args, "repo"), yes(args, "quick"), answer),
            "revertFile" => self.revert_file(id, args, answer),
            "gitCommit" => self.git_commit(id, args, answer),
            "gitPush" => self.git_push(id, text(args, "repo"), answer),
            "pull" => self.git_pull(id, text(args, "repo"), answer),
            "commitDiff" => self.commit_diff(id, text(args, "repo"), text(args, "hash"), answer),
            "switchBranch" => self.switch_branch(id, text(args, "repo"), text(args, "branch"), yes(args, "create"), answer),
            "openPr" => self.open_pr(id, text(args, "repo"), text(args, "title"), text(args, "body"), answer),
            "checkConnections" => self.check_connections(answer),
            "refreshCatalog" => self.refresh_catalog(answer),
            "tailscaleStatus" => self.tailscale_status(answer),
            "tailscaleSend" => {
                self.tailscale_send_file(text(args, "file"), text(args, "device"), answer);
            }
            "tailscaleServeStart" => {
                let port = args
                    .get("port")
                    .and_then(Value::as_u64)
                    .and_then(|value| u16::try_from(value).ok())
                    .unwrap_or(0);
                self.tailscale_serve_start(port, answer);
            }
            "tailscaleServeStop" => self.tailscale_serve_stop(answer),
            "addPeer" => self.add_peer(args, answer),
            "testPeer" => self.test_peer(id, answer),
            "switchHost" => self.switch_host(args, answer),
            "subagentDetail" => self.subagent_detail(text(args, "source"), text(args, "childId"), answer),
            "repos" => self.repos(answer),
            "askHandoff" => self.ask_handoff(id, answer),
            "send" => match self.sending(args) {
                Ok(message) => self.send_chat(id, message, answer),
                Err(fault) => answer(self, Err(fault)),
            },
            "startTerminal" => {
                self.stop_follow(id);
                self.close_chat(id);
                self.start_terminal(id, (args.get("cols"), args.get("rows")), answer);
            }
            "assign" => self.assign(text(args, "text"), text(args, "to"), answer),
            "clone" => self.clone_repo(args, Self::kept(answer)),
            "worktreeOn" => self.worktree_on(id, Self::kept(answer)),
            "worktreeMerge" => self.worktree_merge(id, Self::kept(answer)),
            "reassign" => self.reassign(id, text(args, "to"), Self::kept(answer)),
            _ => answer(self, fail(format!("Unknown operation: {op}"))),
        }
    }

    fn kept(answer: Answer) -> Answer {
        Box::new(move |desk, result| {
            if result.is_ok() {
                desk.save();
                desk.sync();
            }
            answer(desk, result);
        })
    }

    fn own_brief(&mut self, id: &str) -> Outcome {
        let name = format!("Briefs/{}", text(self.agent(id)?, "name"));
        let root = self.setting("brainRoot").to_owned();
        let args = json!({ "action": "brief", "name": name });
        Ok(self.brain.tool(&root, &args)?)
    }

    fn role(&self, name: &str) -> Outcome {
        let name = agents::valid_role(name)?;
        let file = agents::role_path(Path::new(self.setting("brainRoot")), &name);
        let bytes = fs::read(file)?;
        Ok(json!({ "name": name, "text": String::from_utf8_lossy(&bytes) }))
    }

    pub(super) fn mime_for(path: &Path) -> &'static str {
        let ext = path
            .extension()
            .and_then(|value| value.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase();
        match ext.as_str() {
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "gif" => "image/gif",
            "webp" => "image/webp",
            "svg" => "image/svg+xml",
            "heic" => "image/heic",
            "bmp" => "image/bmp",
            "mp4" | "m4v" => "video/mp4",
            "mov" => "video/quicktime",
            "webm" => "video/webm",
            "mp3" => "audio/mpeg",
            "wav" => "audio/wav",
            "m4a" => "audio/mp4",
            "pdf" => "application/pdf",
            "txt" | "md" | "log" | "json" | "csv" => "text/plain; charset=utf-8",
            "html" | "htm" => "text/html; charset=utf-8",
            "glb" => "model/gltf-binary",
            "gltf" => "model/gltf+json",
            "usdz" => "model/vnd.usdz+zip",
            "stl" => "model/stl",
            _ => "application/octet-stream",
        }
    }

    fn file_bytes_json(found: &Value) -> Outcome {
        use base64::{Engine, engine::general_purpose::STANDARD};
        let path_str = text(found, "path");
        if path_str.is_empty() {
            return Ok(Value::Null);
        }
        let path = Path::new(path_str);
        let meta = fs::metadata(path)?;
        if !meta.is_file() || meta.len() > 25 * 1024 * 1024 {
            return Ok(Value::Null);
        }
        let bytes = fs::read(path)?;
        let mime = Self::mime_for(path);
        let name = path
            .file_name()
            .and_then(|value| value.to_str())
            .unwrap_or_default();
        Ok(json!({
            "name": name,
            "mime": mime,
            "data": STANDARD.encode(bytes),
        }))
    }

    pub(super) fn mail_file(&self, id: &str, n: Option<&Value>) -> Value {
        let place = n
            .and_then(Value::as_u64)
            .and_then(|n| usize::try_from(n).ok());
        let file = self
            .letter(id)
            .zip(place)
            .and_then(|(letter, n)| letter.get("files")?.get(n)?.as_str());
        let sound = |file: &&str| {
            let real = fs::canonicalize(file);
            real.is_ok_and(|real| real == Path::new(file) && real.is_file())
        };
        file.filter(sound).map_or(
            Value::Null,
            |file| json!({ "path": file, "exists": true, "opens": files::opens_directly(file) }),
        )
    }

    fn adopt(&self, id: &str, args: &Value) -> Outcome {
        let root = if id.is_empty() {
            self.setting("cwd").to_owned()
        } else {
            workspace::working_directory(&self.store.state, self.agent(id)?)?
        };
        let files = files::adopt(&root, array(args, "paths"), array(args, "blobs"))?;
        Ok(serde_json::to_value(files).unwrap_or_default())
    }

    fn sending(&self, args: &Value) -> Outcome<Sending> {
        let message = text(args, "text");
        if trim(message).is_empty() || units(message) > MAX_MESSAGE {
            return fail("Enter a message up to 100,000 characters.");
        }
        let shown = args.get("shown").and_then(Value::as_str);
        let images = array(args, "images").iter().filter_map(Value::as_str);
        let mode = Mode::named(args.get("mode").and_then(Value::as_str));
        Ok(Sending {
            chat: text(args, "chat").to_owned(),
            text: message.to_owned(),
            shown: shown.unwrap_or(message).to_owned(),
            files: array(args, "files")
                .iter()
                .take(FILES_SENT)
                .cloned()
                .collect(),
            images: images
                .filter(|file| is_picture(file))
                .take(IMAGES_SENT)
                .map(str::to_owned)
                .collect(),
            mode: mode.filter(|_| self.on("usagePilot")),
            fast: yes(args, "fast"),
            client: args.get("client").cloned().unwrap_or_default(),
            wake: None,
        })
    }

    fn stop_agent(&mut self, id: &str) {
        self.stop_advisors_of(id);
        match self.job(id).map(|job| (&job.kind, job.life.clone())) {
            Some((Kind::Chat { .. } | Kind::Follow, _)) => self.stop_chat(id),
            Some((Kind::Terminal, life)) => {
                let _ = life.hang_up();
            }
            _ => {}
        }
    }

    fn copy_of(&self, id: &str) -> Outcome<Option<Worktree>> {
        let copy = self.agent(id)?.get("worktree");
        Ok(copy.and_then(|copy| serde_json::from_value(copy.clone()).ok()))
    }

    fn look_at_copy(
        &mut self,
        id: &str,
        answer: Answer,
        look: impl FnOnce(&Worktree) -> Outcome + Send + 'static,
    ) {
        match self.copy_of(id) {
            Ok(Some(copy)) => self.work(move || look(&copy), |desk, found| answer(desk, found)),
            Ok(None) => answer(self, Ok(Value::Null)),
            Err(fault) => answer(self, Err(fault)),
        }
    }

    fn subagent_detail(&mut self, source: &str, child_id: &str, answer: Answer) {
        if source != "codex"
            || child_id.len() < 8
            || child_id.len() > 80
            || !child_id
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_'))
        {
            return answer(self, Ok(json!({ "available": false })));
        }
        let sessions = self.codex_home().join("sessions");
        let child_id = child_id.to_owned();
        self.work(
            move || Ok::<_, std::io::Error>(read_codex_child(&sessions, &child_id)),
            |desk, detail| answer(desk, detail.map_err(Into::into)),
        );
    }

    fn repos(&mut self, answer: Answer) {
        let Some(gh) = self.env.binary("gh") else {
            return answer(self, fail(GET_GH));
        };
        let env = self.env.cli();
        self.work(
            move || run(&gh, &LIST_REPOS, &env, REPOS_WAIT),
            |desk, found| {
                let list = found.and_then(|found| serde_json::from_slice(&found).ok());
                let list = list.map_or_else(
                    || fail("Check GitHub CLI sign-in and connectivity."),
                    Ok::<Value, _>,
                );
                answer(desk, list);
            },
        );
    }

    fn clone_repo(&mut self, args: &Value, answer: Answer) {
        let repo = text(args, "repo").to_owned();
        let planned = (|| {
            let Some(name) = repository(&repo) else {
                return fail("Choose a repository first.");
            };
            let target = Path::new(&folder_at(text(args, "parent"))?).join(name);
            if target.exists() {
                return fail("Folder already exists. Open it instead.");
            }
            match self.env.binary("gh") {
                Some(gh) => Ok((gh, target.to_string_lossy().into_owned())),
                None => fail(GET_GH),
            }
        })();
        let (gh, target) = match planned {
            Ok(planned) => planned,
            Err(fault) => return answer(self, Err(fault)),
        };
        let (env, folder) = (self.env.cli(), target.clone());
        self.work(
            move || run(&gh, &["repo", "clone", &repo, &target], &env, CLONE_WAIT).is_some(),
            move |desk, cloned| {
                let result = if cloned {
                    desk.set_folder(&folder).map(|()| Value::Null)
                } else {
                    fail("GitHub clone failed. Check authentication and folder permissions.")
                };
                answer(desk, result);
            },
        );
    }

    fn worktree_on(&mut self, id: &str, answer: Answer) {
        let planned = self.idle(id).cloned().and_then(|mut pane| {
            if let Some(pane) = pane.as_object_mut() {
                pane.shift_remove("worktree");
            }
            let dir = workspace::working_directory(&self.store.state, &pane)?;
            Ok((dir, text(&pane, "name").to_owned()))
        });
        let (dir, name) = match planned {
            Ok(planned) => planned,
            Err(fault) => return answer(self, Err(fault)),
        };
        let (id, agent) = (id.to_owned(), id.to_owned());
        let data = self.data.to_string_lossy().into_owned();
        self.work(
            move || worktree::create(&data, &dir, &name, &id),
            move |desk, made| {
                let result = match made {
                    Ok(made) => {
                        let made = serde_json::to_value(made).unwrap_or_default();
                        if let Some(pane) = desk.agent_mut(&agent) {
                            pane.insert("worktree".into(), made);
                        }
                        desk.close_chat(&agent);
                        desk.leave_chat(&agent);
                        Ok(Value::Null)
                    }
                    Err(error) => Err(error.into()),
                };
                answer(desk, result);
            },
        );
    }

    fn review_target(&self, id: &str, repo: &str) -> Outcome<(String, Option<Worktree>)> {
        if !repo.is_empty() {
            let clean = crate::store::clean_path(std::path::PathBuf::from(repo));
            let dir = clean.to_string_lossy().into_owned();
            return Ok((dir, None));
        }
        let pane = self.agent(id)?;
        let copy = self.copy_of(id)?;
        let dir = copy.as_ref().map_or_else(
            || workspace::working_directory(&self.store.state, pane),
            |copy| Ok(copy.path.clone()),
        )?;
        Ok((dir, copy))
    }

    fn known_repo_candidates(&self) -> Vec<String> {
        let mut dirs = Vec::new();
        if let Some(root) = self
            .store
            .state
            .get("folder")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            dirs.push(root.to_owned());
        }
        if let Some(panes) = self.store.state.get("panes").and_then(Value::as_array) {
            for pane in panes {
                if let Ok(dir) = workspace::working_directory(&self.store.state, pane) {
                    dirs.push(dir);
                }
            }
        }
        dirs
    }

    fn review_changes(&mut self, id: &str, repo: &str, quick: bool, answer: Answer) {
        let (dir, copy) = match self.review_target(id, repo) {
            Ok(target) => target,
            Err(fault) => return answer(self, Err(fault)),
        };
        let has_gh = self.env.binary("gh").is_some();
        let candidates = if quick {
            Vec::new()
        } else {
            self.known_repo_candidates()
        };
        self.work(
            move || {
                let target = copy.as_ref().map_or(dir.as_str(), |item| item.path.as_str());
                if worktree::root(target).is_none() {
                    return Ok::<_, std::io::Error>(None);
                }
                let review = worktree::folder_review(&dir, copy.as_ref())?;
                if quick {
                    return Ok(Some((review, None)));
                }
                let mut visited = std::collections::BTreeSet::new();
                let mut seen = std::collections::BTreeSet::new();
                let mut known = Vec::new();
                for candidate in candidates.into_iter().chain(std::iter::once(dir)) {
                    let norm = crate::store::clean_path(std::path::PathBuf::from(&candidate))
                        .to_string_lossy()
                        .into_owned();
                    if !visited.insert(norm) || seen.contains(&candidate) {
                        continue;
                    }
                    let mut expanded = worktree::worktree_paths(&candidate);
                    if expanded.is_empty() {
                        expanded.push(candidate);
                    }
                    for path in expanded {
                        if seen.contains(&path) {
                            continue;
                        }
                        if let Some(summary) = worktree::repo_summary(&path)
                            && seen.insert(summary.path.clone())
                        {
                            known.push(summary);
                        }
                    }
                }
                known.sort_by_key(|a| (a.folder.to_lowercase(), a.branch.to_lowercase()));
                Ok(Some((review, Some(known))))
            },
            move |desk, review| {
                let result = review
                    .map(|found| {
                        let Some((review, known)) = found else {
                            return Value::Null;
                        };
                        let mut value = serde_json::to_value(review).unwrap_or_default();
                        if let Some(map) = value.as_object_mut() {
                            map.insert("gh".into(), json!(has_gh));
                            if let Some(known) = known {
                                map.insert("knownRepos".into(), json!(known));
                            }
                        }
                        value
                    })
                    .map_err(Into::into);
                answer(desk, result);
            },
        );
    }

    fn revert_file(&mut self, id: &str, args: &Value, answer: Answer) {
        let (dir, _) = match self.review_target(id, text(args, "repo")) {
            Ok(target) => target,
            Err(fault) => return answer(self, Err(fault)),
        };
        let file = text(args, "file").to_owned();
        let fresh = yes(args, "fresh");
        self.work(
            move || worktree::revert_file(&dir, &file, fresh),
            |desk, reverted| answer(desk, reverted.map(|()| Value::Null).map_err(Into::into)),
        );
    }

    fn git_commit(&mut self, id: &str, args: &Value, answer: Answer) {
        let (dir, _) = match self.review_target(id, text(args, "repo")) {
            Ok(target) => target,
            Err(fault) => return answer(self, Err(fault)),
        };
        let message = text(args, "message").to_owned();
        let files: Vec<String> = args
            .get("files")
            .and_then(Value::as_array)
            .map_or_default(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect()
            });
        self.work(
            move || worktree::commit_files(&dir, &message, &files),
            |desk, committed| {
                answer(
                    desk,
                    committed
                        .map(|commit| json!({ "commit": commit }))
                        .map_err(Into::into),
                );
            },
        );
    }

    fn git_pull(&mut self, id: &str, repo: &str, answer: Answer) {
        let (dir, _) = match self.review_target(id, repo) {
            Ok(target) => target,
            Err(fault) => return answer(self, Err(fault)),
        };
        self.work(
            move || worktree::pull(&dir),
            |desk, pulled| {
                answer(
                    desk,
                    pulled
                        .map(|output| json!({ "output": output }))
                        .map_err(Into::into),
                );
            },
        );
    }

    fn commit_diff(&mut self, id: &str, repo: &str, hash: &str, answer: Answer) {
        let (dir, _) = match self.review_target(id, repo) {
            Ok(target) => target,
            Err(fault) => return answer(self, Err(fault)),
        };
        let hash = hash.to_owned();
        self.work(
            move || worktree::commit_diff(&dir, &hash),
            |desk, patch| {
                answer(
                    desk,
                    patch
                        .map(|patch| json!({ "patch": patch }))
                        .map_err(Into::into),
                );
            },
        );
    }

    fn git_push(&mut self, id: &str, repo: &str, answer: Answer) {
        let (dir, _) = match self.review_target(id, repo) {
            Ok(target) => target,
            Err(fault) => return answer(self, Err(fault)),
        };
        self.work(
            move || worktree::push(&dir),
            |desk, pushed| {
                answer(
                    desk,
                    pushed
                        .map(|branch| json!({ "branch": branch }))
                        .map_err(Into::into),
                );
            },
        );
    }

    fn switch_branch(&mut self, id: &str, repo: &str, branch: &str, create: bool, answer: Answer) {
        let (dir, _) = match self.review_target(id, repo) {
            Ok(target) => target,
            Err(fault) => return answer(self, Err(fault)),
        };
        let branch = branch.to_owned();
        self.work(
            move || worktree::switch_branch(&dir, &branch, create),
            |desk, switched| {
                answer(
                    desk,
                    switched
                        .map(|branch| json!({ "branch": branch }))
                        .map_err(Into::into),
                );
            },
        );
    }

    fn open_pr(&mut self, id: &str, repo: &str, title: &str, body: &str, answer: Answer) {
        let Some(gh) = self.env.binary("gh") else {
            return answer(self, fail(GET_GH));
        };
        let (dir, copy) = match self.review_target(id, repo) {
            Ok(target) => target,
            Err(fault) => return answer(self, Err(fault)),
        };
        let (title, body, base, env) = (
            title.to_owned(),
            body.to_owned(),
            copy.map(|copy| copy.base),
            self.env.cli(),
        );
        self.work(
            move || worktree::open_pr(&dir, &title, &body, base.as_deref(), &gh, &env),
            |desk, opened| {
                answer(
                    desk,
                    opened
                        .map(|url| json!({ "url": url }))
                        .map_err(Into::into),
                );
            },
        );
    }

    fn worktree_merge(&mut self, id: &str, answer: Answer) {
        let copy = match self.idle(id).map(|_| ()).and_then(|()| self.copy_of(id)) {
            Ok(Some(copy)) => copy,
            Ok(None) => return answer(self, fail("This agent isn't on a separate copy.")),
            Err(fault) => return answer(self, Err(fault)),
        };
        let check = text(self.state("checks"), &copy.repo).to_owned();
        let turn = self.merging.clone();
        self.work(
            move || {
                let turn = turn.lock();
                let merged = worktree::merge(&copy, &check);
                drop(turn);
                merged
            },
            |desk, merged| {
                let merged = merged
                    .map(|merged| serde_json::to_value(merged).unwrap_or_default())
                    .map_err(Into::into);
                answer(desk, merged);
            },
        );
    }
}
