use std::{
    fmt::Write as _,
    fs::{self, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::LazyLock,
};

use regex::Regex;
use serde_json::{Map, Value, json};

use crate::{
    limits,
    store::{create_dir, private, random, truthy},
    text,
    workspace::{display, normalize},
};

pub const POOL: [&str; 40] = [
    "Vega", "Lyra", "Rigel", "Deneb", "Altair", "Sirius", "Orion", "Draco", "Cygnus", "Carina",
    "Mira", "Nova", "Atlas", "Juno", "Io", "Titan", "Rhea", "Phoebe", "Calypso", "Pallas", "Ceres",
    "Vesta", "Electra", "Maia", "Kepler", "Halley", "Cassini", "Voyager", "Castor", "Pollux",
    "Antares", "Spica", "Capella", "Arcturus", "Luna", "Europa", "Triton", "Oberon", "Ariel",
    "Tethys",
];
const USAGE: &str = "Start with the project map. Find a symbol, read a small excerpt, then check the nearest test. Reuse unchanged excerpts. In long work, commit each finished piece, then use team handoff to continue in a new conversation. At handoff include changed paths, checks and the next action.";
const CODE_SEARCH: &str = "When available, use the code tool for search (symbols and paths), literal (case-sensitive text), read (short ranges) and tests (related files). Set folder to read another worktree of this project. Otherwise use rg -n and read matching lines.";
const CHAT_SEARCH: &str = "For earlier decisions, use conversations search with keywords first. Try semantic=true for paraphrases. Read only around a match using id and from/to. Both tools share a request budget. If more context is needed, repeat the same arguments with the returned cursor.";
const PREVIOUS_WORKFLOW: &str = "Use the Docket only after making a plan. Skip it for quick answers. For planned work, list items, start the matching item or add it with start=true, and mark it done after verification. Always reply in chat with the work, checks and any blockers. Send only finished files for review to Inbox via team send to @user with a short note. Keep drafts and progress out of Inbox.";
const PREVIOUS_WORKFLOW_2: &str = "Use the Docket only after making a plan. Skip quick answers. Start known items by id or add new work with start=true. List only to find existing work. Mark done after verification. Always reply in chat with work, checks and blockers. Send only finished files for review to Inbox via team send to @user.";
pub const WORKFLOW: &str = "Use the Docket only after making a plan. Skip quick answers. Start known items by id or add new work with start=true and a folder (reuse an existing folder or create one so root stays clean). List only to find existing work. Mark done after verification. Always reply in chat with work, checks and blockers. Send only finished files for review to Inbox via team send to @user.";
const INTRO: &str = ", an agent in Blackseal. Handle small tasks yourself unless asked to delegate. Batch independent lookups. Combine related edits and checks when safe. Filter logs to failures and nearby lines, preserving exit status.";
const DELEGATE: &str = "Use Blackseal delegate with known names, paths and checks. Delegate bulk work when a cheaper teammate can meet the bar and briefing plus review costs less than doing it yourself. Set background for independent parallel work. Review returned evidence and rerun checks for gaps or changes. End your turn if queued. Only promise a later check after setting team remind.";
const INSPECT: &str = "Use code inspect with a file and optional exact text to get source and related test paths together.";
const NARROW: &str =
    "Run the narrowest relevant test. Smoke and end-to-end require user or project direction.";
const SEED: [(&str, &str); 8] = [
    (
        "lead",
        "# lead\n\nYou run the team. Break requests into tasks, give each one to the best free agent, check what comes back and report one clear result. Do the hard parts yourself when nobody fits better.\n",
    ),
    (
        "reviewer",
        "# reviewer\n\nReview changes others send you. Report real bugs first, with file:line and a concrete failing case; then risky gaps. Skip style nits unless asked. Don't edit their files; reply with findings.\n",
    ),
    (
        "frontend",
        "# frontend\n\nYou own UI work: layout, styling, interaction. Check visual changes at 2× before reporting them done, and report what you verified in chat.\n",
    ),
    (
        "backend",
        "# backend\n\nYou own server, data and build work. Keep changes small and tested; state what you ran. Ask the frontend agent before changing an interface it uses.\n",
    ),
    (
        "tester",
        "# tester\n\nRun the app and try to break changes others send you. Report each failure with exact steps, what happened and what should have happened. Say what you could not check.\n",
    ),
    (
        "writer",
        "# writer\n\nWrite docs, notes and release notes in plain words. Check every claim against the code or the person who made the change before you publish it.\n",
    ),
    (
        "researcher",
        "# researcher\n\nFind answers on the web and in the project. Lead with the conclusion, link sources and say how sure you are.\n",
    ),
    (
        "planner",
        "# planner\n\nTurn requests into short plans: goal, steps, owner per step, risks. Delegate steps by role or name. Don't write the code yourself unless asked.\n",
    ),
];
const MAX_ROLE_CHARS: usize = 1500;
const HERE: &str = "Blackseal and your tools run on this computer. Keep project work and outputs in the session’s working directory unless the user specifies another location. Reuse existing folders. Do not create sibling projects for drafts or revisions.";

static NAME: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"^[\p{L}\p{N}][\p{L}\p{N} ._'-]{0,23}$").ok());
static LINK: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"\[\[Briefs/Agent [0-9]\]\](?: · )?").ok());

