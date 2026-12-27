use std::{
    collections::{HashMap, HashSet},
    ffi::OsString,
    fs::{self, DirBuilder, OpenOptions},
    hash::{BuildHasher, RandomState},
    io::{self, Write},
    path::{Path, PathBuf},
    process, str,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use serde::{Serialize, Serializer};
use serde_json::{Map, Value, value::RawValue};

pub const MAIL_KEPT: usize = 300;
pub const SAVE_DELAY: Duration = Duration::from_millis(150);

const HELD: &str = "Recovered mail. Review the conversation before sending again.";

fn suffixed(file: &Path, suffix: &str) -> PathBuf {
    let mut name = OsString::from(file);
    name.push(suffix);
    name.into()
}

pub(crate) fn random() -> u64 {
    RandomState::new().hash_one(process::id())
}

pub(crate) fn private(options: &mut OpenOptions) -> &mut OpenOptions {
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(options, 0o600);
    options
}

pub(crate) fn create_dir(dir: &Path) -> io::Result<()> {
    let mut builder = DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(dir)
}

pub(crate) fn restrict(file: &Path) -> io::Result<()> {
    #[cfg(unix)]
    fs::set_permissions(file, std::os::unix::fs::PermissionsExt::from_mode(0o600))?;
    #[cfg(not(unix))]
    let _ = fs::metadata(file)?;
    Ok(())
}

#[cfg(unix)]
pub(crate) fn read_at(file: &fs::File, buf: &mut [u8], offset: u64) -> io::Result<usize> {
    std::os::unix::fs::FileExt::read_at(file, buf, offset)
}

#[cfg(windows)]
pub(crate) fn read_at(file: &fs::File, buf: &mut [u8], offset: u64) -> io::Result<usize> {
    std::os::windows::fs::FileExt::seek_read(file, buf, offset)
}

pub(crate) fn read_exact_at(file: &fs::File, mut buf: &mut [u8], mut offset: u64) -> io::Result<()> {
    while !buf.is_empty() {
        let got = read_at(file, buf, offset)?;
        if got == 0 {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "unexpected end of file",
            ));
        }
        buf = buf.split_at_mut_checked(got).map_or(&mut [], |(_, rest)| rest);
        offset = offset.saturating_add(u64::try_from(got).unwrap_or(0));
    }
    Ok(())
}

#[cfg(unix)]
pub(crate) fn file_id(meta: &fs::Metadata) -> u64 {
    std::os::unix::fs::MetadataExt::ino(meta)
}

#[cfg(windows)]
pub(crate) fn file_id(meta: &fs::Metadata) -> u64 {
    meta.len()
}

pub(crate) fn mtime_nanos(meta: &fs::Metadata) -> i128 {
    match meta.modified() {
        Ok(at) => match at.duration_since(std::time::UNIX_EPOCH) {
            Ok(elapsed) => i128::try_from(elapsed.as_nanos()).unwrap_or(i128::MAX),
            Err(before) => -i128::try_from(before.duration().as_nanos()).unwrap_or(i128::MAX),
        },
        Err(_) => 0,
    }
}

pub(crate) fn clean_path(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        let raw = path.to_string_lossy();
        if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{rest}"));
        }
        if let Some(rest) = raw.strip_prefix(r"\\?\") {
            return PathBuf::from(rest);
        }
    }
    path
}

fn refuse_server(message: &str) -> io::Result<()> {
    Err(io::Error::other(message))
}

fn valid_address(value: &str) -> io::Result<()> {
    let Some((scheme, rest)) = value.split_once(':').filter(|(scheme, _)| {
        scheme.bytes().next().is_some_and(|b| b.is_ascii_alphabetic())
            && scheme
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"+-.".contains(&b))
    }) else {
        return refuse_server("Invalid URL");
    };
    let secure = scheme.eq_ignore_ascii_case("https");
    if !secure && !scheme.eq_ignore_ascii_case("http") {
        return refuse_server("Use HTTPS or a local server.");
    }
    let authority = rest
        .trim_start_matches(['/', '\\'])
        .split(['/', '\\', '?', '#'])
        .next()
        .unwrap_or_default();
    let (user, host) = authority.rsplit_once('@').unwrap_or(("", authority));
    let (name, port) = match host.find(']') {
        Some(end) if host.starts_with('[') => host.split_at_checked(end + 1).unwrap_or((host, "")),
        _ => host
            .find(':')
            .and_then(|at| host.split_at_checked(at))
            .unwrap_or((host, "")),
    };
    let port = port.strip_prefix(':').unwrap_or(port);
    if name.is_empty()
        || name.contains([' ', '<', '>', '^', '|'])
        || !(port.is_empty() || port.parse::<u16>().is_ok() && !port.starts_with('+'))
    {
        return refuse_server("Invalid URL");
    }
    if !secure
        && !["localhost", "127.0.0.1", "[::1]"]
            .iter()
            .any(|local| name.eq_ignore_ascii_case(local))
    {
        return refuse_server("Use HTTPS or a local server.");
    }
    if !user.is_empty() && user != ":" {
        return refuse_server("Remove credentials from the address.");
    }
    Ok(())
}

