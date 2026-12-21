use std::{
    collections::HashSet,
    fs::{self, Metadata},
    path::{Path, PathBuf},
};

use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use crate::store::{create_dir, write_atomic};

const BYTES: usize = 4096;
const FILE_BYTES: u64 = 24_000_000;
const ROWS: usize = 4000;

#[must_use]
pub fn digest(data: &[u8]) -> String {
    format!("{:x}", Sha256::digest(data))
}

#[cfg(unix)]
#[must_use]
pub fn stamp(meta: &Metadata) -> String {
    use std::os::unix::fs::MetadataExt;
    let nanos = |seconds: i64, nanos: i64| i128::from(seconds) * 1_000_000_000 + i128::from(nanos);
    format!(
        "{}/{}/{}/{}/{}",
        meta.dev(),
        meta.ino(),
        meta.len(),
        nanos(meta.mtime(), meta.mtime_nsec()),
        nanos(meta.ctime(), meta.ctime_nsec())
    )
}

#[cfg(not(unix))]
#[must_use]
pub fn stamp(meta: &Metadata) -> String {
    format!(
        "{}/{:?}/{:?}",
        meta.len(),
        meta.modified().ok(),
        meta.created().ok()
    )
}

fn grams(text: &str) -> impl Iterator<Item = (usize, u8)> {
    let units: Vec<u32> = text
        .encode_utf16()
        .map(|unit| if unit == 962 { 963 } else { u32::from(unit) })
        .collect();
    (2..units.len()).filter_map(move |end| {
        let window = units.get(end - 2..=end)?;
        let mixed = window.iter().fold(0_u32, |mixed, unit| {
            mixed.wrapping_mul(257).wrapping_add(*unit)
        });
        let key = usize::try_from(mixed.wrapping_mul(2_654_435_761) >> 17).ok()?;
        Some((key >> 3, 1 << (key & 7)))
    })
}

pub struct Index {
    dir: PathBuf,
    file: PathBuf,
    rows: Map<String, Value>,
    dirty: bool,
}

fn checked(row: &Value, allowed: &HashSet<String>) -> Option<(String, Value)> {
    let [key, version, data, check] = row.as_array()?.as_slice() else {
        return None;
    };
    let (key, version, data) = (key.as_str()?, version.as_str()?, data.as_str()?);
    let whole = allowed.contains(key)
        && check.as_str()? == digest(format!("{key}{version}{data}").as_bytes())
        && STANDARD.decode(data).is_ok_and(|bits| bits.len() == BYTES);
    whole.then(|| (key.to_owned(), json!([version, data, check])))
}

fn is_dir(dir: &Path) -> Option<bool> {
    fs::symlink_metadata(dir).ok().map(|meta| meta.is_dir())
}

impl Index {
    #[must_use]
    pub fn open<'a>(
        dir: &Path,
        scope: &str,
        files: impl Iterator<Item = &'a String>,
    ) -> Option<Self> {
        let name = digest(format!("sigma\0{scope}").as_bytes());
        let mut index = Self {
            dir: dir.to_owned(),
            file: dir.join(format!("{name}.json")),
            rows: Map::new(),
            dirty: false,
        };
        match is_dir(dir) {
            Some(false) => return None,
            Some(true) => index.load(&files.map(|file| digest(file.as_bytes())).collect()),
            None => {}
        }
        Some(index)
    }

    fn load(&mut self, allowed: &HashSet<String>) {
        let small = fs::symlink_metadata(&self.file)
            .is_ok_and(|meta| meta.is_file() && meta.len() <= FILE_BYTES);
        let rows = small
            .then(|| fs::read(&self.file).ok())
            .flatten()
            .and_then(|raw| serde_json::from_slice::<Vec<Value>>(&raw).ok());
        for row in rows.unwrap_or_default() {
            match checked(&row, allowed) {
                Some((key, row)) => {
                    self.rows.insert(key, row);
                }
                None => self.dirty = true,
            }
        }
    }

    pub fn accepts(
        &mut self,
        name: &str,
        version: &str,
        words: &[String],
        load: Option<&str>,
    ) -> Option<bool> {
        let key = digest(name.as_bytes());
        let part = |row: &Value, at: usize| row.get(at).and_then(Value::as_str).map(str::to_owned);
        let saved = self
            .rows
            .get(&key)
            .filter(|row| part(row, 0).as_deref() == Some(version))
            .and_then(|row| STANDARD.decode(part(row, 1)?).ok());
        let bits = if let Some(bits) = saved {
            bits
        } else {
            let lower = load?.to_lowercase();
            let mut bits = vec![0_u8; BYTES];
            for (at, mask) in grams(&lower) {
                if let Some(byte) = bits.get_mut(at) {
                    *byte |= mask;
                }
            }
            let data = STANDARD.encode(&bits);
            let check = digest(format!("{key}{version}{data}").as_bytes());
            self.rows.insert(key, json!([version, data, check]));
            self.dirty = true;
            bits
        };
        Some(words.iter().all(|word| {
            grams(word).all(|(at, mask)| bits.get(at).is_some_and(|byte| byte & mask != 0))
        }))
    }

    pub fn flush(&self) {
        if !self.dirty || create_dir(&self.dir).is_err() || is_dir(&self.dir) != Some(true) {
            return;
        }
        let rows: Vec<Value> = self
            .rows
            .iter()
            .skip(self.rows.len().saturating_sub(ROWS))
            .map(|(key, row)| {
                let mut whole = vec![Value::from(key.as_str())];
                whole.extend(row.as_array().into_iter().flatten().cloned());
                whole.into()
            })
            .collect();
        write_atomic(&self.file, &Value::from(rows).to_string()).ok();
    }
}
