use std::{
    collections::{HashMap, HashSet},
    env, fs, io,
    path::{Path, PathBuf},
    process::Command,
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use regex::Regex;
use serde_json::{Map, Value, json};

use crate::{
    files::is_secret,
    search_index::{Index, digest, stamp},
    store::truthy,
    text,
    workspace::{display, normalize},
    worktree::capture,
};

const SCANNED: usize = 2500;
const HITS: usize = 16;
const FOUND: usize = 60;
const SOURCE_BYTES: u64 = 256_000;
const LISTING: usize = 4_000_000;
const LISTING_TIME: Duration = Duration::from_secs(5);
const ROOTS: usize = 6;
const EXCERPTS: usize = 100;
const SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
const REASONS: [&str; 4] = [
    "related test",
    "dependency",
    "missing context",
    "unexpected failure",
];
const SPACE: &str = r"[\t\n\x0B\x0C\r \xA0\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}]";

#[derive(Default)]
pub struct Page {
    pub start: usize,
    pub seen: HashSet<String>,
    pub advance: usize,
}

struct Excerpt {
    version: String,
    hashes: Vec<String>,
    truncated: bool,
}

#[derive(Default)]
pub struct Turn {
    pub task: Map<String, Value>,
    excerpts: Vec<(String, Excerpt)>,
    scope: HashMap<String, (HashSet<String>, usize)>,
}

impl Turn {
    pub fn forget(&mut self) {
        self.excerpts.clear();
    }
}

#[derive(Clone)]
struct Symbol {
    name: String,
    line: usize,
}

struct Entry {
    stamp: String,
    symbols: Vec<Symbol>,
}

struct Patterns {
    source: Regex,
    skipped: Regex,
    refused: Regex,
    symbol: Regex,
    test: Regex,
}

type Cache = HashMap<String, Entry>;

pub struct CodeIndex {
    patterns: Patterns,
    roots: Vec<(PathBuf, Cache)>,
}

struct Project {
    root: PathBuf,
    home: String,
    files: Vec<String>,
    known: HashSet<String>,
}

struct Source {
    stamp: String,
    text: Option<String>,
}

fn refuse<T>(message: &str) -> io::Result<T> {
    Err(io::Error::other(message))
}

#[must_use]
pub fn row_key(row: &Value) -> String {
    let parts: Vec<_> = ["file", "line", "id", "n"]
        .iter()
        .map(|name| row.get(name).cloned().unwrap_or_default())
        .collect();
    Value::from(parts).to_string()
}

fn pattern(source: &str) -> io::Result<Regex> {
    Regex::new(source).map_err(io::Error::other)
}

impl Patterns {
    fn new() -> io::Result<Self> {
        Ok(Self {
            source: pattern(
                r"(?i-u)\.(?:[cm]?[jt]sx?|css|html|swift|m|mm|py|rs|go|java|rb|cpp|hpp|c|h)$",
            )?,
            skipped: pattern(
                r"(?i-u)(^|/)(?:\.|node_modules/|vendor/|build/|out/|dist/|coverage/|generated/|target/)|(?:^|[./_-])(?:min|generated|bundle)\.|(?:^|/)(?:credentials|private[-_]key|tokens?)[.]",
            )?,
            refused: pattern(
                r"\x00|\x{FFFD}|(?i-u:-----BEGIN )[^\n\r\x{2028}\x{2029}]*(?i-u:PRIVATE KEY-----)|(?i-u:@generated|automatically generated)",
            )?,
            symbol: pattern(&format!(
                r"^{SPACE}*(?:(?:export|default|async|public|private|static|final|pub){SPACE}+)*(?:function|class|const|let|var|def|func|fn|struct|enum|interface|type){SPACE}+((?-u:[\w$])+)"
            ))?,
            test: pattern(r"(?:^|/)(?:tests?|__tests__)/|\.(?:spec|test)\.")?,
        })
    }

    fn eligible(&self, file: &str) -> bool {
        self.source.is_match(file) && !self.skipped.is_match(file)
    }

    fn symbols(&self, content: &str) -> Vec<Symbol> {
        content
            .split('\n')
            .enumerate()
            .filter_map(|(index, line)| {
                let name = self.symbol.captures(line)?.get(1)?.as_str();
                Some(Symbol {
                    name: text::cut(name, 100).to_owned(),
                    line: index + 1,
                })
            })
            .take(300)
            .collect()
    }
}

fn listed(root: &Path, flags: &[&str]) -> io::Result<String> {
    let args = [&["ls-files", "--cached"], flags, &["-z", "--", "."]].concat();
    let output = capture(
        Command::new("git").args(&args).current_dir(root),
        Some(LISTING_TIME),
    )?;
    if output.stdout.len() > LISTING {
        return refuse("stdout maxBuffer length exceeded");
    }
    if let Some(problem) = output.problem(&format!("git {}", args.join(" "))) {
        return Err(io::Error::other(problem));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn worktree(cwd: &str, folder: &Value) -> io::Result<String> {
    let wanted = folder
        .as_str()
        .filter(|folder| Path::new(folder).is_absolute())
        .and_then(|folder| fs::canonicalize(folder).ok());
    if let Some(wanted) = wanted {
        let args = ["worktree", "list", "--porcelain", "-z"];
        let output = capture(
            Command::new("git").args(args).current_dir(cwd),
            Some(LISTING_TIME),
        )?;
        if let Some(problem) = output.problem(&format!("git {}", args.join(" "))) {
            return Err(io::Error::other(problem));
        }
        let listed = String::from_utf8_lossy(&output.stdout);
        let known = listed
            .split('\0')
            .filter_map(|line| line.strip_prefix("worktree "))
            .any(|path| fs::canonicalize(path).is_ok_and(|path| path == wanted));
        if known {
            return Ok(wanted.to_string_lossy().into_owned());
        }
    }
    refuse("Choose the full path of a worktree of this project.")
}

impl Project {
    fn open(patterns: &Patterns, cwd: &str) -> io::Result<Self> {
        let root = fs::canonicalize(cwd)?;
        let (tracked, excluded) = thread::scope(|scope| {
            let excluded = scope.spawn(|| listed(&root, &["--ignored", "--exclude-standard"]));
            (listed(&root, &[]), excluded.join())
        });
        let tracked = tracked?;
        let excluded = excluded.map_err(|_| io::Error::other("git ls-files failed"))??;
        let ignored: HashSet<&str> = excluded.split('\0').collect();
        let mut known = HashSet::new();
        let files = tracked
            .split('\0')
            .filter(|file| {
                text::units(file) <= 320 && patterns.eligible(file) && !ignored.contains(file)
            })
            .filter(|file| known.insert((*file).to_owned()))
            .map(str::to_owned)
            .collect();
        let home = env::home_dir().map_or_default(|home| display(&home));
        Ok(Self {
            root,
            home,
            files,
            known,
        })
    }

    fn found(&self, file: &str) -> Option<(PathBuf, fs::Metadata)> {
        let full = normalize(&self.root.join(file));
        if is_secret(&display(&full), &self.home, &[])
            || full == self.root
            || !full.starts_with(&self.root)
            || fs::canonicalize(&full).ok()? != full
        {
            return None;
        }
        let meta = fs::metadata(&full).ok()?;
        (meta.is_file() && meta.len() <= SOURCE_BYTES).then_some((full, meta))
    }

    fn source(
        &self,
        patterns: &Patterns,
        file: &str,
        cached: Option<&str>,
        mut filter: Option<&mut Index>,
        words: &[String],
    ) -> Option<Source> {
        let (full, meta) = self.found(file)?;
        let stamp = stamp(&meta);
        if let Some(filter) = filter.as_deref_mut()
            && filter.accepts(file, &stamp, words, None) == Some(false)
        {
            return None;
        }
        if cached == Some(stamp.as_str()) {
            return Some(Source { stamp, text: None });
        }
        let content = String::from_utf8_lossy(&fs::read(full).ok()?).into_owned();
        if patterns.refused.is_match(&content) {
            return None;
        }
        if let Some(filter) = filter
            && filter.accepts(file, &stamp, words, Some(&content)) != Some(true)
        {
            return None;
        }
        Some(Source {
            stamp,
            text: Some(content),
        })
    }

    fn fresh(&self, patterns: &Patterns, file: &str) -> Option<String> {
        self.source(patterns, file, None, None, &[])?.text
    }

    fn filter(&self, dir: Option<&Path>) -> Option<Index> {
        Index::open(dir?, &display(&self.root), self.files.iter())
    }
}

fn lines(content: &str) -> Vec<&str> {
    let mut parts = content.split('\n').peekable();
    let mut lines = Vec::new();
    while let Some(line) = parts.next() {
        let ended = parts.peek().is_some();
        lines.push(match line.strip_suffix('\r') {
            Some(short) if ended => short,
            _ => line,
        });
    }
    lines
}

fn limit(value: Option<&Value>, fallback: usize, max: usize) -> usize {
    let Some(number) = value
        .and_then(Value::as_f64)
        .filter(|number| number.fract() == 0.0 && number.abs() <= SAFE_INTEGER)
    else {
        return fallback;
    };
    if number < 1.0 {
        return 1;
    }
    format!("{number:.0}")
        .parse()
        .map_or(max, |number: usize| number.min(max))
}

fn literal_query(args: &Value) -> io::Result<&str> {
    args.get("query")
        .and_then(Value::as_str)
        .filter(|query| {
            !text::trim(query).is_empty()
                && text::units(query) <= 160
                && !query.contains(['\r', '\n'])
        })
        .map_or_else(
            || refuse("Enter a single literal up to 160 characters."),
            Ok,
        )
}

fn literal(
    patterns: &Patterns,
    project: &Project,
    args: &Value,
    dir: Option<&Path>,
    page: &mut Page,
) -> io::Result<Value> {
    let query = literal_query(args)?;
    let words = if query.bytes().all(|byte| (b' '..=b'~').contains(&byte)) {
        vec![query.to_lowercase()]
    } else {
        Vec::new()
    };
    let mut filter = project.filter(dir);
    let mut hits = Vec::new();
    let mut partial = false;
    let mut rest = project.files.iter().skip(page.start);
    let mut scanned = 0;
    'scan: for file in rest.by_ref() {
        scanned += 1;
        if scanned > SCANNED {
            partial = true;
            page.advance = page.start + SCANNED;
            break;
        }
        let Some(content) = project
            .source(patterns, file, None, filter.as_mut(), &words)
            .and_then(|source| source.text)
            .filter(|content| content.contains(query))
        else {
            continue;
        };
        for (index, line) in lines(&content).into_iter().enumerate() {
            let Some((before, _)) = line.split_once(query) else {
                continue;
            };
            let mut hit = json!({ "file": file, "line": index + 1 });
            if page.seen.contains(&row_key(&hit)) {
                continue;
            }
            if hits.len() == HITS {
                partial = true;
                break 'scan;
            }
            let at = text::units(before);
            let start = at.saturating_sub(60);
            if let Some(hit) = hit.as_object_mut() {
                hit.insert("column".into(), (at + 1).into());
                hit.insert("text".into(), text::slice(line, start, start + 240).into());
            }
            hits.push(hit);
        }
    }
    if let Some(filter) = &filter {
        filter.flush();
    }
    Ok(json!({ "hits": hits, "partial": partial }))
}

fn search(
    patterns: &Patterns,
    project: &Project,
    cache: &mut Cache,
    args: &Value,
    dir: Option<&Path>,
    page: &mut Page,
) -> io::Result<Value> {
    let given = args
        .get("query")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let query = text::trim(given).to_lowercase();
    if query.is_empty() || text::units(&query) > 120 {
        return refuse("Enter a short symbol or file name.");
    }
    cache.retain(|file, _| project.known.contains(file));
    let mut filter = project.filter(dir);
    let mut candidates: Vec<(&String, bool)> = project
        .files
        .iter()
        .map(|file| (file, file.to_lowercase().contains(&query)))
        .collect();
    candidates.sort_by_key(|(_, named)| !named);
    let mut hits: Vec<(Value, bool)> = Vec::new();
    for &(file, named) in candidates.iter().skip(page.start).take(SCANNED) {
        let words = if named { vec![] } else { vec![query.clone()] };
        let cached = cache.get(file).map(|entry| entry.stamp.as_str());
        let Some(source) = project.source(patterns, file, cached, filter.as_mut(), &words) else {
            continue;
        };
        if let Some(content) = source.text {
            let entry = Entry {
                stamp: source.stamp,
                symbols: patterns.symbols(&content),
            };
            cache.insert(file.clone(), entry);
        }
        for symbol in cache.get(file).into_iter().flat_map(|entry| &entry.symbols) {
            let lower = symbol.name.to_lowercase();
            let hit = json!({ "file": file, "name": symbol.name, "line": symbol.line });
            if lower.contains(&query) && !page.seen.contains(&row_key(&hit)) {
                hits.push((hit, lower == query));
            }
            if hits.len() >= FOUND {
                break;
            }
        }
        let hit = json!({ "file": file });
        if named && !page.seen.contains(&row_key(&hit)) {
            hits.push((hit, false));
        }
        if hits.len() >= FOUND {
            break;
        }
    }
    if let Some(filter) = &filter {
        filter.flush();
    }
    hits.sort_by_key(|(_, exact)| !exact);
    if hits.len() <= HITS && candidates.len() > page.start + SCANNED {
        page.advance = page.start + SCANNED;
    }
    let partial = page.advance != 0 || hits.len() > HITS;
    let hits: Vec<_> = hits.into_iter().take(HITS).map(|(hit, _)| hit).collect();
    Ok(json!({ "hits": hits, "partial": partial }))
}

fn related(patterns: &Patterns, project: &Project, file: &str) -> Vec<String> {
    let name = |file: &str| file.rsplit('/').next().unwrap_or_default().to_owned();
    let full = name(file);
    let base = full.split('.').next().unwrap_or_default();
    project
        .files
        .iter()
        .filter(|other| patterns.test.is_match(other) && name(other).contains(base))
        .filter(|other| project.fresh(patterns, other).is_some())
        .take(12)
        .cloned()
        .collect()
}

fn around(content: &str, args: &Value) -> io::Result<usize> {
    let query = literal_query(args)?;
    let Some(line) = lines(content).iter().position(|line| line.contains(query)) else {
        return refuse("Literal not found in this file.");
    };
    let above = (limit(args.get("count"), 40, 100) - 1).min(3);
    Ok((line + 1).saturating_sub(above).max(1))
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|since| u64::try_from(since.as_millis()).ok())
        .unwrap_or_default()
}

impl Turn {
    #[must_use]
    pub fn new(task: Map<String, Value>) -> Self {
        Self {
            task,
            ..Self::default()
        }
    }

    fn id(&self) -> String {
        self.task.get("id").map_or_default(Value::to_string)
    }

    fn charge(&mut self, file: &str, count: usize, reason: Option<&Value>) -> io::Result<()> {
        let (files, most) = match self.task.get("mode").and_then(Value::as_str) {
            Some("quick") => (3, 150),
            Some("standard") => (8, 500),
            _ => return Ok(()),
        };
        if count == 0 {
            return Ok(());
        }
        let (read, total) = self.scope.entry(self.id()).or_default();
        let over = read.len() + usize::from(!read.contains(file)) > files || *total + count > most;
        if !truthy(self.task.get("reason")) && over {
            let Some(reason) = reason
                .and_then(Value::as_str)
                .filter(|reason| REASONS.contains(reason))
            else {
                return refuse(&format!(
                    "Read target reached. Retry with reason: {}.",
                    REASONS.join(", ")
                ));
            };
            self.task.insert("reason".into(), reason.into());
            self.task.insert("expandedAt".into(), now().into());
        }
        read.insert(file.to_owned());
        *total += count;
        self.task.insert("readFiles".into(), read.len().into());
        self.task.insert("readLines".into(), (*total).into());
        Ok(())
    }

    fn remember(&mut self, key: String, excerpt: Excerpt) {
        match self.excerpts.iter_mut().find(|(known, _)| *known == key) {
            Some((_, old)) => *old = excerpt,
            None => self.excerpts.push((key, excerpt)),
        }
        if self.excerpts.len() > EXCERPTS {
            self.excerpts.remove(0);
        }
    }

    fn read(
        &mut self,
        root: &Path,
        content: &str,
        start: Option<&Value>,
        args: &Value,
        tests: Option<&Value>,
        left: usize,
    ) -> io::Result<Value> {
        let file = args.get("file").and_then(Value::as_str).unwrap_or_default();
        let all = lines(content);
        let first = limit(start, 1, all.len());
        let count = limit(args.get("count"), 40, 100);
        let selected: Vec<_> = all.iter().skip(first - 1).take(count).copied().collect();
        let whole = selected.join("\n");
        let part = text::cut(&whole, 10_000);
        let truncated = part.len() < whole.len();
        let version: String = digest(content.as_bytes()).chars().take(20).collect();
        let key = json!([display(root), self.task.get("id"), file, first, count]).to_string();
        let old = self
            .excerpts
            .iter()
            .find(|(known, _)| *known == key)
            .map(|(_, old)| old)
            .filter(|_| !truthy(args.get("reread")));
        let with = |mut result: Value| {
            if let (Some(result), Some(tests)) = (result.as_object_mut(), tests) {
                result.insert("related".into(), tests.clone());
            }
            result
        };
        if old.is_some_and(|old| old.version == version) {
            let mut result = with(json!({ "file": file, "version": version }));
            if let Some(result) = result.as_object_mut() {
                result.insert("unchanged".into(), true.into());
                result.insert(
                    "hint".into(),
                    "Set reread to true for the full excerpt.".into(),
                );
            }
            return Ok(result);
        }
        let hashes: Vec<String> = part
            .split('\n')
            .map(|line| digest(line.as_bytes()).chars().take(20).collect())
            .collect();
        let mut length = hashes.len();
        let changed = old
            .filter(|old| !truncated && !old.truncated && old.hashes.len() == hashes.len())
            .map(|old| {
                part.split('\n')
                    .enumerate()
                    .filter(|&(index, _)| hashes.get(index) != old.hashes.get(index))
                    .map(|(index, line)| json!({ "line": first + index, "text": line }))
                    .collect::<Vec<_>>()
            })
            .filter(|changed| changed.len() < hashes.len());
        let result = if let Some(changed) = changed {
            length = changed.len();
            json!({ "file": file, "version": version, "changed": changed, "start": first, "lines": length })
        } else {
            json!({ "file": file, "version": version, "start": first, "lines": length, "text": part, "truncated": truncated })
        };
        let result = with(result);
        if text::units(&result.to_string()) > left {
            return Ok(result);
        }
        self.charge(file, length, args.get("reason"))?;
        self.remember(
            key,
            Excerpt {
                version,
                hashes,
                truncated,
            },
        );
        Ok(result)
    }
}

impl CodeIndex {
    pub fn new() -> io::Result<Self> {
        Ok(Self {
            patterns: Patterns::new()?,
            roots: Vec::new(),
        })
    }

    pub fn lookup(
        &mut self,
        cwd: &str,
        turn: &mut Turn,
        args: &Value,
        dir: Option<&Path>,
        page: &mut Page,
        left: usize,
    ) -> io::Result<Value> {
        let other = match args.get("folder") {
            None | Some(Value::Null) => None,
            Some(folder) => Some(worktree(cwd, folder)?),
        };
        let project = Project::open(&self.patterns, other.as_deref().unwrap_or(cwd))?;
        let action = args.get("action").and_then(Value::as_str);
        if action == Some("literal") {
            return literal(&self.patterns, &project, args, dir, page);
        }
        if action == Some("search") {
            let at = self
                .roots
                .iter()
                .position(|(root, _)| *root == project.root);
            let at = at.unwrap_or_else(|| {
                self.roots.push((project.root.clone(), Cache::new()));
                if self.roots.len() > ROOTS {
                    self.roots.remove(0);
                }
                self.roots.len() - 1
            });
            let Some((_, cache)) = self.roots.get_mut(at) else {
                return refuse("Code search cache unavailable.");
            };
            return search(&self.patterns, &project, cache, args, dir, page);
        }
        let Some(file) = args
            .get("file")
            .and_then(Value::as_str)
            .filter(|file| project.known.contains(*file))
        else {
            return refuse("Choose a tracked project source file.");
        };
        let Some(content) = project.fresh(&self.patterns, file) else {
            return refuse("Source unavailable or excluded.");
        };
        let inspect = action == Some("inspect");
        let found = (inspect && args.get("query").is_some_and(|query| !query.is_null()))
            .then(|| around(&content, args))
            .transpose()?
            .map(Value::from);
        let tests = (inspect || action == Some("tests"))
            .then(|| Value::from(related(&self.patterns, &project, file)));
        if action == Some("tests") {
            return Ok(json!({ "tests": tests }));
        }
        if action != Some("read") && !inspect {
            return refuse("Choose search, literal, read, inspect or tests.");
        }
        let start = found.as_ref().or_else(|| args.get("start"));
        turn.read(&project.root, &content, start, args, tests.as_ref(), left)
    }
}

#[cfg(all(test, unix))]
mod tests {
    use std::os::unix::fs::symlink;

    use super::*;
    use crate::testing::{Folder, Outcome, mode};

    struct Fixture {
        temp: Folder,
        index: CodeIndex,
        turn: Turn,
    }

    fn git(temp: &Folder, args: &[&str]) -> Outcome {
        let status = Command::new("git")
            .args(args)
            .current_dir(&temp.0)
            .status()?;
        assert!(status.success());
        Ok(())
    }

    impl Fixture {
        fn new() -> Result<Self, Box<dyn std::error::Error>> {
            let temp = Folder::new()?;
            git(&temp, &["init", "-q"])?;
            fs::create_dir(temp.file("test"))?;
            fs::create_dir(temp.file("dist"))?;
            fs::write(temp.file("a.js"), "function apple() {\n  return 2;\n}")?;
            fs::write(temp.file("test/a.test.js"), "const verify = true;")?;
            for name in [
                "b.js",
                "c.js",
                "d.js",
                "dist/z.js",
                ".env.js",
                "x.generated.js",
            ] {
                fs::write(temp.file(name), "const value = 1;")?;
            }
            fs::write(temp.file("admin.js"), "const administrator = 1;")?;
            fs::write(temp.file("binary.js"), "a\0b")?;
            symlink(temp.file("a.js"), temp.file("link.js"))?;
            fs::write(temp.file("ignored.js"), "const ignored = 1;")?;
            git(&temp, &["add", "."])?;
            fs::write(temp.file(".gitignore"), "ignored.js")?;
            fs::write(temp.file("untracked.js"), "const privateName = 1;")?;
            Ok(Self {
                temp,
                index: CodeIndex::new()?,
                turn: task("quick", "a"),
            })
        }

        fn put(&self, name: &str, content: &str) -> io::Result<()> {
            fs::write(self.temp.file(name), content)
        }

        fn page(&mut self, args: &Value, page: &mut Page, left: usize) -> io::Result<Value> {
            let cwd = display(&self.temp.0);
            let dir = self.temp.file(".index");
            self.index
                .lookup(&cwd, &mut self.turn, args, Some(&dir), page, left)
        }

        fn call(&mut self, args: &Value) -> io::Result<Value> {
            self.page(args, &mut Page::default(), usize::MAX)
        }

        fn read(&mut self, file: &str) -> io::Result<Value> {
            self.call(&json!({ "action": "read", "file": file }))
        }

        fn search(&mut self, query: &str) -> io::Result<Value> {
            self.call(&json!({ "action": "search", "query": query }))
        }

        fn literal(&mut self, query: &str) -> io::Result<Value> {
            self.call(&json!({ "action": "literal", "query": query }))
        }
    }

    fn task(mode: &str, id: &str) -> Turn {
        let mut task = Map::new();
        task.insert("mode".into(), mode.into());
        task.insert("id".into(), id.into());
        Turn::new(task)
    }

    fn at<'a>(value: &'a Value, pointer: &str) -> &'a Value {
        value.pointer(pointer).unwrap_or(&Value::Null)
    }

    fn count(value: &Value) -> usize {
        at(value, "/hits").as_array().map_or(0, Vec::len)
    }

    #[test]
    fn boundaries_refresh_tests_bounds_and_changed_lines() -> Outcome {
        let mut work = Fixture::new()?;
        assert_eq!(at(&work.search("apple")?, "/hits/0/line"), 1);
        assert!(count(&work.search("admin")?) > 0);
        let tests = work.call(&json!({ "action": "tests", "file": "a.js" }))?;
        assert_eq!(tests, json!({ "tests": ["test/a.test.js"] }));
        for file in [
            "../a.js",
            "link.js",
            "binary.js",
            "untracked.js",
            "ignored.js",
            ".env.js",
            "dist/z.js",
            "x.generated.js",
        ] {
            assert!(work.read(file).is_err(), "{file}");
        }
        assert_eq!(at(&work.read("a.js")?, "/lines"), 3);
        assert_eq!(at(&work.read("a.js")?, "/unchanged"), true);
        work.put("a.js", "function pear() {\n  return 2;\n}")?;
        let changed = work.read("a.js")?;
        assert_eq!(
            at(&changed, "/changed"),
            &json!([{ "line": 1, "text": "function pear() {" }])
        );
        assert_eq!(count(&work.search("apple")?), 0);
        assert_eq!(at(&work.search("pear")?, "/hits/0/file"), "a.js");
        let full = work.call(&json!({ "action": "read", "file": "a.js", "reread": true }))?;
        assert!(at(&full, "/text").to_string().contains("pear"));
        work.turn.task = task("deep", "b").task;
        assert!(
            at(&work.read("a.js")?, "/text")
                .to_string()
                .contains("pear")
        );
        work.put("a.js", &"x\n".repeat(130))?;
        let many = work.call(&json!({ "action": "read", "file": "a.js", "count": 1000 }))?;
        assert_eq!(at(&many, "/lines"), 100);
        work.put("a.js", &"x".repeat(30_000))?;
        let long = work.read("a.js")?;
        assert_eq!(at(&long, "/text").as_str().map(str::len), Some(10_000));
        Ok(())
    }

    #[test]
    fn a_fourth_file_needs_a_listed_reason() -> Outcome {
        let mut work = Fixture::new()?;
        for file in ["a.js", "b.js", "c.js"] {
            work.read(file)?;
        }
        let private = json!({ "action": "read", "file": "d.js", "reason": "private details" });
        assert!(work.call(&private).is_err());
        work.call(&json!({ "action": "read", "file": "d.js", "reason": "dependency" }))?;
        assert_eq!(work.turn.task.get("reason"), Some(&json!("dependency")));
        assert_eq!(work.turn.task.get("readFiles"), Some(&json!(4)));
        assert!(task("standard", "z").charge("a", 501, None).is_err());
        assert!(task("deep", "z").charge("a", 999, None).is_ok());
        Ok(())
    }

    #[test]
    fn literal_search_is_exact_bounded_and_continues() -> Outcome {
        let mut work = Fixture::new()?;
        for file in ["ignored.js", "untracked.js", "dist/z.js"] {
            work.put(file, "a.*[X]")?;
        }
        let repeated = format!("{}a.*[X]\n", "z".repeat(500)).repeat(18);
        work.put("a.js", &format!("aXX\n{repeated}"))?;
        let first = work.literal("a.*[X]")?;
        assert_eq!(count(&first), 16);
        assert_eq!(at(&first, "/partial"), true);
        assert_eq!(at(&first, "/hits/0/line"), 2);
        assert_eq!(at(&first, "/hits/0/column"), 501);
        let mut page = Page::default();
        for hit in at(&first, "/hits").as_array().into_iter().flatten() {
            page.seen.insert(row_key(hit));
        }
        let args = json!({ "action": "literal", "query": "a.*[X]" });
        let rest = work.page(&args, &mut page, usize::MAX)?;
        assert_eq!(at(&rest, "/hits/0/line"), 18);
        assert_eq!(count(&rest), 2);
        assert_eq!(count(&work.literal("a.*[x]")?), 0);
        assert!(work.literal("").is_err());
        Ok(())
    }

    #[test]
    fn disk_filters_are_private_reused_and_follow_exclusions() -> Outcome {
        let mut work = Fixture::new()?;
        work.put("a.js", "distinctive phrase")?;
        assert_eq!(count(&work.literal("distinctive")?), 1);
        let dir = work.temp.file(".index");
        let disk = fs::read_dir(&dir)?.next().ok_or("no index")??.path();
        assert_eq!(mode(&disk)?, 0o600);
        let saved = fs::read_to_string(&disk)?;
        assert!(!saved.contains("distinctive") && !saved.contains("a.js"));
        let before = stamp(&fs::metadata(&disk)?);
        assert_eq!(count(&work.literal("missing")?), 0);
        assert_eq!(stamp(&fs::metadata(&disk)?), before);
        work.put("a.js", "replacement phrase")?;
        assert_eq!(count(&work.literal("replacement")?), 1);
        work.put(".gitignore", "a.js")?;
        assert_eq!(count(&work.literal("replacement")?), 0);
        Ok(())
    }

    #[test]
    fn inspect_joins_an_excerpt_with_tests_and_a_small_allowance_is_not_charged() -> Outcome {
        let mut work = Fixture::new()?;
        work.put(
            "a.js",
            "one\ntwo\nthree\nfour\nfive\nfunction apple() {}\nend",
        )?;
        let args = json!({ "action": "inspect", "file": "a.js", "query": "apple", "count": 4 });
        let unpaid = work.page(&args, &mut Page::default(), 10)?;
        assert_eq!(at(&unpaid, "/start"), 3);
        assert_eq!(work.turn.task.get("readLines"), None);
        let first = work.call(&args)?;
        assert_eq!(
            at(&first, "/text"),
            "three\nfour\nfive\nfunction apple() {}"
        );
        assert_eq!(at(&first, "/related"), &json!(["test/a.test.js"]));
        let again =
            work.call(&json!({ "action": "read", "file": "a.js", "start": 3, "count": 4 }))?;
        assert_eq!(at(&again, "/unchanged"), true);
        assert_eq!(work.turn.task.get("readLines"), Some(&json!(4)));
        let one = json!({ "action": "inspect", "file": "a.js", "query": "apple", "count": 1 });
        assert_eq!(at(&work.call(&one)?, "/text"), "function apple() {}");
        for (file, query, message) in [
            ("a.js", "absent", "not found"),
            ("ignored.js", "apple", "tracked"),
            ("link.js", "apple", "unavailable"),
        ] {
            let args = json!({ "action": "inspect", "file": file, "query": query });
            let error = work.call(&args).err().ok_or("accepted")?;
            assert!(error.to_string().contains(message), "{error}");
        }
        Ok(())
    }
}