pub fn valid_server(server: &Value) -> io::Result<&Value> {
    if !server.is_object() {
        return Err(io::Error::other("Enter one MCP server."));
    }
    if let Some(url) = server.get("url").filter(|url| truthy(Some(url))) {
        valid_address(url.as_str().unwrap_or_default())?;
    } else if server
        .get("command")
        .and_then(Value::as_str)
        .is_none_or(str::is_empty)
        || server
            .get("args")
            .filter(|args| truthy(Some(args)))
            .is_some_and(|args| {
                args.as_array()
                    .is_none_or(|args| !args.iter().all(Value::is_string))
            })
    {
        return Err(io::Error::other("Set an executable and a list of arguments."));
    }
    for field in ["env", "headers", "http_headers"] {
        if server
            .get(field)
            .filter(|v| truthy(Some(v)))
            .is_some_and(|v| {
                v.as_object()
                    .is_none_or(|v| !v.values().all(Value::is_string))
            })
        {
            return Err(io::Error::other(
                "Use string values for headers and environment variables.",
            ));
        }
    }
    Ok(server)
}

pub fn fingerprint(program: &Path) -> io::Result<String> {
    use sha2::{Digest, Sha256};
    let found = fs::metadata(program)?;
    let changed = found
        .modified()
        .ok()
        .and_then(|at| at.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos());
    let mut hash = Sha256::new();
    hash.update(format!("{}:{changed}", found.len()));
    let start = hash
        .finalize()
        .iter()
        .take(8)
        .fold(0, |whole: u64, byte| whole << 8 | u64::from(*byte));
    Ok(format!("{start:016x}"))
}

pub fn write_atomic(file: &Path, text: &str) -> io::Result<()> {
    let tag = random() & 0xffff_ffff;
    let temporary = suffixed(file, &format!(".{}.{tag:08x}.tmp", process::id()));
    let written = private(OpenOptions::new().write(true).create(true).truncate(true))
        .open(&temporary)
        .and_then(|mut out| out.write_all(text.as_bytes()))
        .and_then(|()| fs::rename(&temporary, file));
    if written.is_err() {
        fs::remove_file(&temporary).ok();
    }
    written
}

fn escape(bytes: &[u8]) -> Option<u16> {
    let hex = bytes.strip_prefix(b"\\u")?.get(..4)?;
    u16::from_str_radix(str::from_utf8(hex).ok()?, 16).ok()
}

fn without_lone_surrogates(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some((plain, from)) = rest.find('\\').and_then(|at| rest.split_at_checked(at)) {
        out.push_str(plain);
        let bytes = from.as_bytes();
        let (length, lone) = match escape(bytes) {
            Some(0xd800..=0xdbff)
                if matches!(bytes.get(6..).and_then(escape), Some(0xdc00..=0xdfff)) =>
            {
                (12, false)
            }
            Some(0xd800..=0xdfff) => (6, true),
            Some(_) => (6, false),
            None => (2, false),
        };
        let Some((taken, after)) = from.split_at_checked(length) else {
            rest = from;
            break;
        };
        out.push_str(if lone { "\\ufffd" } else { taken });
        rest = after;
    }
    out.push_str(rest);
    out
}

pub(crate) fn parse(text: &str) -> io::Result<Option<Value>> {
    if let Ok(value) = serde_json::from_str(text) {
        return Ok(Some(value));
    }
    if serde_json::from_str::<&RawValue>(text).is_err() {
        return Ok(None);
    }
    serde_json::from_str(&without_lone_surrogates(text))
        .map(Some)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))
}

