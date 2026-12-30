use std::{collections::BTreeSet, fs, io::Write as _, path::Path};

use serde_json::{Map, Value, json};

use super::{
    Desk, Kind, Outcome, chatty, fail, folder_at,
    ops::{array, yes},
    text,
};
use crate::{
    agents, docket, keybinds,
    limits::{float, json_number, rounded},
    openrouter::valid_budget,
    providers::{Places, discover, valid},
    store::{private, truthy},
    text::{trim, units},
    workspace,
};

const MAX_AGENTS: usize = 24;
const ROLES: usize = 6;
const ROLE_CHARS: usize = 20_000;
const PREF_CHARS: usize = 60_000;
const COMMAND_CHARS: usize = 500;
const CHECK_CHARS: usize = 300;
const PROVIDERS: [&str; 8] = [
    "claude",
    "codex",
    "antigravity",
    "openrouter",
    "local",
    "command",
    "shell",
    "bot",
];
const PRESETS: [&str; 4] = ["llamacpp", "strata", "basalt", "ollama"];
const ASSIGN: [&str; 4] = ["any", "same", "below", "solo"];
const EFFORTS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];
const FLAGS: [&str; 7] = [
    "usagePilot",
    "claudeCodingTools",
    "delegateSame",
    "delegateUp",
    "escStops",
    "autoWorktree",
    "autoCloseDelegated",
];
const LOCKED: &str = if cfg!(windows) {
    "Windows couldn't open its secure storage. Sign in again."
} else {
    "Unlock your Mac Keychain first."
};

struct Configured {
    provider: String,
    model: String,
    effort: String,
    endpoint: Option<Value>,
    command: Option<String>,
}

fn named(name: &str, extra: &str, most: usize) -> bool {
    (1..=most).contains(&name.len())
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || extra.contains(c))
}

fn is_model(model: &str) -> bool {
    let plain = model.strip_suffix("[1m]").unwrap_or(model);
    plain.starts_with(|c: char| c.is_ascii_alphanumeric())
        && model.len() <= 100
        && named(plain, "._:/-", 100)
}

fn server_address(value: &str) -> Option<String> {
    let value = trim(value);
    let value = if value.is_empty() {
        "http://127.0.0.1:8080"
    } else {
        value
    };
    let (scheme, rest) = value.split_once("://")?;
    let scheme = scheme.to_ascii_lowercase();
    let usual = match scheme.as_str() {
        "http" => ":80",
        "https" => ":443",
        _ => return None,
    };
    let rest = rest.split('#').next()?;
    let host = rest.strip_suffix('/').unwrap_or(rest).to_ascii_lowercase();
    let (name, port) = match host.rfind(':') {
        Some(place) if !host.ends_with(']') => host.split_at(place),
        _ => (host.as_str(), ""),
    };
    let bracketed = name
        .strip_prefix('[')
        .and_then(|name| name.strip_suffix(']'));
    let sound = bracketed.map_or_else(
        || named(name, ".-_", 253),
        |name| name.contains(':') && named(name, ":.", 45),
    );
    let digits = port.strip_prefix(':').unwrap_or_default();
    let fits = digits.is_empty()
        || digits.bytes().all(|digit| digit.is_ascii_digit()) && digits.parse::<u16>().is_ok();
    let port = if port == usual || digits.is_empty() {
        ""
    } else {
        port
    };
    (sound && fits).then(|| format!("{scheme}://{name}{port}"))
}

fn look(value: Option<&Value>) -> Option<Value> {
    let value = value?;
    let icon = Some(text(value, "icon")).filter(|icon| {
        (1..=40).contains(&icon.len())
            && icon
                .chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
    });
    let color = Some(text(value, "color")).filter(|color| {
        color.strip_prefix('#').map_or_else(
            || (2..=20).contains(&color.len()) && color.chars().all(|c| c.is_ascii_alphabetic()),
            |hex| hex.len() == 6 && hex.chars().all(|c| c.is_ascii_hexdigit()),
        )
    });
    (icon.is_some() || color.is_some()).then(|| json!({ "icon": icon, "color": color }))
}

fn level(value: Option<&Value>) -> Option<&Value> {
    value.filter(|value| matches!(value.as_f64(), Some(level) if [1.0, 2.0, 3.0].contains(&level)))
}

fn rule(args: &Value, name: &str) -> Option<Value> {
    let rule = text(args, name);
    ASSIGN.contains(&rule).then(|| rule.into())
}

fn put(pane: &mut Map<String, Value>, name: &str, value: Option<Value>) {
    match value {
        Some(value) => {
            pane.insert(name.to_owned(), value);
        }
        None => {
            pane.shift_remove(name);
        }
    }
}

