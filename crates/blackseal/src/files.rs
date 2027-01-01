use std::{
    collections::HashMap,
    fs::{self, DirBuilder, File, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf, is_separator},
    time::{Duration, UNIX_EPOCH},
};

use serde::Serialize;
use serde_json::Value;

use crate::{
    store::{private, random, restrict},
    workspace::{display, normalize},
};

pub const SETTLE: Duration = Duration::from_millis(400);

const SHOWN: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "webp", "heic", "svg", "pdf", "htm", "html", "mp4", "mov", "m4v",
];
const OPENS: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "webp", "heic", "pdf", "mp4", "mov", "m4v", "mp3", "wav", "m4a",
    "md", "txt", "csv", "docx", "xlsx", "pptx", "key", "pages", "numbers", "glb", "gltf", "usdz",
    "blend", "stl",
];
const SKIPPED: &[&str] = &[
    "node_modules",
    ".git",
    ".next",
    "dist",
    "build",
    "__pycache__",
];
const WALK_LIMIT: usize = 4000;
const WALK_DEPTH: usize = 3;
const RECENT: usize = 9;
const MAX_ATTACHED: usize = 20;
const MAX_BYTES: usize = 50_000_000;

const SECRET_FOLDERS: &[&str] = &[
    ".ssh",
    ".gnupg",
    ".aws",
    ".config/gh",
    "Library/Keychains",
    "AppData/Roaming/GitHub CLI",
    "AppData/Roaming/gnupg",
];
const SECRET_FILES: &[&str] = &[
    ".claude/.credentials.json",
    ".codex/auth.json",
    ".gemini/oauth_creds.json",
    ".npmrc",
    ".netrc",
    ".git-credentials",
];

fn has_extension(file: &str, extensions: &[&str]) -> bool {
    file.rsplit_once('.').is_some_and(|(_, found)| {
        extensions
            .iter()
            .any(|extension| found.eq_ignore_ascii_case(extension))
    })
}

fn parts(file: &str) -> std::str::Split<'_, [char; 2]> {
    file.split(['/', '\\'])
}

fn skipped(file: &str) -> bool {
    parts(file).any(|part| SKIPPED.contains(&part))
}

#[must_use]
pub fn opens_directly(file: &str) -> bool {
    has_extension(file, OPENS)
}

fn fold(text: &str) -> String {
    text.to_uppercase().to_lowercase()
}

#[must_use]
pub fn is_secret(file: &str, home: &str, folders: &[&str]) -> bool {
    let file = fold(file);
    let in_home = |name: &str| fold(&display(&normalize(&Path::new(home).join(name))));
    let under = |folder: &str| {
        file.strip_prefix(&fold(folder))
            .is_some_and(|rest| rest.starts_with(std::path::MAIN_SEPARATOR))
    };
    SECRET_FOLDERS.iter().any(|name| under(&in_home(name)))
        || folders.iter().any(|folder| under(folder))
        || SECRET_FILES.iter().any(|name| file == in_home(name))
        || parts(&file).any(|part| part == ".env" || part.starts_with(".env."))
        || file.strip_suffix(".ticket").is_some()
}

#[derive(Debug, Serialize)]
pub struct Attached {
    pub path: String,
    pub name: String,
    pub size: u64,
}

fn sextet(byte: u8) -> Option<u32> {
    let value = match byte {
        b'A'..=b'Z' => byte - b'A',
        b'a'..=b'z' => byte - b'a' + 26,
        b'0'..=b'9' => byte - b'0' + 52,
        b'+' | b'-' => 62,
        b'/' | b'_' => 63,
        _ => return None,
    };
    Some(value.into())
}

fn decode(text: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(text.len() / 4 * 3);
    let (mut held, mut bits) = (0_u32, 0_u32);
    for value in text
        .bytes()
        .take_while(|byte| *byte != b'=')
        .filter_map(sextet)
    {
        held = (held << 6 | value) & 0x00ff_ffff;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            let [.., byte] = (held >> bits).to_be_bytes();
            out.push(byte);
        }
    }
    out
}

fn basename(file: &str) -> &str {
    file.trim_end_matches(is_separator)
        .rsplit(is_separator)
        .next()
        .unwrap_or_default()
}