pub fn read_json(file: &Path) -> io::Result<Option<Value>> {
    read_text(file)?.map_or(Ok(None), |text| parse(&text))
}

fn read_text(file: &Path) -> io::Result<Option<String>> {
    match fs::read(file) {
        Ok(bytes) => Ok(Some(String::from_utf8_lossy(&bytes).into_owned())),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

pub(crate) fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(on)) => *on,
        Some(Value::Number(number)) => number.as_f64() != Some(0.0),
        Some(Value::String(text)) => !text.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
}

fn as_state(value: Option<Value>) -> Option<Map<String, Value>> {
    match value {
        Some(Value::Object(state)) if state.get("panes").is_some_and(Value::is_array) => {
            Some(state)
        }
        _ => None,
    }
}

pub struct Loaded {
    pub state: Option<Map<String, Value>>,
    pub recovered: Option<PathBuf>,
}

pub fn load_state(file: &Path) -> io::Result<Loaded> {
    let Some(text) = read_text(file)? else {
        return Ok(Loaded {
            state: None,
            recovered: None,
        });
    };
    if let Some(state) = as_state(parse(&text)?) {
        let backup = suffixed(file, ".backup");
        fs::copy(file, &backup)?;
        restrict(&backup)?;
        let before = suffixed(file, ".before-daemon");
        let panes = state.get("panes").and_then(Value::as_array);
        if !truthy(state.get("chatsMigrated"))
            && panes.is_some_and(|panes| !panes.is_empty())
            && !before.exists()
        {
            fs::copy(file, before)?;
        }
        return Ok(Loaded {
            state: Some(state),
            recovered: None,
        });
    }
    let saved = read_text(&suffixed(file, ".backup"))?.unwrap_or_default();
    let backup = as_state(parse(&saved)?);
    let bytes = file.as_os_str().as_encoded_bytes();
    let stem = if bytes.ends_with(b".json") {
        file.with_extension("")
    } else {
        file.to_path_buf()
    };
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let damaged = suffixed(&stem, &format!(".damaged-{now}.json"));
    if backup.is_some() {
        fs::copy(file, &damaged)?;
        write_atomic(file, &saved)?;
    } else {
        fs::rename(file, &damaged)?;
    }
    Ok(Loaded {
        state: backup,
        recovered: Some(damaged),
    })
}

fn letter_id(letter: &Value) -> Option<&str> {
    letter
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
}

fn hold(letter: &mut Value) {
    if !truthy(letter.get("wake")) || truthy(letter.get("agentRead")) {
        return;
    }
    if let Some(letter) = letter.as_object_mut() {
        letter.shift_remove("heldUntil");
        letter.shift_remove("dispatching");
        letter.insert("held".into(), HELD.into());
    }
}

fn damage_name() -> String {
    let (high, low) = (random(), random());
    format!(
        "mail.damaged-{:08x}-{:04x}-4{:03x}-{:04x}-{:012x}.json",
        high >> 32,
        (high >> 16) & 0xffff,
        high & 0x0fff,
        0x8000 | (low >> 48) & 0x3fff,
        low & 0xffff_ffff_ffff
    )
}

struct Mail {
    letters: Vec<Value>,
    damage: Option<PathBuf>,
    missing: bool,
}

fn load_mail(file: &Path) -> io::Result<Mail> {
    let backup_file = suffixed(file, ".backup");
    let bytes = match fs::read(file) {
        Ok(bytes) => Some(bytes),
        Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error),
        Err(_) if !backup_file.exists() => {
            return Ok(Mail {
                letters: Vec::new(),
                damage: None,
                missing: false,
            });
        }
        Err(_) => None,
    };
    let rows = match bytes.as_deref().map(str::from_utf8) {
        Some(Ok(text)) => parse(text.strip_prefix('\u{feff}').unwrap_or(text))?,
        _ => None,
    };
    let rows = match rows {
        Some(Value::Array(rows)) if rows.iter().all(|row| letter_id(row).is_some()) => {
            return Ok(Mail {
                letters: rows,
                damage: None,
                missing: false,
            });
        }
        Some(Value::Array(rows)) => rows,
        _ => Vec::new(),
    };
    let backup = read_json(&backup_file)?;
    let missing = bytes.is_none();
    let damage = match bytes {
        Some(bytes) => {
            let copy = file.with_file_name(damage_name());
            private(OpenOptions::new().write(true).create_new(true))
                .open(&copy)?
                .write_all(&bytes)?;
            Some(copy)
        }
        None => None,
    };
    let mut letters = match backup {
        Some(Value::Array(rows)) if rows.iter().all(|row| letter_id(row).is_some()) => rows,
        _ => Vec::new(),
    };
    let mut seen: HashSet<String> = letters
        .iter()
        .filter_map(letter_id)
        .map(String::from)
        .collect();
    for row in rows {
        if letter_id(&row).is_some_and(|id| seen.insert(id.to_owned())) {
            letters.push(row);
        }
    }
    letters.iter_mut().for_each(hold);
    Ok(Mail {
        letters,
        damage,
        missing,
    })
}