fn refuse<T>(message: &str) -> io::Result<T> {
    Err(io::Error::other(message))
}

fn field<'a>(value: &'a Value, name: &str) -> &'a str {
    value.get(name).and_then(Value::as_str).unwrap_or_default()
}

fn panes(state: &Map<String, Value>) -> &[Value] {
    state
        .get("panes")
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

fn key(value: &str) -> String {
    text::trim(value).to_lowercase()
}

fn reserved(name: &str) -> bool {
    let digits = |one: &str| !one.is_empty() && one.bytes().all(|b| b.is_ascii_digit());
    ["user", "you", "all", "everyone", "team", "blackseal"]
        .iter()
        .any(|word| name.eq_ignore_ascii_case(word))
        || digits(name)
        || name
            .split_at_checked(6)
            .is_some_and(|(head, rest)| head.eq_ignore_ascii_case("agent ") && digits(rest))
}

#[must_use]
pub fn computer_note(windows: Option<&str>) -> String {
    windows.map_or_else(
        || format!("You run on a Mac. {HERE}"),
        |version| {
            format!("You run on a Windows PC ({version}). {HERE} Use Windows paths and commands. Blackseal can't control the mouse, keyboard or other apps on Windows, and Mac apps and macOS features don't exist here, so never offer them.")
        },
    )
}

#[must_use]
pub fn new_id() -> String {
    format!("a{:08x}", random() & 0xffff_ffff)
}

fn taken(panes: &[Value], except: Option<&Value>) -> Vec<String> {
    panes
        .iter()
        .filter(|pane| pane.get("id") != except && !truthy(pane.get("removed")))
        .map(|pane| key(field(pane, "name")))
        .collect()
}

fn free(used: &[String]) -> String {
    let free: Vec<&str> = POOL
        .into_iter()
        .filter(|name| !used.contains(&key(name)))
        .collect();
    let at = usize::try_from(random() % u64::try_from(free.len().max(1)).unwrap_or(1)).unwrap_or(0);
    if let Some(name) = free.get(at) {
        return (*name).to_owned();
    }
    let first = POOL.first().copied().unwrap_or_default();
    let mut n = 2_usize;
    loop {
        let name = format!("{first} {n}");
        if !used.contains(&key(&name)) {
            return name;
        }
        n += 1;
    }
}

#[must_use]
pub fn suggest(state: &Map<String, Value>, except: Option<&str>) -> String {
    free(&taken(panes(state), except.map(Value::from).as_ref()))
}

pub fn valid_name(
    state: &Map<String, Value>,
    name: &str,
    except: Option<&str>,
) -> io::Result<String> {
    let flat = text::collapse(name);
    let name = text::trim(&flat);
    if !NAME.as_ref().is_some_and(|pattern| pattern.is_match(name)) {
        return refuse("Use 1–24 letters, numbers, spaces, dots, dashes or apostrophes.");
    }
    if reserved(name) {
        return refuse(&format!("\"{name}\" is reserved. Choose another name."));
    }
    if taken(panes(state), except.map(Value::from).as_ref()).contains(&key(name)) {
        return refuse(&format!("Another agent is called \"{name}\"."));
    }
    Ok(name.to_owned())
}

pub fn valid_role(role: &str) -> io::Result<String> {
    let flat = text::collapse(&key(role));
    let name = flat.replace(' ', "-");
    let mut bytes = name.bytes();
    if name.len() <= 24
        && bytes.next().is_some_and(|b| b.is_ascii_lowercase())
        && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    {
        Ok(name)
    } else {
        refuse("Role tags are 1–24 lowercase letters, numbers or dashes.")
    }
}

fn index(value: Option<&Value>) -> Option<usize> {
    let mut value = value?.clone();
    limits::plain(&mut value);
    usize::try_from(value.as_u64()?).ok()
}

fn complete(panes: &mut [Value]) {
    for pane in panes.iter_mut().filter_map(Value::as_object_mut) {
        if !truthy(pane.get("id")) {
            pane.insert("id".into(), new_id().into());
        }
    }
    for at in 0..panes.len() {
        let Some(pane) = panes.get(at) else { continue };
        let used = taken(panes, pane.get("id"));
        let name = field(pane, "name");
        let renamed = (name.is_empty() || used.contains(&key(name)) || reserved(text::trim(name)))
            .then(|| free(&used));
        let Some(pane) = panes.get_mut(at).and_then(Value::as_object_mut) else {
            continue;
        };
        if let Some(name) = renamed {
            pane.insert("name".into(), name.into());
        }
        for list in ["roles", "enabled"] {
            if !pane.get(list).is_some_and(Value::is_array) {
                pane.insert(list.into(), json!([]));
            }
        }
        for empty in ["cwd", "model"] {
            if pane.get(empty).is_none_or(Value::is_null) {
                pane.insert(empty.into(), "".into());
            }
        }
    }
}

fn mail(state: &mut Map<String, Value>, panes: &[Value]) {
    let Some(mail) = state.get_mut("mail").and_then(Value::as_array_mut) else {
        return;
    };
    for one in mail.iter_mut().filter_map(Value::as_object_mut) {
        for (to, from) in [("toId", "to"), ("fromId", "fromAgent")] {
            if !truthy(one.get(to))
                && let Some(id) = index(one.get(from))
                    .and_then(|at| panes.get(at))
                    .and_then(|pane| pane.get("id"))
                    .filter(|id| truthy(Some(id)))
            {
                one.insert(to.into(), id.clone());
            }
        }
        if truthy(one.get("toId")) && !truthy(one.get("toName")) {
            match panes
                .iter()
                .find(|pane| pane.get("id") == one.get("toId"))
                .and_then(|pane| pane.get("name"))
            {
                Some(name) => one.insert("toName".into(), name.clone()),
                None => one.shift_remove("toName"),
            };
        }
        one.shift_remove("to");
        one.shift_remove("fromAgent");
    }
}

fn entries(value: Option<&Value>) -> Vec<(String, Value)> {
    match value {
        Some(Value::Object(map)) => map
            .iter()
            .map(|(at, one)| (at.clone(), one.clone()))
            .collect(),
        Some(Value::Array(list)) => list
            .iter()
            .enumerate()
            .map(|(at, one)| (at.to_string(), one.clone()))
            .collect(),
        _ => Vec::new(),
    }
}

fn sessions(state: &mut Map<String, Value>, panes: &[Value]) {
    let last = entries(state.get("lastSession"));
    let by_id = state.entry("lastSessionById").or_insert(Value::Null);
    if by_id.is_null() {
        *by_id = json!({});
    }
    if let Some(by_id) = by_id.as_object_mut() {
        for (at, session) in last {
            let pane = at
                .parse::<usize>()
                .ok()
                .filter(|n| n.to_string() == at)
                .and_then(|n| panes.get(n));
            if let Some(pane) = pane {
                let slot = by_id.entry(field(pane, "id")).or_insert(Value::Null);
                if slot.is_null() {
                    *slot = session;
                }
            }
        }
    }
    state.shift_remove("lastSession");
    let Some(all) = state.get_mut("sessions").and_then(Value::as_object_mut) else {
        return;
    };
    for one in all.values_mut().filter_map(Value::as_object_mut) {
        let pane = index(one.get("number").filter(|n| n.is_number()))
            .and_then(|n| n.checked_sub(1))
            .and_then(|n| panes.get(n));
        if !truthy(one.get("agentId"))
            && let Some(pane) = pane
            && pane.get("name") == one.get("agent")
            && let Some(id) = pane.get("id")
        {
            one.insert("agentId".into(), id.clone());
        }
    }
}

fn threads(state: &mut Map<String, Value>, panes: &[Value]) {
    let Some(threads) = state.get_mut("threads").and_then(Value::as_object_mut) else {
        return;
    };
    let keys: Vec<String> = threads.keys().cloned().collect();
    for old in keys {
        let Ok(mut parts) = serde_json::from_str::<Value>(&old) else {
            continue;
        };
        limits::plain(&mut parts);
        let Some(parts) = parts.as_array_mut() else {
            continue;
        };
        let id = index(parts.first().filter(|n| n.is_number()))
            .and_then(|n| panes.get(n))
            .and_then(|pane| pane.get("id"));
        if let (Some(id), Some(first)) = (id, parts.first_mut()) {
            *first = id.clone();
            let next = Value::from(parts.clone()).to_string();
            if let Some(thread) = threads.get(&old).cloned() {
                threads.insert(next, thread);
                threads.shift_remove(&old);
            }
        }
    }
}

pub fn migrate(state: &mut Map<String, Value>) {
    let mut panes = match state.shift_remove("panes") {
        Some(Value::Array(panes)) => panes,
        _ => Vec::new(),
    };
    if truthy(state.get("shelf"))
        && let Some(Value::Array(shelf)) = state.shift_remove("shelf")
    {
        panes.extend(shelf.into_iter().map(|mut pane| {
            if let Some(pane) = pane.as_object_mut() {
                pane.shift_remove("closedAt");
            }
            pane
        }));
    }
    for pane in panes.iter_mut().filter_map(Value::as_object_mut) {
        if pane.get("provider").and_then(Value::as_str) == Some("gemini") {
            let neon = pane
                .get("model")
                .and_then(Value::as_str)
                .is_some_and(|model| model.to_ascii_lowercase().contains("neon"));
            pane.insert("provider".into(), "antigravity".into());
            pane.insert(
                "model".into(),
                if neon { "gemini-4-neon-high" } else { "" }.into(),
            );
        }
    }
    complete(&mut panes);
    mail(state, &panes);
    sessions(state, &panes);
    threads(state, &panes);
    panes.retain(|pane| !truthy(pane.get("removed")));
    state.insert("panes".into(), panes.into());
}

#[must_use]
pub fn find<'a>(state: &'a Map<String, Value>, id: &str) -> Option<&'a Value> {
    panes(state).iter().find(|pane| field(pane, "id") == id)
}

