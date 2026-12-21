use std::{
    env,
    error::Error,
    ffi::OsString,
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

use serde_json::Value;

use crate::store::{create_dir, random};

pub type Outcome<T = ()> = Result<T, Box<dyn Error>>;

pub struct Folder(pub PathBuf);

impl Folder {
    pub fn new() -> io::Result<Self> {
        let path = env::temp_dir().join(format!("bsh-rust-{:016x}", random()));
        create_dir(&path)?;
        Ok(Self(fs::canonicalize(path)?))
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

pub fn javascript(module: &str, script: &str, input: &Value) -> Result<Value, Box<dyn Error>> {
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