fn same(left: Option<&Value>, right: Option<&Value>) -> bool {
    match (left, right) {
        (None, None) => true,
        (Some(left), Some(right)) => !left.is_object() && !left.is_array() && left == right,
        _ => false,
    }
}

fn migrate(letter: &mut Value, panes: Option<&Value>) {
    if truthy(letter.get("kind")) || !truthy(letter.get("files")) {
        return;
    }
    let Some(letter) = letter.as_object_mut() else {
        return;
    };
    letter.insert("kind".into(), "delivery".into());
    if letter.get("fromId").is_some_and(|id| !id.is_null()) {
        return;
    }
    let sender = panes
        .and_then(Value::as_array)
        .and_then(|panes| {
            panes
                .iter()
                .find(|pane| same(pane.get("name"), letter.get("from")))
        })
        .and_then(|pane| pane.get("id"));
    match sender {
        Some(id) => {
            letter.insert("fromId".into(), id.clone());
        }
        None => {
            letter.shift_remove("fromId");
        }
    }
}

struct Workspace<'a>(&'a Map<String, Value>);

impl Serialize for Workspace<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_map(self.0.iter().filter(|(key, _)| *key != "mail"))
    }
}

pub struct Store {
    pub state: Map<String, Value>,
    pub mail: Vec<Value>,
    pub recovered: Option<PathBuf>,
    pub mail_damage: Option<PathBuf>,
    pub mail_missing: bool,
    pub fresh: bool,
    file: PathBuf,
    mail_file: PathBuf,
    due: Option<Instant>,
    written: HashMap<PathBuf, String>,
}

fn put(written: &mut HashMap<PathBuf, String>, target: &Path, text: &str) -> io::Result<()> {
    if written.get(target).is_some_and(|last| last == text) {
        return Ok(());
    }
    write_atomic(target, text)?;
    written.insert(target.to_path_buf(), text.to_owned());
    Ok(())
}

impl Store {
    pub fn open(data: &Path) -> io::Result<Self> {
        create_dir(data)?;
        let file = data.join("workspace.json");
        let mail_file = data.join("mail.json");
        let Loaded {
            state: saved,
            recovered,
        } = load_state(&file)?;
        let fresh = saved.is_none();
        let mut state = Map::new();
        state.insert("cwd".into(), "".into());
        state.insert("panes".into(), Value::Array(Vec::new()));
        state.insert("servers".into(), Value::Array(Vec::new()));
        state.extend(saved.unwrap_or_default());
        let Mail {
            mut letters,
            damage,
            missing,
        } = load_mail(&mail_file)?;
        let old = state.shift_remove("mail");
        let old = match old {
            Some(Value::Array(rows)) => rows,
            other if truthy(other.as_ref()) => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "The saved mail is not a list",
                ));
            }
            _ => Vec::new(),
        };
        let ids: HashSet<String> = letters
            .iter()
            .filter_map(letter_id)
            .map(String::from)
            .collect();
        letters.extend(old.into_iter().filter(|letter| {
            truthy(letter.get("id")) && !letter_id(letter).is_some_and(|id| ids.contains(id))
        }));
        for letter in &mut letters {
            migrate(letter, state.get("panes"));
        }
        if state.get("servers").is_none_or(Value::is_null) {
            state.insert("servers".into(), Value::Array(Vec::new()));
        }
        Ok(Self {
            state,
            mail: letters,
            recovered,
            mail_damage: damage,
            mail_missing: missing,
            fresh,
            file,
            mail_file,
            due: None,
            written: HashMap::new(),
        })
    }

    pub fn flush(&mut self) -> io::Result<()> {
        self.due = None;
        let kept = self.mail.get(..MAIL_KEPT).unwrap_or(&self.mail);
        let mail = serde_json::to_string(kept)?;
        put(&mut self.written, &self.mail_file, &mail)?;
        put(
            &mut self.written,
            &suffixed(&self.mail_file, ".backup"),
            &mail,
        )?;
        let workspace = serde_json::to_string(&Workspace(&self.state))?;
        put(&mut self.written, &self.file, &workspace)
    }

    pub fn save(&mut self) {
        self.due.get_or_insert_with(|| Instant::now() + SAVE_DELAY);
    }

    #[must_use]
    pub fn due(&self) -> Option<Instant> {
        self.due
    }

    pub fn settle(&mut self) -> io::Result<()> {
        if self.due.is_none() {
            return Ok(());
        }
        self.flush().map_err(|error| {
            self.save();
            io::Error::new(
                error.kind(),
                format!("Could not save the workspace: {error}"),
            )
        })
    }
}