fn safe_name(name: &str) -> String {
    let mut safe = String::new();
    let mut replaced = false;
    for found in basename(name).chars() {
        let kept = found.is_ascii_alphanumeric() || "_.- ".contains(found);
        if kept {
            safe.push(found);
        } else if !replaced {
            safe.push('_');
        }
        replaced = !kept;
    }
    let start = safe.len().saturating_sub(80);
    match safe.get(start..) {
        Some(tail) if !tail.is_empty() => tail.to_owned(),
        _ => "file".to_owned(),
    }
}

fn uploads(cwd: &Path) -> io::Result<PathBuf> {
    const LETTERS: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    #[cfg(unix)]
    let mut builder = DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    #[cfg(not(unix))]
    let builder = DirBuilder::new();
    let storage = cwd.join(".blackseal-uploads");
    match builder.create(&storage) {
        Ok(()) => create_new(&storage.join(".gitignore"))?.write_all(b"*\n")?,
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
            if !fs::symlink_metadata(&storage)?.is_dir() || fs::canonicalize(&storage)? != storage {
                return Err(io::Error::other(
                    "The upload directory must be a local folder.",
                ));
            }
        }
        Err(error) => return Err(error),
    }
    loop {
        let tag: String = random()
            .to_le_bytes()
            .iter()
            .take(6)
            .filter_map(|byte| LETTERS.get(usize::from(*byte) % LETTERS.len()))
            .map(|letter| char::from(*letter))
            .collect();
        let folder = storage.join(format!("uploads-{tag}"));
        match builder.create(&folder) {
            Ok(()) => return Ok(folder),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error),
        }
    }
}

fn create_new(file: &Path) -> io::Result<File> {
    private(OpenOptions::new().write(true).create_new(true)).open(file)
}

fn attached_name(file: &Path) -> String {
    let base = file
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned();
    let uploaded = file
        .parent()
        .and_then(Path::file_name)
        .and_then(|folder| folder.to_str()?.strip_prefix("uploads-"))
        .is_some_and(|tag| tag.len() == 6 && tag.bytes().all(|byte| byte.is_ascii_alphanumeric()));
    match base.split_once('-') {
        Some((count, name))
            if uploaded && !count.is_empty() && count.bytes().all(|byte| byte.is_ascii_digit()) =>
        {
            name.to_owned()
        }
        _ => base,
    }
}

pub fn adopt(root: &str, paths: &[Value], blobs: &[Value]) -> io::Result<Vec<Attached>> {
    if paths.len() + blobs.len() > MAX_ATTACHED {
        return Err(io::Error::other("Attach up to 20 files at once."));
    }
    let paths = paths
        .iter()
        .map(|path| path.as_str().filter(|path| Path::new(path).is_absolute()))
        .collect::<Option<Vec<_>>>()
        .ok_or_else(|| io::Error::other("Choose a regular file."))?;
    let sources = paths
        .iter()
        .map(fs::canonicalize)
        .collect::<io::Result<Vec<_>>>()?;
    for source in &sources {
        if !fs::metadata(source)?.is_file() {
            return Err(io::Error::other("Folders can't be attached. Choose files."));
        }
    }
    let bytes = blobs
        .iter()
        .map(|blob| {
            let data = match blob.get("data") {
                Some(Value::String(text)) => decode(text),
                Some(other @ (Value::Number(_) | Value::Bool(true))) => decode(&other.to_string()),
                _ => Vec::new(),
            };
            match blob.get("name").and_then(Value::as_str) {
                Some(name) if data.len() <= MAX_BYTES => Ok((name, data)),
                _ => Err(io::Error::other("Files must be under 50 MB.")),
            }
        })
        .collect::<io::Result<Vec<_>>>()?;
    let cwd = fs::canonicalize(root)?;
    let mut out: Vec<PathBuf> = Vec::new();
    let mut folder: Option<PathBuf> = None;
    let mut copy_path = |name: &str, count: usize| -> io::Result<PathBuf> {
        let folder = match &mut folder {
            Some(folder) => folder,
            none => none.insert(uploads(&cwd)?),
        };
        Ok(folder.join(format!("{count}-{}", safe_name(name))))
    };
    for source in sources {
        if source != cwd && source.starts_with(&cwd) {
            out.push(source);
            continue;
        }
        let copy = copy_path(&display(&source), out.len())?;
        io::copy(&mut File::open(&source)?, &mut create_new(&copy)?)?;
        restrict(&copy)?;
        out.push(copy);
    }
    for (name, data) in bytes {
        let copy = copy_path(name, out.len())?;
        create_new(&copy)?.write_all(&data)?;
        out.push(copy);
    }
    out.into_iter()
        .map(|file| {
            Ok(Attached {
                size: fs::metadata(&file)?.len(),
                path: display(&file),
                name: attached_name(&file),
            })
        })
        .collect()
}

