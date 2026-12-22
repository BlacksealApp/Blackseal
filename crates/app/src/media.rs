use std::{
    collections::VecDeque,
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::UNIX_EPOCH,
};

use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};

use crate::client::lock;

const SIZES: [u64; 3] = [96, 320, 900];
const KEPT: usize = 300;

pub struct Media {
    helper: PathBuf,
    kept: Mutex<VecDeque<(String, Option<String>)>>,
    slots: [Mutex<()>; 4],
    turn: AtomicUsize,
}

impl Media {
    pub fn new(helper: PathBuf) -> Self {
        Self {
            helper,
            kept: Mutex::default(),
            slots: Default::default(),
            turn: AtomicUsize::new(0),
        }
    }

    fn draw(&self, file: &str, size: u64) -> Option<String> {
        let turn = self.turn.fetch_add(1, Ordering::Relaxed) % self.slots.len();
        let _slot = self.slots.get(turn).map(lock);
        let made = Command::new(&self.helper)
            .args(["thumb", &size.to_string(), file])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .ok()
            .filter(|made| made.status.success() && !made.stdout.is_empty())?;
        Some(format!(
            "data:image/png;base64,{}",
            STANDARD.encode(made.stdout)
        ))
    }

    pub fn trusted(&self, ask: bool) -> bool {
        Command::new(&self.helper)
            .args(["trusted", if ask { "ask" } else { "check" }])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .is_ok_and(|said| said.stdout == b"true")
    }

    pub fn thumbnail(&self, file: &str, size: Option<u64>) -> Value {
        let Ok(meta) = fs::metadata(file) else {
            return json!({ "missing": true });
        };
        let size = size.filter(|size| SIZES.contains(size)).unwrap_or(320);
        let changed = meta
            .modified()
            .ok()
            .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
            .unwrap_or_default()
            .as_nanos();
        let key = format!("{file}:{changed}:{size}");
        let saved = lock(&self.kept)
            .iter()
            .find(|(known, _)| *known == key)
            .map(|(_, url)| url.clone());
        let url = saved.unwrap_or_else(|| {
            let url = self.draw(file, size);
            let mut kept = lock(&self.kept);
            kept.push_back((key, url.clone()));
            if kept.len() > KEPT {
                kept.pop_front();
            }
            url
        });
        json!({ "url": url, "bytes": meta.len() })
    }

    pub fn share(&self, files: &[String]) -> Result<(), String> {
        if files.is_empty() || !files.iter().all(|file| Path::new(file).exists()) {
            return Err("That file was moved or deleted.".into());
        }
        let mut menu = Command::new(&self.helper)
            .arg("share")
            .args(files)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|error| error.to_string())?;
        std::thread::spawn(move || menu.wait());
        Ok(())
    }
}
