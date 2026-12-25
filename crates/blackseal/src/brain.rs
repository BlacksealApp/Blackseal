use std::{
    collections::HashMap,
    fs::{self, Metadata, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

use serde::Serialize;
use serde_json::{Value, json};

use crate::{
    search_index::{digest, stamp},
    store::{private, random, truthy},
    text,
};

const DEPTH: usize = 8;
const NOTES: usize = 600;
const NOTE_BYTES: u64 = 262_144;
const LISTED: usize = 40;
const WRITTEN: usize = 12_000;

#[derive(Clone, Debug, Serialize)]
pub struct Note {
    pub name: String,
    pub text: String,
    pub rev: String,
    pub at: f64,
}

#[derive(Default)]
pub struct Brain {
    cache: HashMap<String, HashMap<PathBuf, (String, Note)>>,
}

struct Walk<'a> {
    root: &'a Path,
    previous: HashMap<PathBuf, (String, Note)>,
    current: HashMap<PathBuf, (String, Note)>,
    notes: Vec<Note>,
}

fn refuse<T>(message: &str) -> io::Result<T> {
    Err(io::Error::other(message))
}

fn modified(meta: &Metadata) -> f64 {
    let since = meta
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .unwrap_or_default();
    let seconds = u32::try_from(since.as_secs()).unwrap_or(u32::MAX);
    f64::from(seconds) * 1000.0 + f64::from(since.subsec_nanos()) / 1e6
}

impl Walk<'_> {
    fn visit(&mut self, dir: &Path, depth: usize) {
        if depth > DEPTH || self.notes.len() >= NOTES {
            return;
        }
        let mut entries: Vec<_> =
            fs::read_dir(dir).map_or_default(|entries| entries.filter_map(Result::ok).collect());
        entries.sort_by_key(fs::DirEntry::file_name);
        for entry in entries {
            let name = entry.file_name().to_string_lossy().into_owned();
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if name.starts_with('.') || kind.is_symlink() || name == "node_modules" {
                continue;
            }
            if kind.is_dir() {
                self.visit(&entry.path(), depth + 1);
            } else if let Some(stem) = name.strip_suffix(".md")
                && kind.is_file()
            {
                self.add(entry.path(), &dir.join(stem));
            }
            if self.notes.len() >= NOTES {
                return;
            }
        }
    }

    fn add(&mut self, file: PathBuf, stem: &Path) {
        let Ok(meta) = fs::metadata(&file) else {
            return;
        };
        if meta.len() >= NOTE_BYTES {
            return;
        }
        let key = stamp(&meta);
        let (key, note) = match self.previous.remove(&file) {
            Some(prior) if prior.0 == key => prior,
            _ => {
                let (Ok(raw), Ok(relative)) = (fs::read(&file), stem.strip_prefix(self.root))
                else {
                    return;
                };
                let parts: Vec<_> = relative.iter().map(|part| part.to_string_lossy()).collect();
                let note = Note {
                    name: parts.join("/"),
                    text: String::from_utf8_lossy(&raw).into_owned(),
                    rev: digest(&raw),
                    at: modified(&meta),
                };
                (key, note)
            }
        };
        self.notes.push(note.clone());
        self.current.insert(file, (key, note));
    }
}

fn safe(segment: &str) -> bool {
    !text::trim(segment).is_empty()
        && !segment.starts_with('.')
        && !segment.contains(['\\', ':', '*', '?', '"', '<', '>', '|', '\0'])
}

fn folder_of(root: &Path, name: &str) -> io::Result<PathBuf> {
    let mut parent = root.to_path_buf();
    if let Some((folders, _)) = name.rsplit_once('/') {
        for part in folders.split('/') {
            parent.push(part);
            if !fs::symlink_metadata(&parent).is_ok_and(|meta| meta.is_dir()) {
                return refuse("Use an existing folder inside this vault.");
            }
        }
    }
    Ok(parent)
}

fn create(file: &Path, content: &str) -> io::Result<()> {
    private(OpenOptions::new().write(true).create_new(true))
        .open(file)?
        .write_all(content.as_bytes())
}

pub fn write(root: &str, name: &str, content: &str, rev: Option<&str>) -> io::Result<()> {
    if root.is_empty()
        || name.is_empty()
        || text::units(name) > 200
        || !name.split('/').all(safe)
        || u64::try_from(content.len()).unwrap_or(u64::MAX) >= NOTE_BYTES
    {
        return refuse("Choose a safe title and keep notes under 256 KB.");
    }
    let parent = folder_of(&fs::canonicalize(root)?, name)?;
    let leaf = name.rsplit('/').next().unwrap_or(name);
    let file = parent.join(format!("{leaf}.md"));
    let Some(rev) = rev.filter(|rev| !rev.is_empty()) else {
        return create(&file, content);
    };
    let current = fs::symlink_metadata(&file)
        .ok()
        .filter(|meta| !meta.is_symlink())
        .and_then(|_| fs::read(&file).ok())
        .map(|raw| digest(&raw));
    if current.as_deref() != Some(rev) {
        return refuse("Note changed on disk. Copy your edits and refresh before saving.");
    }
    let temporary = parent.join(format!(".{:016x}.tmp", random()));
    let written = create(&temporary, content).and_then(|()| fs::rename(&temporary, &file));
    if written.is_err() {
        fs::remove_file(&temporary).ok();
    }
    written
}