fn within(value: Option<&Value>, low: f64, high: f64) -> Option<Value> {
    let value = value?.as_f64()?;
    Some(json_number(rounded(value).clamp(low, high)))
}

impl Desk {
    pub(super) fn change(&mut self, op: &str, args: &Value) -> Option<Outcome> {
        if let Some(result) = self.change_agent(op, args) {
            return Some(result);
        }
        let id = text(args, "id");
        let nothing = match op {
            "saveNote" => return Some(self.save_note(args)),
            "renameNote" => return Some(self.rename_note(args)),
            "removeNote" => return Some(self.remove_note(args)),
            "restoreNote" => return Some(self.restore_note(args)),
            "createBot" => return Some(self.create_bot(args)),
            "rotateBotToken" => return Some(self.rotate_bot_token(id)),
            "rotateRemoteToken" => return Some(Ok(self.rotate_remote_token())),
            "createPairCode" => return Some(Ok(self.create_pair_code())),
            "removePeer" => return Some(self.remove_peer(id)),
            "cancelPeerJob" => return Some(self.peers.cancel(id).map_err(Into::into)),
            "stopAllPeerJobs" => return Some(Ok(json!({ "stopped": self.peers.stop_all() }))),
            "setPeerWorkDir" => return Some(self.set_peer_work_dir(text(args, "path")).map(|()| json!({ "workDir": self.peer_work_dir().to_string_lossy() }))),
            "mobileSet" => {
                let bind = args.get("bind").and_then(Value::as_str);
                let port = args
                    .get("port")
                    .and_then(Value::as_u64)
                    .and_then(|value| u16::try_from(value).ok());
                return Some(self.mobile_set(yes(args, "enabled"), bind, port));
            }
            "mobileRotateToken" => return Some(Ok(self.mobile_rotate_token())),
            "clearActivity" => return Some(Ok(self.clear_activity(args))),
            "respondAccess" => return Some(self.respond_access(args)),
            "revokeAccess" => {
                self.revoke_access(id, text(args, "grantId")).ok()?;
                Ok(())
            }
            "createRole" => {
                let root = Path::new(self.setting("brainRoot"));
                let made = agents::create_role(root, text(args, "name"));
                return Some(made.map(Value::from).map_err(Into::into));
            }
            "setBrain" => self.set_brain(text(args, "path")),
            "setFolder" => self.set_folder(text(args, "path")),
            "forgetProject" => {
                let gone = args.get("path");
                self.edit_list("projects", |all| all.retain(|one| Some(one) != gone));
                Ok(())
            }
            "saveRole" => self.save_role(text(args, "name"), args.get("text")),
            "removeRole" => self.remove_role(text(args, "name")),
            "docketAdd"
            | "docketMark"
            | "docketEdit"
            | "docketRemove"
            | "docketClear"
            | "docketMove"
            | "docketFolderAdd"
            | "docketFolderRename"
            | "docketFolderRemove"
            | "docketFolderToggle"
            | "docketFolderOrder" => self.change_docket(op, args),
            "pref" => self.set_pref(text(args, "key"), args.get("value")),
            "setting" => {
                self.set_settings(args);
                Ok(())
            }
            "setKeybind" => {
                let made = keybinds::set(self.store.state.get("keybinds"), id, args.get("combo"));
                self.keep_keybinds(made)
            }
            "resetKeybinds" => {
                let only = Some(id).filter(|id| !id.is_empty());
                let made = keybinds::reset(self.store.state.get("keybinds"), only);
                self.keep_keybinds(made)
            }
            "saveKey" => {
                self.save_key(text(args, "sealed"), args.get("plain"));
                Ok(())
            }
            "openrouterBudget" => match valid_budget(args) {
                Ok(budget) => {
                    let budget = serde_json::to_value(budget).unwrap_or_default();
                    self.store.state.insert("openrouterBudget".into(), budget);
                    Ok(())
                }
                Err(error) => Err(error.into()),
            },
            "addServer" => self.add_server(args),
            "removeServer" => {
                self.remove_server(text(args, "name"));
                Ok(())
            }
            "answer" => self.answer_question(args),
            "markRead" | "archive" | "removeMail" => {
                self.change_mail(op, args);
                Ok(())
            }
            "updateSource" => folder_at(text(args, "path")).map(|dir| {
                self.store.state.insert("updateSource".into(), dir.into());
            }),
            _ => return None,
        };
        Some(nothing.map(|()| Value::Null))
    }