fn roles_of(pane: &Value) -> Vec<&str> {
    pane.get("roles")
        .and_then(Value::as_array)
        .map_or_default(|roles| roles.iter().filter_map(Value::as_str).collect())
}

pub fn folders_of(state: &Map<String, Value>, id: &str) -> Vec<String> {
    state
        .get("prefs")
        .and_then(|prefs| prefs.get("agentFolders"))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|folder| {
            folder
                .get("agents")
                .and_then(Value::as_array)
                .is_some_and(|agents| agents.iter().any(|entry| entry.as_str() == Some(id)))
        })
        .filter_map(|folder| folder.get("name").and_then(Value::as_str))
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
        .collect()
}

#[must_use]
pub fn folder_matches(folder: &str, wanted: &str) -> bool {
    let f = key(folder);
    let w = key(wanted);
    if w.is_empty() {
        return false;
    }
    if f == w {
        return true;
    }
    if ["agent", "agents", "team", "group", "folder"].contains(&w.as_str()) {
        return false;
    }
    f.split(|c: char| !c.is_alphanumeric())
        .any(|word| !word.is_empty() && word == w)
}

pub fn resolve(
    state: &Map<String, Value>,
    busy: impl Fn(&str) -> bool,
    to: &str,
    sender: &str,
    inline: bool,
) -> io::Result<String> {
    let wanted = key(to);
    let others: Vec<&Value> = panes(state)
        .iter()
        .filter(|pane| field(pane, "id") != sender)
        .collect();
    if let Some(named) = others.iter().find(|p| key(field(p, "name")) == wanted) {
        return Ok(field(named, "id").to_owned());
    }
    let tagged: Vec<&&Value> = others
        .iter()
        .filter(|pane| roles_of(pane).contains(&wanted.as_str()))
        .collect();
    if let Some(pane) = tagged
        .iter()
        .find(|pane| !busy(field(pane, "id")))
        .or_else(|| tagged.first())
    {
        return Ok(field(pane, "id").to_owned());
    }
    let grouped: Vec<&&Value> = others
        .iter()
        .filter(|pane| {
            folders_of(state, field(pane, "id"))
                .iter()
                .any(|name| folder_matches(name, &wanted))
        })
        .collect();
    if let Some(pane) = grouped
        .iter()
        .find(|pane| !busy(field(pane, "id")))
        .or_else(|| grouped.first())
    {
        return Ok(field(pane, "id").to_owned());
    }
    if inline && ["haiku", "sonnet", "opus"].contains(&wanted.as_str()) {
        let matching: Vec<&&Value> = others
            .iter()
            .filter(|pane| {
                field(pane, "provider") == "claude"
                    && !truthy(pane.get("endpoint"))
                    && field(pane, "model")
                        .to_lowercase()
                        .split(|c: char| !c.is_ascii_lowercase())
                        .any(|part| part == wanted)
            })
            .collect();
        match matching.as_slice() {
            [] => {}
            [one] => return Ok(field(one, "id").to_owned()),
            many => {
                let names: Vec<&str> = many.iter().map(|pane| field(pane, "name")).collect();
                return refuse(&format!("Choose a teammate by name: {}", names.join(", ")));
            }
        }
    }
    let names: Vec<String> = others
        .iter()
        .map(|pane| {
            let name = field(pane, "name");
            let roles = roles_of(pane);
            if roles.is_empty() {
                name.to_owned()
            } else {
                format!("{name} ({})", roles.join(", "))
            }
        })
        .collect();
    let mut names = names.join(", ");
    if names.is_empty() {
        "none".clone_into(&mut names);
    }
    refuse(&format!(
        "No other agent is called or tagged \"{to}\". Agents: {names}."
    ))
}