#[derive(Debug, Serialize)]
pub struct Item {
    pub path: String,
    pub name: String,
    pub at: f64,
}

#[derive(Debug, Serialize)]
pub struct Listing {
    pub agent: String,
    pub cwd: String,
    pub items: Vec<Item>,
}

struct Watch {
    cwd: PathBuf,
    recent: Vec<(String, f64)>,
}

fn walk(cwd: &Path, dir: &Path, depth: usize, seen: &mut usize, recent: &mut Vec<(String, f64)>) {
    if depth > WALK_DEPTH || *seen > WALK_LIMIT {
        return;
    }
    let Ok(list) = fs::read_dir(dir) else {
        return;
    };
    let mut list: Vec<_> = list.filter_map(Result::ok).collect();
    list.sort_by_key(fs::DirEntry::file_name);
    for entry in list {
        *seen += 1;
        if *seen > WALK_LIMIT {
            return;
        }
        let full = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        let below = display(full.strip_prefix(cwd).unwrap_or(&full));
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if name.starts_with('.') || skipped(&below) {
            continue;
        }
        if kind.is_dir() {
            walk(cwd, &full, depth + 1, seen, recent);
        } else if kind.is_file()
            && has_extension(&name, SHOWN)
            && let Ok(modified) = fs::metadata(&full).and_then(|found| found.modified())
        {
            let at = modified.duration_since(UNIX_EPOCH).unwrap_or_default();
            recent.push((display(&full), at.as_secs_f64() * 1000.0));
        }
    }
}

fn resolve(home: &str, cwd: &Path, file: &str) -> Option<String> {
    if !has_extension(file, SHOWN) {
        return None;
    }
    let full = normalize(&cwd.join(file));
    let name = display(full.strip_prefix(cwd).ok()?);
    let text = display(&full);
    if name.is_empty()
        || name.split(is_separator).any(|part| part.starts_with('.'))
        || skipped(&name)
        || is_secret(&text, home, &[])
    {
        return None;
    }
    let real = fs::canonicalize(&full).ok()?;
    (real.as_os_str() == full.as_os_str() && fs::metadata(&full).ok()?.is_file()).then_some(text)
}

pub struct Previews {
    home: String,
    open: HashMap<String, Watch>,
}

impl Previews {
    #[must_use]
    pub fn new(home: &str) -> Self {
        Self {
            home: home.to_owned(),
            open: HashMap::new(),
        }
    }

    pub fn close(&mut self, id: &str) {
        self.open.remove(id);
    }

    pub fn close_all(&mut self) {
        self.open.clear();
    }

    pub fn watch(&mut self, id: &str, cwd: &str) -> io::Result<String> {
        self.close(id);
        let cwd = fs::canonicalize(cwd)?;
        let mut recent = Vec::new();
        walk(&cwd, &cwd, 0, &mut 0, &mut recent);
        let text = display(&cwd);
        self.open.insert(id.to_owned(), Watch { cwd, recent });
        Ok(text)
    }

    pub fn changed(&mut self, id: &str, name: &str, at: f64) -> bool {
        let Some(watch) = self.open.get_mut(id) else {
            return false;
        };
        if !has_extension(name, SHOWN) || skipped(name) {
            return false;
        }
        let file = display(&normalize(&watch.cwd.join(name)));
        match watch.recent.iter_mut().find(|(known, _)| *known == file) {
            Some(known) => known.1 = at,
            None => watch.recent.push((file, at)),
        }
        true
    }

    pub fn publish(&mut self, id: &str) -> Option<Listing> {
        let watch = self.open.get_mut(id)?;
        let mut top = std::mem::take(&mut watch.recent);
        top.sort_by(|left, right| right.1.total_cmp(&left.1));
        for (file, at) in top {
            if resolve(&self.home, &watch.cwd, &file).is_some() {
                watch.recent.push((file, at));
            }
            if watch.recent.len() == RECENT {
                break;
            }
        }
        let items = watch
            .recent
            .iter()
            .map(|(file, at)| Item {
                path: file.clone(),
                name: display(
                    Path::new(file)
                        .strip_prefix(&watch.cwd)
                        .unwrap_or(Path::new(file)),
                ),
                at: *at,
            })
            .collect();
        Some(Listing {
            agent: id.to_owned(),
            cwd: display(&watch.cwd),
            items,
        })
    }