    fn change_agent(&mut self, op: &str, args: &Value) -> Option<Outcome> {
        let id = text(args, "id");
        let known = matches!(
            op,
            "removeAgent"
                | "configure"
                | "model"
                | "renameAgent"
                | "look"
                | "roles"
                | "level"
                | "assignRule"
                | "resumeRule"
                | "subagentLimit"
                | "addSubagent"
                | "updateSubagent"
                | "removeSubagent"
                | "toggleServer"
                | "agentFolder"
                | "worktreeOff"
                | "worktreeCheck"
        );
        if op == "addAgent" {
            return Some(self.add_agent(args));
        }
        if op == "used" {
            let now = self.now;
            if let Some(pane) = self.agent_mut(id) {
                pane.insert("usedAt".into(), now.into());
            }
            return Some(Ok(Value::Null));
        }
        if !known {
            return None;
        }
        let pane = match self.agent(id) {
            Ok(pane) => pane.clone(),
            Err(fault) => return Some(Err(fault)),
        };
        let done = match op {
            "removeAgent" => {
                self.remove_agent(id, text(&pane, "name"));
                Ok(())
            }
            "configure" if args.get("provider").is_none() => Ok(()),
            "configure" => self
                .configured(Some(&pane), args)
                .map(|made| self.edit_pane(id, |pane| made.apply(pane))),
            "model" => self.set_model(&pane, args),
            "renameAgent" => self.rename_agent(id, text(&pane, "name"), text(args, "name")),
            "look" => {
                self.edit_pane(id, |pane| put(pane, "look", look(args.get("look"))));
                Ok(())
            }
            "roles" => self.known_roles(args).map(|roles| {
                self.edit_pane(id, |pane| put(pane, "roles", Some(roles)));
            }),
            "level" => {
                let tier = level(args.get("tier")).cloned();
                self.edit_pane(id, |pane| put(pane, "tier", tier));
                Ok(())
            }
            "assignRule" => {
                self.edit_pane(id, |pane| put(pane, "assign", rule(args, "rule")));
                Ok(())
            }
            "resumeRule" => {
                self.set_resumes(yes(args, "on"), Some(id));
                Ok(())
            }
            "subagentLimit" => {
                let limit = agents::normalize_subagent_limit(args.get("limit"));
                self.edit_pane(id, |pane| put(pane, "maxSubagents", limit));
                Ok(())
            }
            "addSubagent" => match self.agent_mut(id) {
                Some(pane) => agents::add_subagent(pane, args)
                    .map(|_| ())
                    .map_err(Into::into),
                None => fail("That agent doesn't exist."),
            },
            "updateSubagent" => match self.agent_mut(id) {
                Some(pane) => agents::update_subagent(pane, args)
                    .map(|_| ())
                    .map_err(Into::into),
                None => fail("That agent doesn't exist."),
            },
            "removeSubagent" => {
                let target = text(args, "subagentId").to_owned();
                match self.agent_mut(id) {
                    Some(pane) => agents::remove_subagent(pane, &target).map_err(Into::into),
                    None => fail("That agent doesn't exist."),
                }
            }
            "toggleServer" => self.toggle_server(&pane, text(args, "name")),
            "worktreeCheck" => self.set_check(&pane, args.get("command")),
            _ => self.move_agent(op, id, args),
        };
        Some(done.map(|()| Value::Null))
    }

    pub(super) fn edit_pane(&mut self, id: &str, edit: impl FnOnce(&mut Map<String, Value>)) {
        if let Some(pane) = self.agent_mut(id) {
            edit(pane);
        }
    }

    pub(super) fn idle(&self, id: &str) -> Outcome<&Value> {
        let pane = self.agent(id)?;
        if self.job(id).is_some() {
            return fail(format!("Stop {} first.", text(pane, "name")));
        }
        Ok(pane)
    }

    fn move_agent(&mut self, op: &str, id: &str, args: &Value) -> Outcome<()> {
        self.idle(id)?;
        if op == "agentFolder" {
            let dir = match text(args, "path") {
                "" => String::new(),
                dir => folder_at(dir)?,
            };
            self.remember_project(&dir);
            self.edit_pane(id, |pane| put(pane, "cwd", Some(dir.into())));
        }
        self.edit_pane(id, |pane| put(pane, "worktree", None));
        self.close_chat(id);
        self.leave_chat(id);
        Ok(())
    }

    fn check_model(
        &self,
        model: &str,
        provider: &str,
        endpoint: Option<&Value>,
    ) -> Outcome<String> {
        let model = trim(model);
        if !model.is_empty() && !is_model(model) {
            return fail("Enter a valid model ID without spaces.");
        }
        if let Some(endpoint) = endpoint {
            if self.env.binary(provider).is_none() {
                let name = if provider == "codex" {
                    "Codex"
                } else {
                    "Claude Code"
                };
                return fail(format!("Install {name} to run this model."));
            }
            if model.is_empty() && (provider == "codex" || text(endpoint, "kind") == "openrouter") {
                return fail("Choose a model.");
            }
        }
        Ok(model.to_owned())
    }