fn inside(brain: &str, folder: &str, name: &str) -> PathBuf {
    normalize(Path::new(&format!("{brain}/{folder}/{name}.md")))
}

#[must_use]
pub fn role_path(brain: &Path, role: &str) -> PathBuf {
    inside(&display(brain), "Roles", role)
}

#[must_use]
pub fn brief_path(brain: &Path, name: &str) -> PathBuf {
    inside(
        &display(brain),
        "Briefs",
        &name.replace(['\\', '/', ':'], "-"),
    )
}

#[must_use]
pub fn roles(brain: &Path) -> Vec<String> {
    let Ok(listed) = fs::read_dir(brain.join("Roles")) else {
        return Vec::new();
    };
    let mut roles: Vec<String> = listed
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let name = entry.file_name().into_string().ok()?;
            let role = name.strip_suffix(".md")?;
            valid_role(role)
                .is_ok_and(|valid| valid == role)
                .then(|| role.to_owned())
        })
        .collect();
    roles.sort();
    roles
}

fn without_heading(text: &str) -> &str {
    let Some(rest) = text.strip_prefix('#') else {
        return text;
    };
    rest.find(['\n', '\r', '\u{2028}', '\u{2029}'])
        .and_then(|at| rest.get(at..))
        .filter(|tail| tail.starts_with('\n'))
        .map_or(text, |tail| tail.trim_start_matches('\n'))
}