    #[must_use]
    pub fn resolve(&self, id: &str, file: &str) -> Option<String> {
        resolve(&self.home, &self.open.get(id)?.cwd, file)
    }
}

#[cfg(all(test, unix))]
mod tests {
    use std::os::unix::fs::symlink;

    use serde_json::json;

    use super::*;
    use crate::testing::{Folder, Outcome, mode};

    fn folder(temp: &Folder, name: &str) -> io::Result<String> {
        fs::create_dir_all(temp.file(name))?;
        Ok(temp.text(name))
    }

    fn refused(result: io::Result<Vec<Attached>>) -> String {
        result.map_or_else(|error| error.to_string(), |_| String::new())
    }

    #[test]
    fn adopt_leaves_files_already_inside_the_folder_where_they_are() -> Outcome {
        let temp = Folder::new()?;
        let root = folder(&temp, "work")?;
        fs::write(temp.file("work/12-a.txt"), "hi")?;
        let got = adopt(&root, &[json!(temp.text("work/12-a.txt"))], &[])?;
        let one = got.first().ok_or("nothing")?;
        assert_eq!(one.path, temp.text("work/12-a.txt"));
        assert_eq!((one.name.as_str(), one.size), ("12-a.txt", 2));
        assert_eq!(fs::read_dir(root)?.count(), 1);
        Ok(())
    }

    #[test]
    fn adopt_copies_outside_files_and_pasted_bytes_into_one_uploads_folder_privately() -> Outcome {
        let temp = Folder::new()?;
        let root = folder(&temp, "work")?;
        folder(&temp, "elsewhere")?;
        let outside = temp.file("elsewhere/photo one.png");
        fs::write(&outside, "PNG")?;
        let got = adopt(
            &root,
            &[json!(outside)],
            &[json!({ "name": "../../evil name?.txt", "data": "c2VjcmV0IHRleHQ=" })],
        )?;
        let [first, second] = got.as_slice() else {
            return Err("expected two".into());
        };
        for file in &got {
            assert!(
                file.path
                    .starts_with(&format!("{root}/.blackseal-uploads/uploads-")),
                "{}",
                file.path
            );
            assert_eq!(
                Path::new(&file.path).parent(),
                Path::new(&first.path).parent()
            );
            assert_eq!(mode(Path::new(&file.path))?, 0o600);
        }
        assert_eq!(first.name, "photo one.png");
        assert_eq!(second.name, "evil name_.txt");
        assert_eq!(fs::read_to_string(&second.path)?, "secret text");
        assert_eq!(fs::read_to_string(&outside)?, "PNG");
        Ok(())
    }

    #[test]
    fn upload_batches_share_one_private_root_and_keep_old_links_readable() -> Outcome {
        let temp = Folder::new()?;
        let root = folder(&temp, "work")?;
        let blobs = [json!({"name": "clip.txt", "data": "YQ=="})];
        let first = adopt(&root, &[], &blobs)?;
        let next = adopt(&root, &[], &blobs)?;
        let dir = temp.file("work/.blackseal-uploads");
        assert_eq!(fs::read_dir(&root)?.count(), 1);
        assert_eq!(mode(&dir)?, 0o700);
        assert_eq!(fs::read_to_string(dir.join(".gitignore"))?, "*\n");
        assert_ne!(
            first.first().ok_or("missing")?.path,
            next.first().ok_or("missing")?.path
        );
        assert_eq!(
            attached_name(Path::new("uploads-a1B2c3/0-clip.txt")),
            "clip.txt"
        );
        Ok(())
    }

    #[test]
    fn uploads_refuse_a_redirected_storage_folder() -> Outcome {
        let temp = Folder::new()?;
        let root = folder(&temp, "work")?;
        let outside = folder(&temp, "other")?;
        symlink(&outside, temp.file("work/.blackseal-uploads"))?;
        let blob = json!({"name": "clip.txt", "data": "YQ=="});
        assert!(adopt(&root, &[], &[blob]).is_err());
        assert_eq!(fs::read_dir(outside)?.count(), 0);
        Ok(())
    }