    fn configured(&self, pane: Option<&Value>, args: &Value) -> Outcome<Configured> {
        let chosen = text(args, "provider");
        if !PROVIDERS.contains(&chosen) {
            return fail("Choose a provider.");
        }
        let (command, serve) = (trim(text(args, "command")), trim(text(args, "serve")));
        if chosen == "command" && (command.is_empty() || units(command) > COMMAND_CHARS) {
            return fail("Enter the command that starts this agent.");
        }
        if units(serve) > COMMAND_CHARS {
            return fail("Keep the start command under 500 characters.");
        }
        let endpoint = match chosen {
            "openrouter" => Some(json!({ "kind": chosen })),
            "local" => {
                let Some(url) = server_address(text(args, "url")) else {
                    return fail("Enter a server address like http://127.0.0.1:8080, without /v1.");
                };
                let preset = Some(text(args, "preset")).filter(|preset| PRESETS.contains(preset));
                let mut endpoint = Map::new();
                endpoint.insert("kind".into(), chosen.into());
                endpoint.insert("preset".into(), preset.unwrap_or("other").into());
                endpoint.insert("url".into(), url.into());
                if !serve.is_empty() {
                    endpoint.insert("serve".into(), serve.into());
                }
                Some(endpoint.into())
            }
            _ => None,
        };
        let provider = match (&endpoint, text(args, "harness")) {
            (Some(_), "codex") => "codex",
            (Some(_), _) => "claude",
            (None, _) => chosen,
        };
        if let Some(pane) = pane.filter(|pane| self.job(text(pane, "id")).is_some()) {
            let now = pane.get("endpoint").filter(|endpoint| !endpoint.is_null());
            if provider != text(pane, "provider") || endpoint.as_ref() != now {
                let name = text(pane, "name");
                return fail(format!("Stop {name} before changing its provider."));
            }
        }
        let effort = text(args, "effort");
        Ok(Configured {
            model: self.check_model(text(args, "model"), provider, endpoint.as_ref())?,
            effort: Some(effort)
                .filter(|effort| EFFORTS.contains(effort))
                .unwrap_or_default()
                .to_owned(),
            provider: provider.to_owned(),
            command: (chosen == "command").then(|| command.to_owned()),
            endpoint,
        })
    }

    fn set_model(&mut self, pane: &Value, args: &Value) -> Outcome<()> {
        let given = |name: &str| {
            let value = args.get(name).filter(|value| !value.is_null());
            value.map_or_else(
                || text(pane, name),
                |value| value.as_str().unwrap_or_default(),
            )
        };
        let endpoint = pane.get("endpoint").filter(|endpoint| !endpoint.is_null());
        let model = self.check_model(given("model"), text(pane, "provider"), endpoint)?;
        let effort = Some(given("effort")).filter(|effort| EFFORTS.contains(effort));
        let effort = effort.unwrap_or_default();
        self.edit_pane(text(pane, "id"), |pane| {
            pane.insert("model".into(), model.into());
            pane.insert("effort".into(), effort.into());
        });
        Ok(())
    }

    pub(super) fn known_roles(&self, args: &Value) -> Outcome<Value> {
        let root = Path::new(self.setting("brainRoot"));
        let mut roles: Vec<String> = Vec::new();
        for role in array(args, "roles") {
            let role = agents::valid_role(role.as_str().unwrap_or_default())?;
            if !roles.contains(&role) {
                roles.push(role);
            }
        }
        roles.retain(|role| agents::role_path(root, role).exists());
        roles.truncate(ROLES);
        Ok(roles.into())
    }

    fn add_agent(&mut self, args: &Value) -> Outcome {
        if self.panes().len() >= MAX_AGENTS {
            return fail(format!(
                "Blackseal runs up to {MAX_AGENTS} agents. Delete one first."
            ));
        }
        let name = match text(args, "name") {
            "" => agents::suggest(&self.store.state, None),
            name => name.to_owned(),
        };
        let id = agents::new_id();
        let mut pane = Map::new();
        pane.insert("id".into(), id.clone().into());
        let name = agents::valid_name(&self.store.state, &name, None)?;
        pane.insert("name".into(), name.into());
        pane.insert("roles".into(), self.known_roles(args)?);
        pane.insert("enabled".into(), json!([]));
        pane.insert("model".into(), "".into());
        let cwd = match text(args, "folder") {
            "" => String::new(),
            dir => folder_at(dir)?,
        };
        pane.insert("cwd".into(), cwd.into());
        self.configured(None, args)?.apply(&mut pane);
        for (name, value) in [
            ("tier", level(args.get("tier")).cloned()),
            ("assign", rule(args, "assign")),
            ("look", look(args.get("look"))),
        ] {
            put(&mut pane, name, value);
        }
        self.edit_list("panes", |panes| panes.push(pane.into()));
        if workspace::owns_brain(&self.store.state) {
            agents::seed_briefs(&self.store.state);
        }
        self.learn_tools();
        Ok(json!({ "id": id }))
    }