fn role_text(file: &Path) -> Option<String> {
    let bytes = fs::read(file).ok()?;
    let content = String::from_utf8_lossy(&bytes);
    let mut body = text::trim(without_heading(&content)).to_owned();
    for part in [PREVIOUS_WORKFLOW, PREVIOUS_WORKFLOW_2, WORKFLOW, USAGE, CODE_SEARCH, CHAT_SEARCH] {
        body = body.replace(part, "");
    }
    let body = text::trim(&body);
    if text::units(body) <= MAX_ROLE_CHARS {
        return Some(body.to_owned());
    }
    let cut = text::cut(body, MAX_ROLE_CHARS);
    let kept = cut
        .rfind(text::space)
        .and_then(|at| cut.get(..=at))
        .map_or(cut, |head| head.trim_end_matches(text::space));
    Some(format!("{kept} …"))
}

#[must_use]
pub fn instructions(state: &Map<String, Value>, pane: &Value, windows: Option<&str>) -> String {
    let pilot = truthy(state.get("usagePilot"));
    let search = if pilot {
        format!("{USAGE} {CODE_SEARCH} {CHAT_SEARCH}")
    } else {
        format!("{USAGE} {CHAT_SEARCH}")
    };
    let mut lines = vec![
        format!("You are {}{INTRO}", field(pane, "name")),
        computer_note(windows),
        DELEGATE.to_owned(),
        search,
    ];
    if pilot {
        lines.push(INSPECT.to_owned());
    }
    lines.push(WORKFLOW.to_owned());
    lines.push(NARROW.to_owned());
    if let Some(brain) = state.get("brainRoot").and_then(Value::as_str) {
        for role in roles_of(pane) {
            if let Some(body) = role_text(&role_path(Path::new(brain), role))
                && !body.is_empty()
            {
                lines.push(format!("Role {role}: {body}"));
            }
        }
    }
    if let Some(note) = subagents_note(pane) {
        lines.push(note);
    }
    lines.join("\n\n")
}

