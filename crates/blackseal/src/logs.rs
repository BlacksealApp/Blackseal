use std::{
    collections::HashMap,
    fs::{self, File, Metadata, OpenOptions},
    io::{self, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{
        Arc, LazyLock, Mutex, PoisonError, Weak,
        atomic::{AtomicUsize, Ordering},
    },
    thread,
};
#[cfg(not(unix))]
use std::time::UNIX_EPOCH;

use memchr::memrchr;

use crate::store;

const CHUNK: u64 = 1 << 20;
const MARK: u64 = 64;
const SAVE_AFTER: u64 = 256 << 10;
const THREADS: usize = 8;

pub trait Digest: Clone + Default + Send + Sync {
    fn open(&mut self) {}
    fn save(&self, draft: &mut Draft);
    fn load(saved: &mut Saved) -> Option<Self>;
}

pub trait Kind: Copy + Send + Sync {
    const MAGIC: &'static [u8];
    type Digest: Digest;
    fn block(self, digest: &mut Self::Digest, text: &[u8], at: u64);
}

pub struct Found<K> {
    pub kind: K,
    pub path: PathBuf,
    meta: Metadata,
}

impl<K> Found<K> {
    pub fn at(kind: K, path: PathBuf) -> Option<Self> {
        let meta = fs::symlink_metadata(&path).ok()?;
        let is_jsonl = path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("jsonl"));
        (meta.is_file() && is_jsonl).then_some(Self { kind, path, meta })
    }

    pub fn modified(&self) -> u64 {
        #[cfg(unix)]
        {
            nanos(
                std::os::unix::fs::MetadataExt::mtime(&self.meta),
                std::os::unix::fs::MetadataExt::mtime_nsec(&self.meta),
            )
        }
        #[cfg(not(unix))]
        {
            self.meta
                .modified()
                .ok()
                .and_then(|at| at.duration_since(UNIX_EPOCH).ok())
                .map_or(0, |d| u64::try_from(d.as_nanos()).unwrap_or(u64::MAX))
        }
    }

    fn changed(&self) -> u64 {
        #[cfg(unix)]
        {
            nanos(
                std::os::unix::fs::MetadataExt::ctime(&self.meta),
                std::os::unix::fs::MetadataExt::ctime_nsec(&self.meta),
            )
        }
        #[cfg(not(unix))]
        {
            self.modified()
        }
    }
}

#[cfg(unix)]
fn nanos(seconds: i64, nanos: i64) -> u64 {
    u64::try_from(seconds)
        .unwrap_or(0)
        .saturating_mul(1_000_000_000)
        .saturating_add(u64::try_from(nanos).unwrap_or(0))
}

#[cfg(unix)]
fn path_from_bytes(bytes: &[u8]) -> PathBuf {
    use std::{ffi::OsStr, os::unix::ffi::OsStrExt};
    PathBuf::from(OsStr::from_bytes(bytes))
}

#[cfg(not(unix))]
fn path_from_bytes(bytes: &[u8]) -> Option<PathBuf> {
    std::str::from_utf8(bytes).ok().map(PathBuf::from)
}

#[cfg(unix)]
fn path_to_bytes(path: &Path) -> &[u8] {
    use std::os::unix::ffi::OsStrExt;
    path.as_os_str().as_bytes()
}

#[cfg(not(unix))]
fn path_to_bytes(path: &Path) -> &[u8] {
    path.to_str().map_or(&[], str::as_bytes)
}

struct Log<D> {
    inode: u64,
    modified: u64,
    changed: u64,
    size: u64,
    offset: u64,
    mark: u64,
    digest: D,
}

impl<D> Log<D> {
    fn is_of<K>(&self, found: &Found<K>) -> bool {
        self.modified == found.modified() && self.changed == found.changed()
    }
}

pub struct Reading<D> {
    log: Log<D>,
    whole: Option<D>,
    read: u64,
}

impl<D> Reading<D> {
    pub fn digest(&self) -> &D {
        self.whole.as_ref().unwrap_or(&self.log.digest)
    }

    pub fn into_digest(self) -> D {
        self.whole.unwrap_or(self.log.digest)
    }
}

#[must_use]
pub fn size(size: usize) -> u64 {
    u64::try_from(size).unwrap_or(u64::MAX)
}