    fn remove_agent(&mut self, id: &str, name: &str) {
        self.stop_advisors_of(id);
        self.release_control(id);
        self.close_preview(id);
        if let Some(job) = self.job(id) {
            let (serial, life) = (job.serial, job.life.clone());
            match job.kind {
                Kind::Advisor { .. } => self.stop_advice(serial),
                Kind::Terminal => {
                    let _ = life.hang_up();
                }
                _ => {}
            }
            self.drop_job(serial);
        }
        self.forget_chats(id);
        self.forget_terminal(id);
        docket::forget(&mut self.store.state, id);
        self.edit_list("panes", |panes| panes.retain(|pane| text(pane, "id") != id));
        self.edit_list("timers", |timers| {
            timers.retain(|timer| text(timer, "toId") != id);
        });
        for letter in &mut self.store.mail {
            let open = text(letter, "kind") == "question" && !truthy(letter.get("answer"));
            if open
                && text(letter, "fromId") == id
                && let Some(letter) = letter.as_object_mut()
            {
                letter.insert("answer".into(), format!("({name} was deleted)").into());
            }
        }
        agents::archive_brief(Path::new(self.setting("brainRoot")), name, self.now).ok();
        self.pump();
    }

    fn rename_agent(&mut self, id: &str, from: &str, to: &str) -> Outcome<()> {
        let next = agents::valid_name(&self.store.state, to, Some(id))?;
        if next == from {
            return Ok(());
        }
        agents::move_brief(Path::new(self.setting("brainRoot")), from, &next);
        for letter in &mut self.store.mail {
            for (held, shown) in [("toId", "toName"), ("fromId", "from")] {
                if text(letter, held) == id
                    && let Some(letter) = letter.as_object_mut()
                {
                    letter.insert(shown.into(), next.as_str().into());
                }
            }
        }
        self.edit_map("sessions", |sessions| {
            for (_, session) in sessions.iter_mut() {
                if text(session, "agentId") == id
                    && let Some(session) = session.as_object_mut()
                {
                    session.insert("agent".into(), next.as_str().into());
                }
            }
        });
        self.edit_pane(id, |pane| {
            pane.insert("name".into(), next.into());
        });
        Ok(())
    }

    pub(super) fn set_folder(&mut self, dir: &str) -> Outcome<()> {
        let chosen = folder_at(dir)?;
        let away = chosen != self.setting("organization");
        self.remember_project(&chosen);
        let state = &mut self.store.state;
        state.insert("focusProject".into(), away.into());
        state.insert("cwd".into(), chosen.into());
        Ok(())
    }

    fn save_role(&mut self, name: &str, content: Option<&Value>) -> Outcome<()> {
        let role = agents::valid_role(name)?;
        let content = content.and_then(Value::as_str);
        let Some(content) = content.filter(|content| units(content) <= ROLE_CHARS) else {
            return fail("Keep a role under 20,000 characters.");
        };
        let root = Path::new(self.setting("brainRoot"));
        agents::create_role(root, &role)?;
        let mut options = fs::OpenOptions::new();
        private(options.write(true).create(true).truncate(true))
            .open(agents::role_path(root, &role))?
            .write_all(content.as_bytes())?;
        Ok(())
    }

    fn remove_role(&mut self, name: &str) -> Outcome<()> {
        let role = agents::valid_role(name)?;
        let file = agents::role_path(Path::new(self.setting("brainRoot")), &role);
        if let Err(error) = fs::remove_file(file)
            && error.kind() != std::io::ErrorKind::NotFound
        {
            return Err(error.into());
        }
        self.strike("roles", &role);
        Ok(())
    }

    fn strike(&mut self, list: &str, gone: &str) {
        self.edit_list("panes", |panes| {
            for pane in panes {
                if let Some(Value::Array(list)) = pane.get_mut(list) {
                    list.retain(|one| one.as_str() != Some(gone));
                }
            }
        });
    }