const MAX_SUBAGENT_CAP: u32 = 2_147_483_647;

pub fn subagents(pane: &Value) -> &[Value] {
    pane.get("subagents")
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

#[must_use]
pub fn is_subagents_uncapped(pane: &Value) -> bool {
    pane.get("maxSubagents").and_then(Value::as_str) == Some("max")
}

#[must_use]
pub fn subagent_limit(pane: &Value) -> Option<u32> {
    if is_subagents_uncapped(pane) {
        return None;
    }
    pane.get("maxSubagents")
        .and_then(Value::as_u64)
        .and_then(|value| u32::try_from(value).ok())
        .filter(|value| *value > 0)
}

#[must_use]
pub fn subagent_cli_limit(pane: &Value) -> Option<u32> {
    if is_subagents_uncapped(pane) {
        return Some(MAX_SUBAGENT_CAP);
    }
    subagent_limit(pane).map(|value| value.min(MAX_SUBAGENT_CAP))
}

#[must_use]
pub fn effective_subagent_cli_limit(pane: &Value, state: &Map<String, Value>) -> Option<u32> {
    subagent_cli_limit(pane).or_else(|| {
        let fallback = state.get("defaultMaxSubagents")?;
        if fallback.as_str() == Some("max") {
            return Some(MAX_SUBAGENT_CAP);
        }
        fallback
            .as_u64()
            .and_then(|value| u32::try_from(value).ok())
            .filter(|value| *value > 0)
            .map(|value| value.min(MAX_SUBAGENT_CAP))
    })
}

#[must_use]
pub fn normalize_subagent_limit(value: Option<&Value>) -> Option<Value> {
    let value = value?;
    if value.is_null() {
        return None;
    }
    if let Some(raw) = value.as_str() {
        let trimmed = text::trim(raw);
        if trimmed.eq_ignore_ascii_case("max") || trimmed.eq_ignore_ascii_case("uncapped") {
            return Some(json!("max"));
        }
        if trimmed.is_empty() {
            return None;
        }
        let parsed = trimmed.parse::<u32>().ok()?;
        return (parsed > 0).then(|| json!(parsed.min(MAX_SUBAGENT_CAP)));
    }
    let parsed = value
        .as_u64()
        .and_then(|num| u32::try_from(num).ok())
        .or_else(|| {
            value
                .as_f64()
                .filter(|num| num.is_finite() && *num >= 1.0)
                .map(|num| num.floor().min(f64::from(MAX_SUBAGENT_CAP)))
                .and_then(|num| format!("{num:.0}").parse::<u32>().ok())
        })?;
    (parsed > 0).then(|| json!(parsed.min(MAX_SUBAGENT_CAP)))
}

fn subagent_entry(args: &Value, existing_id: Option<&str>) -> io::Result<Value> {
    let name = text::collapse(args.get("name").and_then(Value::as_str).unwrap_or_default());
    let name = text::trim(&name);
    if name.is_empty() || text::units(name) > 60 {
        return Err(io::Error::other(
            "Write the subagent name in 1 to 60 characters.",
        ));
    }
    let role = text::collapse(args.get("role").and_then(Value::as_str).unwrap_or_default());
    let role = text::trim(&role);
    let model = text::trim(args.get("model").and_then(Value::as_str).unwrap_or_default());
    let instructions = text::trim(
        args.get("instructions")
            .and_then(Value::as_str)
            .unwrap_or_default(),
    );
    let id = existing_id.map_or_else(|| format!("sa-{:08x}", random()), str::to_owned);
    Ok(json!({
        "id": id,
        "name": name,
        "role": role,
        "model": model,
        "instructions": instructions,
    }))
}

pub fn add_subagent(pane: &mut Map<String, Value>, args: &Value) -> io::Result<Value> {
    let item = subagent_entry(args, None)?;
    let list = pane.entry("subagents").or_insert_with(|| json!([]));
    if !list.is_array() {
        *list = json!([]);
    }
    if let Some(items) = list.as_array_mut() {
        items.push(item.clone());
    }
    Ok(item)
}

pub fn update_subagent(pane: &mut Map<String, Value>, args: &Value) -> io::Result<Value> {
    let target = args
        .get("subagentId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if target.is_empty() {
        return Err(io::Error::other("Missing subagent id."));
    }
    let item = subagent_entry(args, Some(target))?;
    let Some(items) = pane.get_mut("subagents").and_then(Value::as_array_mut) else {
        return Err(io::Error::other("That subagent doesn't exist."));
    };
    let Some(slot) = items
        .iter_mut()
        .find(|entry| entry.get("id").and_then(Value::as_str) == Some(target))
    else {
        return Err(io::Error::other("That subagent doesn't exist."));
    };
    *slot = item.clone();
    Ok(item)
}

pub fn remove_subagent(pane: &mut Map<String, Value>, subagent_id: &str) -> io::Result<()> {
    let Some(items) = pane.get_mut("subagents").and_then(Value::as_array_mut) else {
        return Err(io::Error::other("That subagent doesn't exist."));
    };
    let before = items.len();
    items.retain(|entry| entry.get("id").and_then(Value::as_str) != Some(subagent_id));
    if items.len() == before {
        return Err(io::Error::other("That subagent doesn't exist."));
    }
    Ok(())
}

fn subagents_note(pane: &Value) -> Option<String> {
    let cap = if is_subagents_uncapped(pane) {
        Some("Subagent concurrency limit: uncapped.".to_owned())
    } else {
        subagent_limit(pane).map(|limit| format!("Subagent concurrency limit: {limit}."))
    };
    let roster: Vec<String> = subagents(pane)
        .iter()
        .filter_map(|entry| {
            let name = text::trim(entry.get("name").and_then(Value::as_str).unwrap_or_default());
            if name.is_empty() {
                return None;
            }
            let role = text::trim(entry.get("role").and_then(Value::as_str).unwrap_or_default());
            let model = text::trim(entry.get("model").and_then(Value::as_str).unwrap_or_default());
            let instructions = text::trim(
                entry
                    .get("instructions")
                    .and_then(Value::as_str)
                    .unwrap_or_default(),
            );
            let mut head = format!("- {name}");
            if !role.is_empty() {
                let _ = write!(head, " ({role})");
            }
            if !model.is_empty() {
                let _ = write!(head, " [model: {model}]");
            }
            if !instructions.is_empty() {
                let _ = write!(head, ": {instructions}");
            }
            Some(head)
        })
        .collect();
    if cap.is_none() && roster.is_empty() {
        return None;
    }
    let mut parts = Vec::new();
    if let Some(cap) = cap {
        parts.push(cap);
    }
    if !roster.is_empty() {
        parts.push(format!("Managed subagents:\n{}", roster.join("\n")));
    }
    Some(parts.join("\n\n"))
}

fn create(file: &Path, content: &str) -> io::Result<()> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    private(&mut options);
    options.open(file)?.write_all(content.as_bytes())
}