fn given(args: &Value, name: &str) -> String {
    let value = args.get(name);
    match value {
        Some(Value::String(text)) => text.clone(),
        Some(other) if truthy(value) => other.to_string(),
        _ => String::new(),
    }
}

fn without_extension(name: &str) -> &str {
    name.len()
        .checked_sub(3)
        .and_then(|at| name.split_at_checked(at))
        .filter(|(_, end)| end.eq_ignore_ascii_case(".md"))
        .map_or(name, |(stem, _)| stem)
}

fn list(root: &str, notes: &[Note], query: &str) -> Value {
    let query = query.to_lowercase();
    let matches: Vec<_> = notes
        .iter()
        .filter(|note| {
            query.is_empty()
                || note.name.to_lowercase().contains(&query)
                || note.text.to_lowercase().contains(&query)
        })
        .collect();
    let index: Vec<_> = matches
        .iter()
        .take(LISTED)
        .map(|note| {
            let kind = if note.name.starts_with("Briefs/") {
                "fresh-chat brief"
            } else if note.name == "AGENTS" || note.name == "CLAUDE" {
                "instructions"
            } else {
                "reusable note"
            };
            json!({ "name": note.name, "kind": kind, "rev": note.rev })
        })
        .collect();
    let revision = digest(Value::from(index.clone()).to_string().as_bytes());
    json!({
        "root": root,
        "revision": revision,
        "total": matches.len(),
        "notes": index,
        "truncated": matches.len() > LISTED,
    })
}

fn brief(notes: &[Note], note: &Note) -> Value {
    let linked = notes
        .iter()
        .filter(|other| {
            other.name != note.name && note.text.contains(&format!("[[{}]]", other.name))
        })
        .take(4)
        .map(|other| format!("## {}\n{}", other.name, text::cut(&other.text, 360)));
    let parts: Vec<_> = [
        format!("# {}", note.name),
        text::cut(&note.text, 1800).to_owned(),
    ]
    .into_iter()
    .chain(linked)
    .collect();
    let joined = parts.join("\n");
    let shown = text::cut(&joined, 3400);
    json!({ "text": shown, "rev": note.rev, "characters": text::units(shown) })
}

impl Brain {
    pub fn load(&mut self, root: &str) -> Vec<Note> {
        if root.is_empty() || !Path::new(root).exists() {
            return Vec::new();
        }
        let mut walk = Walk {
            root: Path::new(root),
            previous: self.cache.remove(root).unwrap_or_default(),
            current: HashMap::new(),
            notes: Vec::new(),
        };
        walk.visit(Path::new(root), 0);
        self.cache.insert(root.to_owned(), walk.current);
        walk.notes
    }

    pub fn tool(&mut self, root: &str, args: &Value) -> io::Result<Value> {
        let notes = self.load(root);
        let action = args.get("action").and_then(Value::as_str);
        if action == Some("list") {
            return Ok(list(root, &notes, &given(args, "query")));
        }
        if action == Some("write") {
            return save(root, &notes, args);
        }
        if !matches!(action, Some("read" | "brief")) {
            return refuse("Use list, read, brief or write.");
        }
        let mut wanted = given(args, "name");
        if wanted.is_empty() {
            "Handoff".clone_into(&mut wanted);
        }
        let wanted = without_extension(&wanted);
        let Some(note) = notes.iter().find(|note| note.name == wanted) else {
            return refuse("Note not found. Use list to choose a name.");
        };
        if action == Some("brief") {
            return Ok(brief(&notes, note));
        }
        Ok(json!({
            "name": note.name,
            "text": text::cut(&note.text, WRITTEN),
            "rev": note.rev,
            "at": note.at,
            "truncated": text::units(&note.text) > WRITTEN,
        }))
    }
}

fn save(root: &str, notes: &[Note], args: &Value) -> io::Result<Value> {
    let Some(content) = args
        .get("text")
        .and_then(Value::as_str)
        .filter(|content| text::units(content) <= WRITTEN)
    else {
        return refuse("Keep shared agent notes under 12,000 characters. Use a concise handoff.");
    };
    let mut name = without_extension(&given(args, "name")).to_owned();
    let plain = !name.is_empty() && !name.contains('/');
    let taken = notes.iter().any(|note| note.name == name)
        || (notes.len() >= NOTES && Path::new(root).join(format!("{name}.md")).exists());
    if !truthy(args.get("rev")) && plain && !taken && Path::new(root).join("Notes").exists() {
        name = format!("Notes/{name}");
    }
    write(
        root,
        &name,
        content,
        args.get("rev").and_then(Value::as_str),
    )?;
    Ok(json!({ "name": name, "rev": digest(content.as_bytes()), "saved": true }))
}