    #[test]
    fn adopt_refuses_folders_relative_paths_too_many_files_and_big_pasted_data() -> Outcome {
        let temp = Folder::new()?;
        let root = folder(&temp, "work")?;
        let other = folder(&temp, "other")?;
        assert!(refused(adopt(&root, &[json!(other)], &[])).contains("Folders can't be attached"));
        assert!(refused(adopt(&root, &[json!("relative.txt")], &[])).contains("regular file"));
        assert!(adopt(&root, &[json!(temp.text("other/missing.txt"))], &[]).is_err());
        let many = vec![json!({ "name": "a", "data": "" }); 21];
        assert!(refused(adopt(&root, &[], &many)).contains("up to 20"));
        assert!(refused(adopt(&root, &[], &[json!({ "data": "" })])).contains("under 50 MB"));
        let big = json!({ "name": "a", "data": "A".repeat(66_666_672) });
        assert!(refused(adopt(&root, &[], &[big])).contains("under 50 MB"));
        assert_eq!(fs::read_dir(root)?.count(), 0);
        Ok(())
    }

    #[test]
    fn is_secret_flags_credential_folders_and_files_env_files_and_tickets() {
        for file in [
            "/Users/x/.ssh/id_ed25519",
            "/Users/x/.aws/credentials",
            "/Users/x/.config/gh/hosts.yml",
            "/Users/x/Library/Keychains/login.keychain-db",
            "/Users/x/.claude/.credentials.json",
            "/Users/x/.codex/auth.json",
            "/Users/x/.npmrc",
            "/Users/x/.git-credentials",
            "/Users/x/project/.env",
            "/Users/x/project/.env.local",
            "/tmp/session.ticket",
            "/USERS/X/.SSH/KEY",
            "/Users/x/.\u{17f}sh/key",
            "/Users/x/project/.env/production",
        ] {
            assert!(is_secret(file, "/Users/x", &[]), "{file}");
        }
        for file in [
            "/Users/x/project/environment.ts",
            "/Users/x/project/.envrc.md",
            "/Users/x/.sshd/x",
            "/Users/x/notes/ssh.md",
            "/Users/x/.claude/settings.json",
        ] {
            assert!(!is_secret(file, "/Users/x", &[]), "{file}");
        }
        assert!(is_secret("/vault/keys/a.txt", "/Users/x", &["/vault/keys"]));
        assert!(!is_secret(
            "/vault/keysmith/a.txt",
            "/Users/x",
            &["/vault/keys"]
        ));
    }

    #[test]
    fn opens_directly_is_true_for_documents_and_media_only() {
        for file in ["a.PNG", "b.pdf", "c.md", "d.xlsx", "e.mov", "f.usdz"] {
            assert!(opens_directly(file), "{file}");
        }
        for file in [
            "a.js",
            "b.sh",
            "c.app",
            "d.command",
            "e.html",
            "noext",
            "f.png.exe",
        ] {
            assert!(!opens_directly(file), "{file}");
        }
    }

    #[test]
    fn only_the_latest_preview_watch_publishes() -> Outcome {
        let temp = Folder::new()?;
        let root = folder(&temp, "work")?;
        let mut view = Previews::new("/Users/x");
        for name in ["work/first", "work/second"] {
            view.watch("a", &folder(&temp, name)?)?;
        }
        let listing = view.publish("a").ok_or("no listing")?;
        assert_eq!(listing.cwd, temp.text("work/second"));
        view.watch("a", &root)?;
        view.close("a");
        view.close("a");
        assert!(view.publish("a").is_none());
        assert!(!view.changed("a", "x.png", 1.0));
        Ok(())
    }

    #[test]
    fn preview_listing_and_resolution_exclude_directories_hidden_paths_and_redirects() -> Outcome {
        let temp = Folder::new()?;
        let root = folder(&temp, "work")?;
        let file = temp.text("work/image.png");
        fs::write(&file, "image")?;
        fs::write(temp.file("work/.hidden.png"), "")?;
        symlink(&file, temp.file("work/alias.png"))?;
        fs::create_dir(temp.file("work/dir.png"))?;
        let mut view = Previews::new("/Users/x");
        view.watch("a", &root)?;
        let listing = view.publish("a").ok_or("no listing")?;
        let paths: Vec<_> = listing
            .items
            .iter()
            .map(|item| item.path.as_str())
            .collect();
        assert_eq!(paths, [file.as_str()]);
        assert_eq!(view.resolve("a", &file), Some(file.clone()));
        for name in ["dir.png", ".hidden.png", "alias.png", "../work/.hidden.png"] {
            assert_eq!(view.resolve("a", name), None, "{name}");
        }
        fs::rename(&root, temp.file("work-old"))?;
        symlink(temp.file("work-old"), &root)?;
        assert_eq!(view.resolve("a", &file), None);
        Ok(())
    }
}