pub fn seed_roles(brain: &Path) -> io::Result<()> {
    create_dir(&brain.join("Roles"))?;
    for (role, content) in SEED {
        create(&role_path(brain, role), &format!("{content}\n{WORKFLOW}\n")).ok();
    }
    Ok(())
}

pub fn create_role(brain: &Path, role: &str) -> io::Result<String> {
    let role = valid_role(role)?;
    if !brain.exists() {
        return refuse("Reconnect the notes folder before creating roles.");
    }
    create_dir(&brain.join("Roles"))?;
    let content = format!(
        "# {role}\n\nWhat an agent with this tag does, in a few lines. Agents read up to 1,500 characters.\n\n{WORKFLOW}\n"
    );
    match create(&role_path(brain, &role), &content) {
        Err(error) if error.kind() != io::ErrorKind::AlreadyExists => Err(error),
        _ => Ok(role),
    }
}

pub fn move_brief(brain: &Path, from: &str, to: &str) {
    let (from, to) = (brief_path(brain, from), brief_path(brain, to));
    if from.exists() && !to.exists() {
        fs::rename(from, to).ok();
    }
}

pub fn migrate_briefs(state: &Map<String, Value>) {
    let Some(brain) = state.get("brainRoot").and_then(Value::as_str) else {
        return;
    };
    let brain = Path::new(brain);
    for (at, pane) in panes(state).iter().enumerate() {
        move_brief(brain, &format!("Agent {}", at + 1), field(pane, "name"));
    }
    for name in ["CLAUDE.md", "AGENTS.md", "Welcome.md"] {
        let file = brain.join(name);
        let Ok(bytes) = fs::read(&file) else { continue };
        let before = String::from_utf8_lossy(&bytes);
        let mut next = before
            .replace("Briefs/Agent 1–4.md", "Briefs/<agent name>.md")
            .replace("Briefs/Agent N.md", "Briefs/<agent name>.md");
        if let Some(link) = LINK.as_ref() {
            next = link.replace_all(&next, "").into_owned();
        }
        let next = next.replace(
            "your own Briefs/<agent name>.md",
            "your own brief (Briefs/<your name>.md)",
        );
        if next != before {
            fs::write(file, next).ok();
        }
    }
}