#[cfg(all(test, unix))]
mod tests {
    use std::error::Error;

    use serde_json::json;

    use super::*;
    use crate::testing::{Folder, Outcome, mode};

    fn json_at(file: &Path) -> Result<Value, Box<dyn Error>> {
        Ok(serde_json::from_slice(&fs::read(file)?)?)
    }

    #[test]
    fn a_damaged_workspace_file_is_set_aside_and_the_backup_is_used() -> Outcome {
        let data = Folder::new()?;
        let file = data.file("workspace.json");
        fs::write(&file, r#"{"panes":[{"id":"a1","name":"Vega"}]}"#)?;
        load_state(&file)?;
        assert!(suffixed(&file, ".backup").exists());
        fs::write(&file, r#"{"panes": [ {"id""#)?;
        let loaded = load_state(&file)?;
        let state = loaded.state.ok_or("no state")?;
        assert_eq!(
            state.get("panes"),
            Some(&json!([{"id":"a1","name":"Vega"}]))
        );
        let damaged = loaded.recovered.ok_or("nothing recovered")?;
        let name = damaged.file_name().and_then(|n| n.to_str()).ok_or("name")?;
        let time = name
            .strip_prefix("workspace.damaged-")
            .and_then(|n| n.strip_suffix(".json"))
            .ok_or("pattern")?;
        assert!(!time.is_empty() && time.bytes().all(|b| b.is_ascii_digit()));
        assert_eq!(fs::read_to_string(&damaged)?, r#"{"panes": [ {"id""#);
        assert_eq!(json_at(&file)?, Value::Object(state));
        assert!(!Store::open(&data.0)?.fresh);
        Ok(())
    }

    #[test]
    fn a_saved_file_that_cannot_be_read_stops_the_start_and_is_left_in_place() -> Outcome {
        for (name, unreadable) in [
            ("workspace.json", "workspace.json"),
            ("workspace.json", "workspace.json.backup"),
            ("mail.json", "mail.json.backup"),
        ] {
            let data = Folder::new()?;
            if name != unreadable {
                fs::write(data.file(name), "[broken")?;
            }
            fs::create_dir(data.file(unreadable))?;
            let before = data.names()?;
            assert!(Store::open(&data.0).is_err(), "{unreadable}");
            assert_eq!(data.names()?, before);
        }
        Ok(())
    }

    #[test]
    fn a_damaged_file_with_no_usable_backup_starts_empty_but_keeps_the_copy() -> Outcome {
        let data = Folder::new()?;
        let file = data.file("workspace.json");
        fs::write(&file, "not json")?;
        fs::write(suffixed(&file, ".backup"), r#"{"nope":true}"#)?;
        let loaded = load_state(&file)?;
        assert!(loaded.state.is_none());
        assert!(loaded.recovered.is_some_and(|copy| copy.exists()));
        let store = Store::open(&data.0)?;
        assert!(store.fresh);
        assert_eq!(store.state.get("panes"), Some(&json!([])));
        Ok(())
    }

    #[test]
    fn a_missing_file_is_a_fresh_start_with_nothing_recovered() -> Outcome {
        let data = Folder::new()?;
        let loaded = load_state(&data.file("workspace.json"))?;
        assert!(loaded.state.is_none() && loaded.recovered.is_none());
        Ok(())
    }

    #[test]
    fn the_first_load_keeps_a_before_daemon_copy_and_later_loads_leave_it() -> Outcome {
        let data = Folder::new()?;
        let file = data.file("workspace.json");
        let before = suffixed(&file, ".before-daemon");
        fs::write(&file, r#"{"panes":[{"id":"a1"}],"marker":1}"#)?;
        load_state(&file)?;
        assert_eq!(json_at(&before)?.get("marker"), Some(&json!(1)));
        fs::write(&file, r#"{"panes":[{"id":"a1"}],"marker":2}"#)?;
        load_state(&file)?;
        assert_eq!(json_at(&before)?.get("marker"), Some(&json!(1)));
        let backup = json_at(&suffixed(&file, ".backup"))?;
        assert_eq!(backup.get("marker"), Some(&json!(2)));
        Ok(())
    }

    #[test]
    fn no_before_daemon_copy_for_an_empty_or_already_moved_workspace() -> Outcome {
        for text in [
            r#"{"panes":[]}"#,
            r#"{"panes":[{"id":"x"}],"chatsMigrated":true}"#,
        ] {
            let data = Folder::new()?;
            let file = data.file("workspace.json");
            fs::write(&file, text)?;
            load_state(&file)?;
            assert!(!suffixed(&file, ".before-daemon").exists(), "{text}");
        }
        Ok(())
    }

    #[test]
    fn writes_replace_the_file_whole_and_leave_no_temporary_files() -> Outcome {
        let data = Folder::new()?;
        let file = data.file("a.json");
        write_atomic(&file, "one")?;
        write_atomic(&file, "two")?;
        assert_eq!(fs::read_to_string(&file)?, "two");
        #[cfg(unix)]
        assert_eq!(mode(&file)?, 0o600);
        assert_eq!(data.names()?, ["a.json"]);
        assert!(write_atomic(&data.file("missing").join("b.json"), "x").is_err());
        assert_eq!(data.names()?, ["a.json"]);
        fs::create_dir(data.file("folder"))?;
        assert!(write_atomic(&data.file("folder"), "x").is_err());
        assert_eq!(data.names()?, ["a.json", "folder"]);
        Ok(())
    }

    #[test]
    fn flush_writes_workspace_and_mail_separately_and_only_on_change() -> Outcome {
        let data = Folder::new()?;
        let mut store = Store::open(&data.0)?;
        store
            .state
            .insert("panes".into(), json!([{"id":"a1","name":"Vega"}]));
        store.mail.insert(0, json!({"id":"m1","body":"hi"}));
        store.flush()?;
        let file = data.file("workspace.json");
        let saved = json_at(&file)?;
        assert_eq!(saved.pointer("/panes/0/name"), Some(&json!("Vega")));
        assert_eq!(saved.get("mail"), None);
        let mail = json_at(&data.file("mail.json"))?;
        assert_eq!(mail.pointer("/0/id"), Some(&json!("m1")));
        fs::remove_file(&file)?;
        store.flush()?;
        assert!(!file.exists());
        store.state.insert("cwd".into(), "/".into());
        store.flush()?;
        let again = Store::open(&data.0)?;
        assert_eq!(again.mail.first().and_then(letter_id), Some("m1"));
        assert!(!again.fresh);
        Ok(())
    }

    #[test]
    fn settle_saves_pending_changes_and_reports_a_failed_save() -> Outcome {
        let data = Folder::new()?;
        let mut store = Store::open(&data.0)?;
        store.settle()?;
        assert!(!data.file("workspace.json").exists());
        fs::create_dir(data.file("workspace.json"))?;
        store.save();
        let error = store.settle().err().ok_or("saved over a folder")?;
        assert!(
            error
                .to_string()
                .starts_with("Could not save the workspace: ")
        );
        assert!(store.due().is_some());
        assert!(store.settle().is_err());
        assert_eq!(
            data.names()?,
            ["mail.json", "mail.json.backup", "workspace.json"]
        );
        fs::remove_dir(data.file("workspace.json"))?;
        store.settle()?;
        assert!(store.due().is_none() && data.file("workspace.json").is_file());
        Ok(())
    }

    #[test]
    fn mail_is_capped_on_disk() -> Outcome {
        let data = Folder::new()?;
        let mut store = Store::open(&data.0)?;
        store
            .mail
            .extend((0..350).map(|n| json!({"id": format!("m{n}")})));
        store.flush()?;
        let mail = json_at(&data.file("mail.json"))?;
        assert_eq!(mail.as_array().map(Vec::len), Some(MAIL_KEPT));
        Ok(())
    }

    #[test]
    fn damaged_mail_is_preserved_and_uncertain_deliveries_wait_for_review() -> Outcome {
        for damage in ["[", "null", "{}", "[null]", r#"[{"id":3}]"#] {
            let data = Folder::new()?;
            let file = data.file("mail.json");
            let mut store = Store::open(&data.0)?;
            store.mail = vec![json!({"id":"one","body":"saved"})];
            store.flush()?;
            store
                .mail
                .insert(0, json!({"id":"two","wake":true,"heldUntil":1}));
            store.flush()?;
            #[cfg(unix)]
            assert_eq!(mode(&suffixed(&file, ".backup"))?, 0o600);
            fs::write(&file, damage)?;
            let mut restored = Store::open(&data.0)?;
            let ids: Vec<_> = restored.mail.iter().filter_map(letter_id).collect();
            assert_eq!(ids, ["two", "one"], "{damage}");
            let first = restored.mail.first().ok_or("empty")?;
            assert_eq!(first.get("held"), Some(&json!(HELD)));
            assert_eq!(first.get("heldUntil"), None);
            restored.flush()?;
            let copy = restored.mail_damage.ok_or("no copy")?;
            assert_eq!(fs::read_to_string(copy)?, damage);
            assert_eq!(Store::open(&data.0)?.mail, restored.mail);
        }
        Ok(())
    }

    #[test]
    fn first_launch_keeps_unreadable_mail_and_refuses_to_replace_a_folder() -> Outcome {
        let data = Folder::new()?;
        let file = data.file("mail.json");
        fs::write(&file, "[broken")?;
        let mut store = Store::open(&data.0)?;
        store.flush()?;
        let copy = store.mail_damage.ok_or("no copy")?;
        assert_eq!(fs::read_to_string(copy)?, "[broken");
        assert_eq!(store.mail.len(), 0);
        fs::rename(&file, suffixed(&file, ".old"))?;
        fs::create_dir(&file)?;
        let error = Store::open(&data.0).err().ok_or("replaced a folder")?;
        assert_eq!(error.kind(), io::ErrorKind::IsADirectory);
        Ok(())
    }

    #[test]
    fn old_mail_and_unknown_keys_move_over_as_in_javascript() -> Outcome {
        let data = Folder::new()?;
        fs::write(
            data.file("workspace.json"),
            r#"{"later":{"z":1,"a":0.1},"servers":null,"panes":[{"id":"p","name":"Vega"}],"mail":[{"id":"o","files":[],"from":"Vega"},{"id":""},null,{"id":"n","files":[],"from":"Gone","fromId":null}]}"#,
        )?;
        let mut store = Store::open(&data.0)?;
        assert_eq!(
            Value::Array(store.mail.clone()),
            json!([
                {"id":"o","files":[],"from":"Vega","kind":"delivery","fromId":"p"},
                {"id":"n","files":[],"from":"Gone","kind":"delivery"}
            ])
        );
        store.flush()?;
        assert_eq!(
            fs::read_to_string(data.file("workspace.json"))?,
            r#"{"cwd":"","panes":[{"id":"p","name":"Vega"}],"servers":[],"later":{"z":1,"a":0.1}}"#
        );
        Ok(())
    }

    #[test]
    fn valid_json_that_rust_cannot_hold_is_never_treated_as_damage() -> Outcome {
        let data = Folder::new()?;
        let file = data.file("workspace.json");
        fs::write(&file, r#"{"panes":[],"t":"a\ud800b\ud83d\ude00\\ud800"}"#)?;
        let state = load_state(&file)?.state.ok_or("no state")?;
        assert_eq!(state.get("t"), Some(&json!("a\u{fffd}b😀\\ud800")));
        let deep = format!(
            r#"{{"panes":[],"d":{}{}}}"#,
            "[".repeat(200),
            "]".repeat(200)
        );
        fs::write(&file, &deep)?;
        assert!(load_state(&file).is_err());
        assert_eq!(fs::read_to_string(&file)?, deep);
        Ok(())
    }
}