#[must_use]
pub fn hash(bytes: &[u8]) -> u64 {
    bytes.iter().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(*byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

#[derive(Default)]
pub struct Draft(Vec<u8>);

impl Draft {
    pub fn word(&mut self, word: u64) {
        self.0.extend(word.to_le_bytes());
    }

    pub fn bytes(&mut self, bytes: &[u8]) {
        self.word(size(bytes.len()));
        self.0.extend(bytes);
    }

    pub fn list<T>(&mut self, list: &[T], each: impl Fn(&mut Self, &T)) {
        self.word(size(list.len()));
        for item in list {
            each(self, item);
        }
    }
}

pub struct Saved<'a>(&'a [u8]);

impl<'a> Saved<'a> {
    pub fn word(&mut self) -> Option<u64> {
        let (word, rest) = self.0.split_first_chunk()?;
        self.0 = rest;
        Some(u64::from_le_bytes(*word))
    }

    pub fn bytes(&mut self) -> Option<&'a [u8]> {
        let size = usize::try_from(self.word()?).ok()?;
        let (taken, rest) = self.0.split_at_checked(size)?;
        self.0 = rest;
        Some(taken)
    }

    pub fn list<T>(&mut self, each: impl Fn(&mut Self) -> Option<T>) -> Option<Vec<T>> {
        (0..self.word()?).map(|_| each(self)).collect()
    }
}

type Cache<D> = HashMap<PathBuf, Log<D>>;

fn load<K: Kind>(file: &Path) -> Option<Cache<K::Digest>> {
    let bytes = fs::read(file).ok()?;
    let mut saved = Saved(bytes.strip_prefix(K::MAGIC)?);
    let mut cache = Cache::new();
    while !saved.0.is_empty() {
        #[cfg(unix)]
        let path = path_from_bytes(saved.bytes()?);
        #[cfg(not(unix))]
        let path = path_from_bytes(saved.bytes()?)?;
        let log = Log {
            inode: saved.word()?,
            modified: saved.word()?,
            changed: saved.word()?,
            size: saved.word()?,
            offset: saved.word()?,
            mark: saved.word()?,
            digest: K::Digest::load(&mut saved)?,
        };
        cache.insert(path, log);
    }
    Some(cache)
}

fn save<K: Kind>(file: &Path, logs: &[(Found<K>, Reading<K::Digest>)]) -> io::Result<()> {
    let mut draft = Draft(K::MAGIC.to_vec());
    for (found, Reading { log, .. }) in logs {
        draft.bytes(path_to_bytes(&found.path));
        draft.word(log.inode);
        draft.word(log.modified);
        draft.word(log.changed);
        draft.word(log.size);
        draft.word(log.offset);
        draft.word(log.mark);
        log.digest.save(&mut draft);
    }
    if let Some(folder) = file.parent() {
        fs::create_dir_all(folder)?;
    }
    let temporary = file.with_extension(format!("{:016x}.tmp", store::random()));
    let mut open =
        store::private(OpenOptions::new().write(true).create_new(true)).open(&temporary)?;
    let written = open.write_all(&draft.0);
    drop(open);
    let written = written.and_then(|()| fs::rename(&temporary, file));
    if written.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    written
}

fn mark(file: &File, offset: u64) -> io::Result<u64> {
    let mut before = vec![0; usize::try_from(offset.min(MARK)).unwrap_or(0)];
    store::read_exact_at(file, &mut before, offset.saturating_sub(MARK))?;
    Ok(hash(&before))
}

fn read<K: Kind>(
    found: &Found<K>,
    known: Option<Log<K::Digest>>,
) -> io::Result<Reading<K::Digest>> {
    let mut file = File::open(&found.path)?;
    let end = found.meta.len();
    let inode = store::file_id(&found.meta);
    let mut log = known
        .filter(|log| log.inode == inode && log.offset < end)
        .filter(|log| log.size < end || log.is_of(found))
        .filter(|log| mark(&file, log.offset).is_ok_and(|mark| mark == log.mark))
        .unwrap_or(Log {
            inode,
            modified: 0,
            changed: 0,
            size: 0,
            offset: 0,
            mark: 0,
            digest: K::Digest::default(),
        });
    log.modified = found.modified();
    log.changed = found.changed();
    log.size = end;
    log.digest.open();
    file.seek(SeekFrom::Start(log.offset))?;
    let mut rest = file.take(end - log.offset);
    let (mut buffer, mut read) = (Vec::new(), 0);
    loop {
        let held = buffer.len();
        let got = (&mut rest).take(CHUNK).read_to_end(&mut buffer)?;
        if got == 0 {
            break;
        }
        read += size(got);
        let fresh = buffer.get(held..).unwrap_or_default();
        let Some(end) = memrchr(b'\n', fresh).map(|end| held + end + 1) else {
            continue;
        };
        let lines = buffer.get(..end).unwrap_or_default();
        found.kind.block(&mut log.digest, lines, log.offset);
        log.offset += size(end);
        buffer.drain(..end);
    }
    log.mark = mark(rest.get_ref(), log.offset)?;
    let whole = (!buffer.is_empty()).then(|| {
        let mut whole = log.digest.clone();
        found.kind.block(&mut whole, &buffer, log.offset);
        whole
    });
    Ok(Reading { log, whole, read })
}