#[cfg(all(test, unix))]
mod tests {
    use std::os::unix::fs::symlink;

    use super::*;
    use crate::testing::{Folder, Outcome, mode};

    fn vault() -> io::Result<(Folder, String)> {
        let temp = Folder::new()?;
        fs::create_dir(temp.file("Notes"))?;
        let root = temp.0.to_string_lossy().into_owned();
        Ok((temp, root))
    }

    fn failure<T>(result: io::Result<T>) -> String {
        result.err().map_or_default(|error| error.to_string())
    }

    #[test]
    fn saving_past_the_listing_limit_still_answers() -> Outcome {
        let (temp, root) = vault()?;
        for index in 0..NOTES {
            fs::write(temp.file(&format!("Notes/n{index:03}.md")), "x")?;
        }
        fs::write(temp.file("zeta.md"), "kept")?;
        let mut brain = Brain::default();
        let args = json!({ "action": "write", "name": "Notes/zzz", "text": "hello" });
        let saved = brain.tool(&root, &args)?;
        assert_eq!(saved.get("name"), Some(&json!("Notes/zzz")));
        assert_eq!(saved.get("rev"), Some(&json!(digest(b"hello"))));
        assert_eq!(mode(&temp.file("Notes/zzz.md"))?, 0o600);
        let again = json!({ "action": "write", "name": "zeta", "text": "other" });
        assert!(brain.tool(&root, &again).is_err());
        assert!(!temp.file("Notes/zeta.md").exists());
        Ok(())
    }

    #[test]
    fn names_with_md_vanished_notes_and_other_encodings_work() -> Outcome {
        let (temp, root) = vault()?;
        fs::write(temp.file("Notes/a.md"), "body")?;
        symlink(temp.file("missing.md"), temp.file("Notes/b.md"))?;
        fs::create_dir(temp.file("Notes/c.md"))?;
        fs::write(temp.file("Notes/odd.md"), [0x68, 0xff, 0x69])?;
        let mut brain = Brain::default();
        let notes = brain.load(&root);
        let names: Vec<_> = notes.iter().map(|note| note.name.as_str()).collect();
        assert_eq!(names, ["Notes/a", "Notes/odd"]);
        for action in ["read", "brief"] {
            let args = json!({ "action": action, "name": "Notes/a.MD" });
            assert!(brain.tool(&root, &args)?.to_string().contains("body"));
        }
        let rev = notes.get(1).map(|note| note.rev.clone());
        write(&root, "Notes/odd", "fixed", rev.as_deref())?;
        assert_eq!(fs::read_to_string(temp.file("Notes/odd.md"))?, "fixed");
        assert!(failure(write(&root, "Nope/deep/x", "t", None)).contains("existing folder"));
        assert!(failure(write(&root, "Notes/gone", "t", Some("abc"))).contains("changed on disk"));
        assert!(write(&root, "../escape", "bad", None).is_err());
        symlink(temp.file("Notes"), temp.file("Linked"))?;
        assert!(failure(write(&root, "Linked/x", "t", None)).contains("existing folder"));
        Ok(())
    }

    #[test]
    fn stale_edits_are_refused_and_the_brief_stays_bounded() -> Outcome {
        let temp = Folder::new()?;
        let root = temp.0.to_string_lossy().into_owned();
        let mut brain = Brain::default();
        let note = |name: &str, content: &str, rev: Option<&Value>| json!({ "action": "write", "name": name, "text": content, "rev": rev });
        brain.tool(&root, &note("Handoff", "first", None))?;
        let read = json!({ "action": "read" });
        let first = brain.tool(&root, &read)?;
        brain.tool(&root, &note("Handoff", "second", first.get("rev")))?;
        let lost = brain.tool(&root, &note("Handoff", "lost", first.get("rev")));
        assert!(failure(lost).contains("changed"));
        assert_eq!(
            brain.tool(&root, &read)?.get("text"),
            Some(&json!("second"))
        );
        symlink(temp.file("Handoff.md"), temp.file("secret.md"))?;
        let secret = json!({ "action": "read", "name": "secret" });
        assert!(failure(brain.tool(&root, &secret)).contains("not found"));

        let long = format!("[[Decision]] {}", "a".repeat(10_000));
        fs::write(temp.file("Handoff.md"), long)?;
        write(&root, "Decision", "selected", None)?;
        write(&root, "Private", "unrelated", None)?;
        let listed = brain.tool(&root, &json!({ "action": "list" }))?;
        assert!(!listed.to_string().contains("unrelated"));
        let brief = brain.tool(&root, &json!({ "action": "brief" }))?;
        assert!(brief.get("characters").and_then(Value::as_u64) <= Some(3400));
        assert!(brief.to_string().contains("selected"));
        assert!(!brief.to_string().contains("unrelated"));
        fs::write(temp.file("Decision.md"), "changed on disk")?;
        let after = brain.tool(&root, &json!({ "action": "list" }))?;
        assert_ne!(after.get("revision"), listed.get("revision"));
        Ok(())
    }
}
