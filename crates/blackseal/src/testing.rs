use std::{
    cell::RefCell,
    collections::HashMap,
    env,
    error::Error,
    ffi::OsString,
    fs, io,
    path::{Path, PathBuf},
    process::Command,
};

use serde_json::Value;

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
        Ok(Self::known(crate::store::clean_path(fs::canonicalize(path)?)))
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

pub fn unpacked(file: &Path) -> Outcome<String> {
    let text = Command::new("gzip").arg("-dc").arg(file).output()?;
    if !text.status.success() {
        return Err(format!("{} cannot be read", file.display()).into());
    }
    Ok(String::from_utf8(text.stdout)?)
}

pub fn recorded(name: &str, input: &Value) -> Result<Value, Box<dyn Error>> {
    let call = CALLS.with_borrow_mut(|calls| {
        let call = calls.entry(name.to_owned()).or_default();
        *call += 1;
        *call
    });
    let file = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/recorded")
        .join(format!("{name}-{call}.json.gz"));
    let digest = sha1(masked(&input.to_string()).as_bytes());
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