pub fn parallel<T: Send, R: Send>(jobs: Vec<T>, work: impl Fn(T) -> R + Sync) -> Vec<R> {
    let jobs: Vec<_> = jobs.into_iter().map(|job| Mutex::new(Some(job))).collect();
    let (next, done) = (AtomicUsize::new(0), Mutex::new(Vec::new()));
    let run = || {
        loop {
            let order = next.fetch_add(1, Ordering::Relaxed);
            let Some(job) = jobs.get(order) else { break };
            let job = job.lock().unwrap_or_else(PoisonError::into_inner).take();
            if let Some(result) = job.map(&work) {
                let mut done = done.lock().unwrap_or_else(PoisonError::into_inner);
                done.push((order, result));
            }
        }
    };
    thread::scope(|scope| {
        for _ in 1..jobs.len().min(THREADS) {
            scope.spawn(run);
        }
        run();
    });
    let mut done = done.into_inner().unwrap_or_else(PoisonError::into_inner);
    done.sort_by_key(|(order, _)| *order);
    done.into_iter().map(|(_, result)| result).collect()
}

fn builder(file: &Path) -> Arc<Mutex<()>> {
    type Builders = HashMap<PathBuf, Weak<Mutex<()>>>;
    static BUILDERS: LazyLock<Mutex<Builders>> = LazyLock::new(Mutex::default);
    let mut builders = BUILDERS.lock().unwrap_or_else(PoisonError::into_inner);
    if let Some(active) = builders.get(file).and_then(Weak::upgrade) {
        return active;
    }
    builders.retain(|_, active| active.strong_count() > 0);
    let active = Arc::new(Mutex::new(()));
    builders.insert(file.to_owned(), Arc::downgrade(&active));
    active
}

pub fn refresh<K: Kind>(
    find: impl FnOnce() -> Vec<Found<K>>,
    file: &Path,
) -> Vec<(Found<K>, Reading<K::Digest>)> {
    let (found, cache) = thread::scope(|scope| {
        let cache = scope.spawn(|| load::<K>(file));
        (find(), cache.join().unwrap_or_default())
    });
    let building = cache.is_none().then(|| builder(file));
    let guard = building
        .as_ref()
        .map(|lock| lock.lock().unwrap_or_else(PoisonError::into_inner));
    let cache = cache.or_else(|| load::<K>(file));
    let mut stale = cache.is_none();
    let _building = guard.filter(|_| stale);
    let mut cache = cache.unwrap_or_default();
    let (mut done, mut changed) = (Vec::new(), Vec::new());
    for (order, found) in found.into_iter().enumerate() {
        match cache.remove(&found.path) {
            Some(log)
                if log.inode == store::file_id(&found.meta)
                    && log.offset == found.meta.len()
                    && log.is_of(&found) =>
            {
                let reading = Reading {
                    log,
                    whole: None,
                    read: 0,
                };
                done.push((order, (found, reading)));
            }
            known => changed.push((order, found, known)),
        }
    }
    changed.sort_by_key(|(_, found, known)| {
        let offset = known.as_ref().map_or(0, |log| log.offset);
        std::cmp::Reverse(found.meta.len().saturating_sub(offset))
    });
    let read = parallel(changed, |(order, found, known)| {
        let reading = read(&found, known).ok()?;
        Some((order, (found, reading)))
    });
    done.extend(read.into_iter().flatten());
    done.sort_by_key(|(order, _)| *order);
    let logs: Vec<_> = done.into_iter().map(|(_, log)| log).collect();
    stale |= !cache.is_empty();
    stale |= logs.iter().map(|(_, log)| log.read).sum::<u64>() > SAVE_AFTER;
    if stale && let Err(error) = save(file, &logs) {
        eprintln!("The log index was not saved: {error}");
    }
    logs
}

#[cfg(test)]
mod tests {
    use super::{Found, parallel, refresh};
    use crate::{
        testing::{Folder, Outcome},
        usage::Provider,
    };
    use std::{fs, sync::Barrier};

    #[test]
    fn concurrent_cold_reads_build_one_index_and_pick_up_new_logs() -> Outcome {
        let folder = Folder::new()?;
        let file = folder.file("sample.jsonl");
        let cache = folder.file("index");
        let line = b"{}\n";
        fs::write(&file, line)?;
        let ready = Barrier::new(3);
        let mut reads = parallel(vec![(); 3], |()| {
            let found = Found::at(Provider::Claude, file.clone());
            let logs = refresh(
                || {
                    ready.wait();
                    found.into_iter().collect()
                },
                &cache,
            );
            logs.first().map(|(_, reading)| reading.read)
        });
        reads.sort_unstable();
        assert_eq!(reads, [Some(0), Some(0), Some(3)]);
        let next = folder.file("second.jsonl");
        fs::write(&next, line)?;
        let logs = refresh(
            || {
                [file, next]
                    .into_iter()
                    .filter_map(|p| Found::at(Provider::Claude, p))
                    .collect()
            },
            &cache,
        );
        assert_eq!(logs.len(), 2);
        assert_eq!(logs.iter().map(|(_, reading)| reading.read).sum::<u64>(), 3);
        Ok(())
    }
}