    fn change_docket(&mut self, op: &str, args: &Value) -> Outcome<()> {
        let (state, id, now) = (&mut self.store.state, args.get("id"), float(self.now));
        match op {
            "docketAdd" => {
                docket::add_in(state, args.get("text"), None, None, args.get("folder"), now)?;
            }
            "docketMark" => {
                docket::mark(state, id, text(args, "to"), None, None, now)?;
            }
            "docketEdit" => docket::edit(state, id, args.get("text"))?,
            "docketRemove" => docket::remove(state, id)?,
            "docketMove" => {
                docket::move_item(state, id, args.get("folder"))?;
            }
            "docketFolderAdd" => {
                docket::add_folder(state, args.get("name"))?;
            }
            "docketFolderRename" => {
                docket::rename_folder(state, id, args.get("name"))?;
            }
            "docketFolderRemove" => {
                docket::remove_folder(state, id)?;
            }
            "docketFolderToggle" => {
                docket::toggle_folder(state, id, args.get("open"))?;
            }
            "docketFolderOrder" => {
                docket::order_folder(state, id, args.get("before"))?;
            }
            _ => docket::clear(state),
        }
        Ok(())
    }

    fn set_pref(&mut self, key: &str, value: Option<&Value>) -> Outcome<()> {
        let value = value.filter(|value| !value.is_null());
        let sound = key.starts_with(|c: char| c.is_ascii_alphabetic()) && named(key, "_.-", 41);
        if !sound || value.is_some_and(|value| units(&value.to_string()) > PREF_CHARS) {
            return fail("That setting can't be saved.");
        }
        let value = value.cloned();
        self.edit_map("prefs", |prefs| put(prefs, key, value));
        Ok(())
    }

    fn set_peer_settings(&mut self, args: &Value) {
        if args.get("peerExecEnabled").is_some() {
            let on = yes(args, "peerExecEnabled");
            self.store
                .state
                .insert("peerExecEnabled".into(), on.into());
            if on && !self.on("remoteEnabled") {
                self.store.state.insert("remoteEnabled".into(), true.into());
                self.sync_remote_api();
            }
        }
        if let Some(approval) = args.get("peerApproval").and_then(Value::as_str) {
            let value = if approval == "auto" { "auto" } else { "ask" };
            self.store
                .state
                .insert("peerApproval".into(), value.into());
        }
        if let Some(max_jobs) = args.get("peerMaxJobs").and_then(Value::as_u64) {
            self.store
                .state
                .insert("peerMaxJobs".into(), json!(max_jobs.clamp(1, 4)));
        }
    }

    fn set_settings(&mut self, args: &Value) {
        for name in FLAGS {
            if args.get(name).is_some() {
                self.store
                    .state
                    .insert(name.to_owned(), yes(args, name).into());
            }
        }
        if args.get("botApiEnabled").is_some()
            || args.get("botApiHost").is_some()
            || args.get("botApiPort").is_some()
        {
            if args.get("botApiEnabled").is_some() {
                self.store
                    .state
                    .insert("botApiEnabled".into(), yes(args, "botApiEnabled").into());
            }
            if let Some(host) = args
                .get("botApiHost")
                .and_then(Value::as_str)
                .and_then(super::bots::valid_host)
            {
                self.store.state.insert("botApiHost".into(), host.into());
            }
            if let Some(port) = super::bots::valid_port(args.get("botApiPort")) {
                self.store.state.insert("botApiPort".into(), json!(port));
            }
            self.sync_bot_api();
        }
        if args.get("remoteEnabled").is_some()
            || args.get("remoteHost").is_some()
            || args.get("remotePort").is_some()
        {
            if args.get("remoteEnabled").is_some() {
                self.store
                    .state
                    .insert("remoteEnabled".into(), yes(args, "remoteEnabled").into());
            }
            if let Some(host) = args
                .get("remoteHost")
                .and_then(Value::as_str)
                .and_then(|raw| (!raw.trim().is_empty()).then_some(raw).map_or_else(|| Some("0.0.0.0".to_owned()), super::bots::valid_host))
            {
                self.store.state.insert("remoteHost".into(), host.into());
            }
            if let Some(port) = super::bots::valid_port(args.get("remotePort")) {
                self.store.state.insert("remotePort".into(), json!(port));
            }
            self.sync_remote_api();
        }
        self.set_peer_settings(args);
        if args.get("autoWake").is_some() {
            self.set_automatic(yes(args, "autoWake"));
        }
        if args.get("resumeAfterReset").is_some() {
            self.set_resumes(yes(args, "resumeAfterReset"), None);
        }
        if args.get("consults").is_some() {
            let on = yes(args, "consults");
            self.store.state.insert("consults".into(), on.into());
            if !on {
                let agents: BTreeSet<String> =
                    self.jobs.iter().map(|job| job.agent.clone()).collect();
                for agent in agents {
                    self.stop_advisors_of(&agent);
                }
            }
        }
        if let Some(percent) = within(args.get("handoffPercent"), 40.0, 95.0) {
            self.store.state.insert("handoffPercent".into(), percent);
            self.store.state.shift_remove("handoffTokens");
        }
        if let Some(raw) = args.get("retentionDays") {
            self.set_retention(raw);
        }
        self.set_auto_close_idle(args.get("autoCloseIdleMinutes"));
        if args.get("defaultMaxSubagents").is_some() {
            let limit = agents::normalize_subagent_limit(args.get("defaultMaxSubagents"));
            match limit {
                Some(value) => {
                    self.store
                        .state
                        .insert("defaultMaxSubagents".into(), value);
                }
                None => {
                    self.store.state.shift_remove("defaultMaxSubagents");
                }
            }
        }
        if let Some(limits) = args.get("wakeLimits").filter(|one| truthy(Some(one))) {
            let now = self.wake_limits();
            let next = |name: &str, low, high| {
                within(limits.get(name), low, high).or_else(|| now.get(name).cloned())
            };
            let limits = json!({
                "concurrent": next("concurrent", 1.0, 2_147_483_647.0),
                "plan": next("plan", 10.0, 100.0),
            });
            self.store.state.insert("wakeLimits".into(), limits);
            self.pump();
        }
    }

