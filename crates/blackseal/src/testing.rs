use std::{
    cell::RefCell,
    collections::{BTreeMap, HashMap},
    env,
    error::Error,
    ffi::OsString,
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

use serde_json::{Value, json};

use crate::{
    store::{create_dir, random},
    worktree::sha1,
};

pub type Outcome<T = ()> = Result<T, Box<dyn Error>>;

pub struct Folder(pub PathBuf);

thread_local! {
    static FOLDERS: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
    static CALLS: RefCell<HashMap<String, usize>> = RefCell::new(HashMap::new());
}

impl Folder {
    pub fn new() -> io::Result<Self> {
        let path = env::temp_dir().join(format!("bsh-rust-{:016x}", random()));
        create_dir(&path)?;
        Ok(Self::known(fs::canonicalize(path)?))
    }

    #[must_use]
    pub fn known(path: PathBuf) -> Self {
        mask(path.to_string_lossy().into_owned());
        Self(path)
    }

    #[must_use]
    pub fn file(&self, name: &str) -> PathBuf {
        self.0.join(name)
    }

    #[must_use]
    pub fn text(&self, name: &str) -> String {
        self.file(name).to_string_lossy().into_owned()
    }

    pub fn names(&self) -> io::Result<Vec<OsString>> {
        let mut names = fs::read_dir(&self.0)?
            .map(|entry| entry.map(|entry| entry.file_name()))
            .collect::<io::Result<Vec<_>>>()?;
        names.sort();
        Ok(names)
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).ok();
    }
}

#[cfg(unix)]
pub fn mode(file: &Path) -> io::Result<u32> {
    use std::os::unix::fs::PermissionsExt;
    Ok(fs::metadata(file)?.permissions().mode() & 0o777)
}

fn javascript(module: &str, script: &str, input: &Value) -> Result<Value, Box<dyn Error>> {
    let file = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../core")
        .join(module);
    let script = format!(
        "const lib = require(process.argv[1]), input = JSON.parse(require(\"node:fs\").readFileSync(0, \"utf8\")); (async () => {{ {script} }})().then(out => process.stdout.write(JSON.stringify(out ?? null)), error => {{ console.error(error); process.exitCode = 1; }});"
    );
    let mut child = Command::new("node")
        .args(["-e", &script])
        .arg(file)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(input.to_string().as_bytes())?;
    }
    let output = child.wait_with_output()?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).into_owned().into());
    }
    Ok(serde_json::from_slice(&output.stdout)?)
}

pub fn mask(text: String) {
    FOLDERS.with_borrow_mut(|all| all.push(text));
}

fn masked(text: &str) -> String {
    FOLDERS.with_borrow(|all| {
        all.iter()
            .enumerate()
            .fold(text.to_owned(), |text, (at, path)| {
                text.replace(path, &format!("{{folder {at}}}"))
            })
    })
}

fn unmasked(text: &str) -> String {
    FOLDERS.with_borrow(|all| {
        all.iter()
            .enumerate()
            .fold(text.to_owned(), |text, (at, path)| {
                text.replace(&format!("{{folder {at}}}"), path)
            })
    })
}

fn written(folder: &Path, into: &mut BTreeMap<String, String>) -> io::Result<()> {
    for entry in fs::read_dir(folder)? {
        let path = entry?.path();
        if path.is_dir() && path.file_name().is_some_and(|name| name != ".git") {
            written(&path, into)?;
        } else if let Ok(text) = fs::read_to_string(&path) {
            into.insert(masked(&path.to_string_lossy()), masked(&text));
        }
    }
    Ok(())
}

fn everything() -> io::Result<BTreeMap<String, String>> {
    let mut files = BTreeMap::new();
    for folder in FOLDERS.with_borrow(Clone::clone) {
        if Path::new(&folder).is_dir() {
            written(Path::new(&folder), &mut files)?;
        }
    }
    Ok(files)
}

pub fn unpacked(file: &Path) -> Outcome<String> {
    let text = Command::new("gzip").arg("-dc").arg(file).output()?;
    if !text.status.success() {
        return Err(format!("{} cannot be read", file.display()).into());
    }
    Ok(String::from_utf8(text.stdout)?)
}

fn packed(text: &str, file: &Path) -> Outcome {
    let mut child = Command::new("gzip")
        .arg("-9n")
        .stdin(Stdio::piped())
        .stdout(fs::File::create(file)?)
        .spawn()?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(text.as_bytes())?;
    }
    if child.wait()?.success() {
        Ok(())
    } else {
        Err("gzip failed".into())
    }
}

pub fn recorded(
    name: &str,
    module: &str,
    script: &str,
    input: &Value,
) -> Result<Value, Box<dyn Error>> {
    let call = CALLS.with_borrow_mut(|calls| {
        let call = calls.entry(name.to_owned()).or_default();
        *call += 1;
        *call
    });
    let file = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/recorded")
        .join(format!("{name}-{call}.json.gz"));
    let digest = sha1(masked(&input.to_string()).as_bytes());
    if env::var_os("BLACKSEAL_RECORD").is_some() {
        let before = everything()?;
        let output = javascript(module, script, input)?;
        let after = everything()?;
        let files: BTreeMap<_, _> = after
            .iter()
            .filter(|(path, text)| before.get(*path) != Some(text))
            .collect();
        let gone: Vec<_> = before
            .keys()
            .filter(|path| !after.contains_key(*path))
            .collect();
        let output: Value = serde_json::from_str(&masked(&output.to_string()))?;
        let saved = json!({ "input": digest, "output": output, "files": files, "gone": gone });
        if let Some(folder) = file.parent() {
            fs::create_dir_all(folder)?;
        }
        packed(&saved.to_string(), &file)?;
    }
    let text = unpacked(&file)?;
    let saved: Value = serde_json::from_str(&unmasked(&text))?;
    if saved.get("input").and_then(Value::as_str) != Some(&digest) {
        return Err(format!("{} was recorded for other input", file.display()).into());
    }
    for path in saved
        .get("gone")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        fs::remove_file(path.as_str().unwrap_or_default()).ok();
    }
    for (path, text) in saved
        .get("files")
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
    {
        if let Some(folder) = Path::new(path).parent() {
            fs::create_dir_all(folder)?;
        }
        fs::write(path, text.as_str().unwrap_or_default())?;
    }
    Ok(saved.get("output").cloned().unwrap_or_default())
}

pub struct Random(pub u64);

impl Random {
    pub fn below(&mut self, limit: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        usize::try_from(self.0 % u64::try_from(limit.max(1)).unwrap_or(1)).unwrap_or(0)
    }

    pub fn pick<'a>(&mut self, from: &[&'a str]) -> &'a str {
        from.get(self.below(from.len()))
            .copied()
            .unwrap_or_default()
    }

    pub fn text(&mut self) -> String {
        const PIECES: &[&str] = &[
            "a", "Z", "7", " ", "  ", ".", "-", "_", "\n", "é", "Σ", "ς", "İ", "“", "’", "😀",
            "漢", "\u{301}", "٣", "\u{85}", "\u{feff}", "ß", "ǅ", "ﬃ", "word", "Words", "x9",
        ];
        let mut text = String::new();
        for _ in 0..self.below(400) {
            if self.below(20) == 0 {
                let run = "abcdefghij0123456789".repeat(self.below(12));
                text.push_str(&run);
            } else {
                text.push_str(self.pick(PIECES));
            }
        }
        text
    }
}