pub fn archive_brief(brain: &Path, name: &str, now_ms: i64) -> io::Result<()> {
    let brief = brief_path(brain, name);
    if !brief.exists() {
        return Ok(());
    }
    let folder = brain.join("Briefs").join("Removed");
    create_dir(&folder)?;
    let base = brief
        .file_stem()
        .map_or_default(|stem| stem.to_string_lossy().into_owned());
    fs::rename(&brief, folder.join(format!("{base} {now_ms}.md")))
}

pub fn seed_briefs(state: &Map<String, Value>) {
    let Some(brain) = state.get("brainRoot").and_then(Value::as_str) else {
        return;
    };
    let brain = Path::new(brain);
    for pane in panes(state) {
        let name = field(pane, "name");
        let content = format!(
            "# Fresh-chat brief: {name}\n\nType: fresh-chat brief\n\n{WORKFLOW}\n\n{USAGE}\n\n{CODE_SEARCH} {CHAT_SEARCH}\n\n## Goal\n\n## Decisions\n\n## Changed paths\n\n## Checks\n\n## Next step\n\nKeep this brief under 3,400 characters. Reusable knowledge belongs in Notes/. Omit secrets and full transcripts.\n"
        );
        if create_dir(&brain.join("Briefs")).is_ok() {
            create(&brief_path(brain, name), &content).ok();
        }
    }
}