    fn set_auto_close_idle(&mut self, raw: Option<&Value>) {
        let Some(raw) = raw else { return };
        let mins = raw.as_i64().unwrap_or(0);
        if mins == 0 || (1..=1440).contains(&mins) {
            self.store
                .state
                .insert("autoCloseIdleMinutes".into(), mins.into());
        }
    }

    fn set_retention(&mut self, raw: &Value) {
        let days = raw.as_i64().unwrap_or(0);
        if days == 0 {
            self.store.state.insert("retentionDays".into(), 0.into());
        } else if (7..=3650).contains(&days) {
            self.store.state.insert("retentionDays".into(), days.into());
            let cutoff = self.now - days.saturating_mul(86_400_000);
            self.store.mail.retain(|letter| {
                !truthy(letter.get("archived"))
                    || letter.get("at").and_then(Value::as_i64).unwrap_or(self.now) >= cutoff
            });
        }
    }

    fn clear_activity(&mut self, args: &Value) -> Value {
        let before = args
            .get("before")
            .and_then(Value::as_i64)
            .unwrap_or(self.now);
        let answered: std::collections::BTreeSet<String> = self
            .store
            .mail
            .iter()
            .filter(|letter| text(letter, "kind") == "result")
            .map(|letter| text(letter, "replyTo").to_owned())
            .filter(|id| !id.is_empty())
            .collect();
        let kept_before = self.store.mail.len();
        self.store.mail.retain(|letter| {
            let kind = text(letter, "kind");
            let log_kind = matches!(
                kind,
                "task" | "result" | "message" | "answer" | "remind" | "continue" | "handoff" | "wrapup"
            );
            if !log_kind {
                return true;
            }
            if truthy(letter.get("held")) {
                return true;
            }
            if kind == "task"
                && !truthy(letter.get("reassigned"))
                && !answered.contains(text(letter, "id"))
                && !truthy(letter.get("answered"))
            {
                return true;
            }
            letter.get("at").and_then(Value::as_i64).unwrap_or(self.now) >= before
        });
        let cleared = kept_before.saturating_sub(self.store.mail.len());
        self.save();
        self.sync();
        json!({ "cleared": cleared })
    }

    fn keep_keybinds(&mut self, made: std::io::Result<Map<String, Value>>) -> Outcome<()> {
        self.store.state.insert("keybinds".into(), made?.into());
        Ok(())
    }

    fn save_key(&mut self, sealed: &str, plain: Option<&Value>) {
        if !sealed.is_empty() {
            self.secrets.learn(&json!({ sealed: plain }));
        }
        let sealed = Some(sealed).filter(|sealed| !sealed.is_empty());
        self.edit_map("keys", |keys| {
            put(keys, "openrouter", sealed.map(Value::from));
        });
        self.forget_openrouter();
    }

    fn add_server(&mut self, args: &Value) -> Outcome<()> {
        let (name, source) = (text(args, "name"), text(args, "source"));
        if !named(name, "_-", 64) || name == "blackseal" {
            return fail("Use a unique server name with letters, numbers, _ or -.");
        }
        let taken = |name: &str| self.list("servers").iter().any(|s| text(s, "name") == name);
        let shown = if !source.is_empty() && taken(name) {
            format!("{name}-{source}")
        } else {
            name.to_owned()
        };
        if taken(&shown) {
            return fail("A server with this name already exists.");
        }
        let kind = |config: &Value| {
            if truthy(config.get("url")) {
                "HTTP"
            } else {
                "stdio"
            }
        };
        let entry = if source.is_empty() {
            let checked = valid(args.get("config").unwrap_or(&Value::Null))?;
            let Some(sealed) = args.get("sealed").and_then(Value::as_str) else {
                return fail(LOCKED);
            };
            self.secrets.learn(&json!({ sealed: checked.to_string() }));
            json!({ "name": shown, "sealed": sealed, "kind": kind(checked) })
        } else {
            let found = discover(&Places::new(&self.env.home, &self.env.cli()))
                .into_iter()
                .find(|found| found.name == name && found.source.name() == source);
            let Some(found) = found else {
                return fail("Source is no longer available.");
            };
            let kind = kind(&found.config);
            json!({ "name": shown, "source": source, "original": name, "kind": kind })
        };
        self.edit_list("servers", |servers| servers.push(entry));
        Ok(())
    }

    fn remove_server(&mut self, name: &str) {
        self.edit_list("servers", |servers| {
            servers.retain(|server| text(server, "name") != name);
        });
        self.strike("enabled", name);
    }

    fn toggle_server(&mut self, pane: &Value, name: &str) -> Outcome<()> {
        let known = self.list("servers").iter().any(|s| text(s, "name") == name);
        if !known || !chatty(pane) {
            return fail("This agent can't use that server.");
        }
        let mut enabled = array(pane, "enabled").to_vec();
        let before = enabled.len();
        enabled.retain(|one| one.as_str() != Some(name));
        if enabled.len() == before {
            enabled.push(name.into());
        }
        self.edit_pane(text(pane, "id"), |pane| {
            pane.insert("enabled".into(), enabled.into());
        });
        Ok(())
    }

    fn set_check(&mut self, pane: &Value, command: Option<&Value>) -> Outcome<()> {
        let copy = pane.get("worktree").filter(|copy| copy.is_object());
        let command = command
            .and_then(Value::as_str)
            .filter(|command| units(command) <= CHECK_CHARS);
        let (Some(copy), Some(command)) = (copy, command) else {
            return fail("Enter a check command up to 300 characters.");
        };
        let repo = text(copy, "repo").to_owned();
        self.edit_map("checks", |checks| {
            checks.insert(repo, trim(command).into());
        });
        Ok(())
    }

    fn change_mail(&mut self, op: &str, args: &Value) {
        let ids = array(args, "ids");
        let chosen = |letter: &Value| letter.get("id").is_some_and(|id| ids.contains(id));
        if op == "removeMail" {
            self.store.mail.retain(|letter| !chosen(letter));
            return;
        }
        let (name, value) = if op == "markRead" {
            let read = args.get("read").cloned();
            ("read", Some(read.unwrap_or(Value::Bool(true))))
        } else {
            let on = args.get("on").is_none_or(|on| truthy(Some(on)));
            ("archived", on.then(|| self.now.into()))
        };
        for letter in &mut self.store.mail {
            if chosen(letter)
                && let Some(letter) = letter.as_object_mut()
            {
                put(letter, name, value.clone());
            }
        }
    }
}

impl Configured {
    fn apply(self, pane: &mut Map<String, Value>) {
        pane.insert("model".into(), self.model.into());
        pane.insert("effort".into(), self.effort.into());
        pane.insert("provider".into(), self.provider.into());
        put(pane, "endpoint", self.endpoint);
        put(pane, "command", self.command.map(Value::from));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_server_address_is_only_a_scheme_a_host_and_a_port() {
        let is = |value: &str, shown: Option<&str>| {
            assert_eq!(server_address(value).as_deref(), shown, "{value}");
        };
        is("", Some("http://127.0.0.1:8080"));
        is(" HTTP://LocalHost:80/ ", Some("http://localhost"));
        is(
            "https://models.example:8443",
            Some("https://models.example:8443"),
        );
        is("http://[::1]:9000", Some("http://[::1]:9000"));
        for bad in [
            "http://a/v1",
            "http://me@a",
            "http://a?x=1",
            "ftp://a",
            "http://",
            "http://a:99999",
            "a:80",
        ] {
            is(bad, None);
        }
    }

    #[test]
    fn a_model_id_has_no_spaces() {
        assert!(is_model("claude-opus-5-5[1m]") && is_model("z-ai/glm:free"));
        assert!(!is_model("-m") && !is_model("a b") && !is_model("[1m]"));
    }
}
