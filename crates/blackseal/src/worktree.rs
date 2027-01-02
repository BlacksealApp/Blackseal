use std::{
    collections::HashSet,
    fs,
    io::{self, Read},
    path::{Component, Path, PathBuf},
    process::{Command, ExitStatus, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};

use crate::workspace::{display, normalize};

const BUFFER: usize = 8 << 20;
const CHECK_TIME: Duration = Duration::from_mins(15);
const PATCH_CHARS: usize = 400_000;
const COMMIT_DIFF_BYTES: usize = 80_000;
const RECENT_COMMITS: &str = "20";

pub(crate) struct Output {
    pub(crate) status: ExitStatus,
    pub(crate) stdout: Vec<u8>,
    pub(crate) stderr: Vec<u8>,
    overflow: Option<&'static str>,
}

fn forward(mut from: impl Read + Send + 'static, error: bool, to: mpsc::Sender<(bool, Vec<u8>)>) {
    thread::spawn(move || {
        let mut chunk = vec![0; 65536];
        while let Ok(read @ 1..) = from.read(&mut chunk) {
            let Some(bytes) = chunk.get(..read) else {
                break;
            };
            if to.send((error, bytes.to_vec())).is_err() {
                break;
            }
        }
    });
}

pub(crate) fn capture(command: &mut Command, limit: Option<Duration>) -> io::Result<Output> {
    feed(command, None, limit)
}

pub(crate) fn feed(
    command: &mut Command,
    input: Option<Vec<u8>>,
    limit: Option<Duration>,
) -> io::Result<Output> {
    crate::process::hide_window(command);
    let mut child = command
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    if let (Some(mut stdin), Some(input)) = (child.stdin.take(), input) {
        thread::spawn(move || io::Write::write_all(&mut stdin, &input));
    }
    let (send, receive) = mpsc::channel();
    if let Some(out) = child.stdout.take() {
        forward(out, false, send.clone());
    }
    if let Some(out) = child.stderr.take() {
        forward(out, true, send.clone());
    }
    drop(send);
    let deadline = limit.map(|limit| Instant::now() + limit);
    let (mut stdout, mut stderr, mut overflow) = (Vec::new(), Vec::new(), None);
    loop {
        let next = match deadline {
            Some(deadline) => {
                receive.recv_timeout(deadline.saturating_duration_since(Instant::now()))
            }
            None => receive
                .recv()
                .map_err(|_| mpsc::RecvTimeoutError::Disconnected),
        };
        match next {
            Ok((error, bytes)) => {
                let (target, name) = if error {
                    (&mut stderr, "stderr")
                } else {
                    (&mut stdout, "stdout")
                };
                target.extend(bytes);
                if target.len() > BUFFER {
                    target.truncate(BUFFER);
                    overflow = Some(name);
                    child.kill()?;
                    break;
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                child.kill()?;
                break;
            }
        }
    }
    while let Some(deadline) = deadline {
        if child.try_wait()?.is_some() {
            break;
        }
        if Instant::now() >= deadline {
            child.kill()?;
            break;
        }
        thread::sleep(Duration::from_millis(10));
    }
    Ok(Output {
        status: child.wait()?,
        stdout,
        stderr,
        overflow,
    })
}

impl Output {
    pub(crate) fn problem(&self, command: &str) -> Option<String> {
        if let Some(stream) = self.overflow {
            return Some(format!("{stream} maxBuffer length exceeded"));
        }
        (!self.status.success()).then(|| {
            format!(
                "Command failed: {command}\n{}",
                String::from_utf8_lossy(&self.stderr)
            )
        })
    }
}

fn git(cwd: &str, args: &[&str]) -> io::Result<String> {
    let output =
        capture(Command::new("git").args(args).current_dir(cwd), None).map_err(|error| {
            if error.kind() == io::ErrorKind::NotFound {
                io::Error::new(error.kind(), "spawn git ENOENT")
            } else {
                error
            }
        })?;
    if let Some(problem) = output.problem(&format!("git {}", args.join(" "))) {
        return Err(io::Error::other(problem));
    }
    let mut text = String::from_utf8_lossy(&output.stdout).into_owned();
    if text.ends_with('\n') {
        text.pop();
    }
    Ok(text)
}

#[must_use]
pub fn root(dir: &str) -> Option<String> {
    git(dir, &["rev-parse", "--show-toplevel"])
        .ok()
        .map(|top| display(&normalize(Path::new(&top))))
}

fn slug(name: &str) -> String {
    let mut out = String::new();
    for found in name.to_lowercase().chars() {
        if found.is_ascii_lowercase() || found.is_ascii_digit() {
            out.push(found);
        } else if !out.ends_with('-') {
            out.push('-');
        }
    }
    let out = out.strip_prefix('-').unwrap_or(&out);
    let out = out.strip_suffix('-').unwrap_or(out);
    if out.is_empty() { "agent" } else { out }.to_owned()
}

fn safe_id(id: &str) -> io::Result<String> {
    let text: String = id
        .chars()
        .filter(|found| found.is_ascii_alphanumeric() || *found == '_' || *found == '-')
        .take(24)
        .collect();
    if text.is_empty() {
        return Err(io::Error::other("An agent id is needed for a worktree."));
    }
    Ok(text)
}

pub(crate) fn sha1(data: &[u8]) -> String {
    let mut message = data.to_vec();
    message.push(0x80);
    while message.len() % 64 != 56 {
        message.push(0);
    }
    let bits = u64::try_from(data.len())
        .unwrap_or(u64::MAX)
        .wrapping_mul(8);
    message.extend(bits.to_be_bytes());
    let mut hash = [
        0x6745_2301_u32,
        0xefcd_ab89,
        0x98ba_dcfe,
        0x1032_5476,
        0xc3d2_e1f0,
    ];
    for block in message.as_chunks::<64>().0 {
        let mut words = [0_u32; 16];
        for (word, bytes) in words.iter_mut().zip(block.as_chunks::<4>().0) {
            *word = u32::from_be_bytes(*bytes);
        }
        let mut state = hash;
        for round in 0..80 {
            let [first, second, third, fourth, fifth] = state;
            let (mixed, constant) = match round {
                0..20 => ((second & third) | (!second & fourth), 0x5a82_7999),
                20..40 => (second ^ third ^ fourth, 0x6ed9_eba1),
                40..60 => (
                    (second & third) | (second & fourth) | (third & fourth),
                    0x8f1b_bcdc,
                ),
                _ => (second ^ third ^ fourth, 0xca62_c1d6),
            };
            let [
                oldest,
                _,
                early,
                _,
                _,
                _,
                _,
                _,
                middle,
                _,
                _,
                _,
                _,
                late,
                _,
                _,
            ] = words;
            let next = first
                .rotate_left(5)
                .wrapping_add(mixed)
                .wrapping_add(fifth)
                .wrapping_add(constant)
                .wrapping_add(oldest);
            state = [next, first, second.rotate_left(30), third, fourth];
            words.rotate_left(1);
            if let Some(last) = words.last_mut() {
                *last = (late ^ middle ^ early ^ oldest).rotate_left(1);
            }
        }
        for (total, part) in hash.iter_mut().zip(state) {
            *total = total.wrapping_add(part);
        }
    }
    let [first, second, third, fourth, fifth] = hash;
    format!("{first:08x}{second:08x}{third:08x}{fourth:08x}{fifth:08x}")
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Worktree {
    pub repo: String,
    pub path: String,
    pub branch: String,
    pub base: String,
}

fn is_worktree(place: &str, repo: &str, branch: &str) -> bool {
    let check = || -> io::Result<bool> {
        let common = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
        let top = git(place, &["rev-parse", "--show-toplevel"])?;
        let own = git(place, &common)?;
        let head = git(place, &["rev-parse", "--abbrev-ref", "HEAD"])?;
        let main = git(repo, &common)?;
        Ok(fs::canonicalize(top)? == fs::canonicalize(place)?
            && fs::canonicalize(own)? == fs::canonicalize(main)?
            && head == branch)
    };
    check().unwrap_or(false)
}

pub fn create(data: &str, dir: &str, name: &str, id: &str) -> io::Result<Worktree> {
    let repo = root(dir).ok_or_else(|| io::Error::other("This project isn't a git repository."))?;
    let base = git(&repo, &["rev-parse", "--abbrev-ref", "HEAD"])?;
    if base == "HEAD" {
        return Err(io::Error::other("Check out a branch in the project first."));
    }
    let tag = format!("{}-{}", slug(name), safe_id(id)?);
    let branch = format!("blackseal/{tag}");
    let hash: String = sha1(repo.as_bytes()).chars().take(10).collect();
    let folder = crate::store::clean_path(normalize(&Path::new(data).join("worktrees").join(hash).join(tag)));
    let place = display(&folder);
    if folder.exists() {
        if !is_worktree(&place, &repo, &branch) {
            return Err(io::Error::other(format!(
                "The folder {place} exists but is not this agent's worktree."
            )));
        }
    } else {
        if let Some(parent) = folder.parent() {
            fs::create_dir_all(parent)?;
        }
        git(&repo, &["worktree", "remove", &place]).ok();
        let reference = format!("refs/heads/{branch}");
        if git(&repo, &["rev-parse", "--verify", &reference]).is_ok() {
            git(&repo, &["worktree", "add", &place, &branch])?;
        } else {
            git(&repo, &["worktree", "add", "-b", &branch, &place, &base])?;
        }
    }
    Ok(Worktree {
        repo,
        path: place,
        branch,
        base,
    })
}

#[derive(Debug, Serialize)]
pub struct Status {
    pub behind: u64,
    pub ahead: u64,
    pub dirty: usize,
    pub overlap: Vec<String>,
}

pub fn status(worktree: &Worktree) -> io::Result<Status> {
    let range = format!("{}...HEAD", worktree.base);
    let counts = git(
        &worktree.path,
        &["rev-list", "--left-right", "--count", &range],
    )?;
    let dirty = git(&worktree.path, &["status", "--porcelain"])?;
    let mut counts = counts
        .split_whitespace()
        .filter_map(|count| count.parse().ok());
    let behind = counts.next().unwrap_or_default();
    let ahead = counts.next().unwrap_or_default();
    Ok(Status {
        behind,
        ahead,
        dirty: if dirty.is_empty() {
            0
        } else {
            dirty.split('\n').count()
        },
        overlap: if ahead > 0 && behind > 0 {
            overlap(worktree)?
        } else {
            Vec::new()
        },
    })
}

fn overlap(worktree: &Worktree) -> io::Result<Vec<String>> {
    let path = &worktree.path;
    let fork = git(path, &["merge-base", &worktree.base, "HEAD"])?;
    let ours = git(path, &["diff", "--name-only", &fork, "HEAD"])?;
    let theirs = git(path, &["diff", "--name-only", &fork, &worktree.base])?;
    let base: HashSet<&str> = theirs.split('\n').filter(|file| !file.is_empty()).collect();
    Ok(ours
        .split('\n')
        .filter(|file| base.contains(file))
        .take(30)
        .map(str::to_owned)
        .collect())
}

#[derive(Debug, Serialize)]
pub struct Change {
    pub file: String,
    pub added: u64,
    pub removed: u64,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub binary: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub fresh: bool,
}

#[derive(Debug, Serialize)]
pub struct Diff {
    pub files: Vec<Change>,
    pub patch: String,
    pub cut: bool,
}

fn cut(mut patch: String) -> (String, bool) {
    let mut units = 0;
    let end = patch.char_indices().find_map(|(at, found)| {
        units += found.len_utf16();
        (units > PATCH_CHARS).then_some(at)
    });
    if let Some(end) = end {
        patch.truncate(end);
    }
    (patch, end.is_some())
}

fn diff_against(dir: &str, from: &str) -> io::Result<Diff> {
    let numbers = git(dir, &["diff", "--numstat", "--no-renames", "-z", from])?;
    let patch = git(
        dir,
        &["diff", "--no-color", "--no-ext-diff", "--no-renames", from],
    )?;
    let untracked = git(dir, &["ls-files", "--others", "--exclude-standard", "-z"])?;
    let changed = numbers
        .split('\0')
        .filter(|row| !row.is_empty())
        .map(|row| {
            let mut columns = row.splitn(3, '\t');
            let added = columns.next().unwrap_or_default();
            let removed = columns.next().unwrap_or_default();
            Change {
                file: columns.next().unwrap_or_default().to_owned(),
                added: added.parse().unwrap_or_default(),
                removed: removed.parse().unwrap_or_default(),
                binary: added == "-",
                fresh: false,
            }
        });
    let fresh = untracked
        .split('\0')
        .filter(|file| !file.is_empty())
        .map(|file| Change {
            file: file.to_owned(),
            added: 0,
            removed: 0,
            binary: false,
            fresh: true,
        });
    let files = changed.chain(fresh).collect();
    let (patch, cut) = cut(patch);
    Ok(Diff { files, patch, cut })
}

pub fn diff(worktree: &Worktree) -> io::Result<Diff> {
    let dir = &worktree.path;
    let from = git(dir, &["merge-base", &worktree.base, "HEAD"])?;
    diff_against(dir, &from)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoSummary {
    pub name: String,
    pub folder: String,
    pub path: String,
    pub common_dir: Option<String>,
    pub branch: String,
    pub ahead: Option<i64>,
    pub behind: Option<i64>,
    pub dirty: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct CommitInfo {
    pub hash: String,
    pub short: String,
    pub subject: String,
    pub author: String,
    pub at: i64,
    pub ahead: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Review {
    pub folder: String,
    pub agent_folder: String,
    pub repo_root: String,
    pub repo_name: Option<String>,
    pub common_dir: Option<String>,
    pub branch: String,
    pub branches: Vec<String>,
    pub ahead: Option<i64>,
    pub behind: Option<i64>,
    pub has_remote: bool,
    pub base: Option<String>,
    pub worktree: bool,
    pub files: Vec<Change>,
    pub patch: String,
    pub cut: bool,
    pub commits: Vec<CommitInfo>,
}

fn origin_name(target: &str) -> Option<String> {
    let url = git(target, &["remote", "get-url", "origin"]).ok()?;
    let trimmed = url.trim().trim_end_matches('/').trim_end_matches(".git");
    if let Some(after) = trimmed.split("github.com:").nth(1) {
        let name = after.trim_matches('/');
        if !name.is_empty() {
            return Some(name.to_owned());
        }
    }
    let parts: Vec<&str> = trimmed
        .split(['/', ':'])
        .filter(|part| !part.is_empty())
        .collect();
    if let [.., owner, repo] = parts.as_slice() {
        return Some(format!("{owner}/{repo}"));
    }
    None
}

fn folder_basename(path: &str) -> String {
    Path::new(path)
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .unwrap_or(path)
        .to_owned()
}

fn dirty_count(target: &str) -> usize {
    git(target, &["status", "--porcelain"]).map_or(0, |out| {
        out.lines().filter(|line| !line.is_empty()).count()
    })
}

#[must_use]
pub fn worktree_paths(dir: &str) -> Vec<String> {
    let Ok(out) = git(dir, &["worktree", "list", "--porcelain"]) else {
        return Vec::new();
    };
    out.lines()
        .filter_map(|line| line.strip_prefix("worktree "))
        .map(str::trim)
        .filter(|path| !path.is_empty())
        .map(|path| display(&normalize(Path::new(path))))
        .collect()
}

fn common_dir(dir: &str) -> Option<String> {
    let raw = git(dir, &["rev-parse", "--path-format=absolute", "--git-common-dir"]).ok()?;
    let resolved = fs::canonicalize(&raw).unwrap_or_else(|_| PathBuf::from(&raw));
    Some(display(&normalize(&resolved)))
}

#[must_use]
pub fn repo_summary(dir: &str) -> Option<RepoSummary> {
    let top = root(dir)?;
    let common_dir = common_dir(&top);
    let branch = git(&top, &["rev-parse", "--abbrev-ref", "HEAD"]).ok()?;
    let folder = folder_basename(&top);
    let name = origin_name(&top).unwrap_or_else(|| folder.clone());
    let (ahead, behind) = ahead_behind(&top);
    let dirty = dirty_count(&top);
    Some(RepoSummary {
        name,
        folder,
        path: top,
        common_dir,
        branch,
        ahead,
        behind,
        dirty,
    })
}

fn ahead_behind(target: &str) -> (Option<i64>, Option<i64>) {
    let Ok(counts) = git(target, &["rev-list", "--left-right", "--count", "@{u}...HEAD"]) else {
        return (None, None);
    };
    let mut parts = counts.split_whitespace();
    let behind = parts
        .next()
        .and_then(|value| value.parse::<i64>().ok())
        .unwrap_or(0);
    let ahead = parts
        .next()
        .and_then(|value| value.parse::<i64>().ok())
        .unwrap_or(0);
    (Some(ahead), Some(behind))
}

fn local_branches(target: &str) -> Vec<String> {
    let Ok(out) = git(target, &["branch", "--format=%(refname:short)"]) else {
        return Vec::new();
    };
    let mut list: Vec<String> = out
        .lines()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
        .collect();
    list.sort();
    list.dedup();
    list
}

fn recent_commits(target: &str, ahead: Option<i64>) -> Vec<CommitInfo> {
    let Ok(out) = git(
        target,
        &[
            "log",
            "-n",
            RECENT_COMMITS,
            "--format=%H%x00%h%x00%s%x00%an%x00%at",
        ],
    ) else {
        return Vec::new();
    };
    let ahead_count = ahead
        .filter(|count| *count > 0)
        .and_then(|count| usize::try_from(count).ok())
        .unwrap_or(0);
    out.lines()
        .filter(|line| !line.is_empty())
        .enumerate()
        .filter_map(|(index, line)| {
            let mut parts = line.splitn(5, '\0');
            let hash = parts.next().unwrap_or_default();
            let short = parts.next().unwrap_or_default();
            let subject = parts.next().unwrap_or_default();
            let author = parts.next().unwrap_or_default();
            let at = parts
                .next()
                .and_then(|value| value.parse::<i64>().ok())
                .unwrap_or(0);
            if hash.is_empty() || short.is_empty() {
                return None;
            }
            Some(CommitInfo {
                hash: hash.to_owned(),
                short: short.to_owned(),
                subject: subject.to_owned(),
                author: author.to_owned(),
                at,
                ahead: index < ahead_count,
            })
        })
        .collect()
}

pub fn folder_review(dir: &str, worktree: Option<&Worktree>) -> io::Result<Review> {
    let target = worktree.map_or(dir, |copy| copy.path.as_str());
    let repo_root = root(target).ok_or_else(|| io::Error::other("No Git repository found in this folder."))?;
    let common_dir = common_dir(target);
    let branch = git(target, &["rev-parse", "--abbrev-ref", "HEAD"])
        .map_err(|_| io::Error::other("No Git repository found in this folder."))?;
    let branches = local_branches(target);
    let repo_name = origin_name(target);
    let has_remote = repo_name.is_some() || git(target, &["remote", "get-url", "origin"]).is_ok();
    let (ahead, behind) = ahead_behind(target);
    let commits = recent_commits(target, ahead);
    let (base, diff) = if let Some(copy) = worktree {
        (Some(copy.base.clone()), diff(copy)?)
    } else {
        (None, diff_against(target, "HEAD")?)
    };
    Ok(Review {
        folder: target.to_owned(),
        agent_folder: dir.to_owned(),
        repo_root,
        repo_name,
        common_dir,
        branch,
        branches,
        ahead,
        behind,
        has_remote,
        base,
        worktree: worktree.is_some(),
        files: diff.files,
        patch: diff.patch,
        cut: diff.cut,
        commits,
    })
}

pub fn switch_branch(dir: &str, name: &str, create: bool) -> io::Result<String> {
    let name = name.trim();
    if name.is_empty() || name.starts_with('-') {
        return Err(io::Error::other("Enter a valid branch name."));
    }
    git(dir, &["check-ref-format", "--branch", name])
        .map_err(|_| io::Error::other("Enter a valid branch name (no spaces or special characters)."))?;
    if create {
        git(dir, &["checkout", "-b", name])?;
    } else if let Err(error) = git(dir, &["checkout", name]) {
        let message = error.to_string();
        if let Some((_, tail)) = message.split_once("already used by worktree at ") {
            let other = tail.trim().trim_matches('\'').trim_matches('"');
            let folder = Path::new(other)
                .file_name()
                .and_then(|part| part.to_str())
                .filter(|part| !part.is_empty())
                .unwrap_or(other);
            return Err(io::Error::other(format!(
                "Branch “{name}” is already open in {folder}. Switch to that folder from the repo menu instead."
            )));
        }
        return Err(error);
    }
    git(dir, &["rev-parse", "--abbrev-ref", "HEAD"])
}

pub fn push(dir: &str) -> io::Result<String> {
    let branch = git(dir, &["rev-parse", "--abbrev-ref", "HEAD"])?;
    if branch == "HEAD" {
        return Err(io::Error::other("Switch to a branch before pushing."));
    }
    git(dir, &["push", "-u", "origin", "HEAD"])?;
    Ok(branch)
}

pub fn pull(dir: &str) -> io::Result<String> {
    match git(dir, &["pull", "--ff-only"]) {
        Ok(out) => {
            let trimmed = out.trim();
            Ok(if trimmed.is_empty() {
                "Already up to date.".to_owned()
            } else {
                trimmed.to_owned()
            })
        }
        Err(error) => {
            let detail = error.to_string();
            let lower = detail.to_lowercase();
            let message = if lower.contains("not possible to fast-forward")
                || lower.contains("divergent branches")
                || lower.contains("diverged")
            {
                "Branches have diverged. Merge or rebase in a terminal before pulling."
            } else if lower.contains("would be overwritten")
                || lower.contains("local changes")
                || lower.contains("unmerged")
            {
                "Local uncommitted changes conflict with pull. Commit or undo them first."
            } else if lower.contains("no tracking information")
                || lower.contains("no upstream")
            {
                "This branch has no upstream tracking branch yet."
            } else {
                return Err(error);
            };
            Err(io::Error::other(message))
        }
    }
}

fn clip_bytes(mut text: String, limit: usize) -> String {
    if text.len() <= limit {
        return text;
    }
    let mut end = limit;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    text.truncate(end);
    text.push_str("\n… (diff truncated)");
    text
}

pub fn commit_diff(dir: &str, hash: &str) -> io::Result<String> {
    let hash = hash.trim();
    if !(7..=40).contains(&hash.len()) || !hash.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(io::Error::other("Invalid commit hash."));
    }
    let out = git(
        dir,
        &[
            "show",
            "--stat",
            "--patch",
            "--no-color",
            "--no-ext-diff",
            "--max-count=1",
            hash,
        ],
    )?;
    Ok(clip_bytes(out, COMMIT_DIFF_BYTES))
}

fn safe_rel(dir: &str, file: &str) -> io::Result<PathBuf> {
    if file.is_empty() || file.contains('\0') {
        return Err(io::Error::other("Invalid file path."));
    }
    let rel = Path::new(file);
    if rel.is_absolute()
        || rel
            .components()
            .any(|part| !matches!(part, Component::Normal(_) | Component::CurDir))
    {
        return Err(io::Error::other("File path must stay inside the project."));
    }
    let root = normalize(Path::new(dir));
    let full = normalize(&root.join(rel));
    if !full.starts_with(&root) || full == root {
        return Err(io::Error::other("File path must stay inside the project."));
    }
    Ok(full)
}

pub fn revert_file(dir: &str, file: &str, fresh: bool) -> io::Result<()> {
    let full = safe_rel(dir, file)?;
    if fresh {
        if full.is_dir() {
            fs::remove_dir_all(&full)?;
        } else if full.exists() {
            fs::remove_file(&full)?;
        }
        return Ok(());
    }
    if git(dir, &["checkout", "HEAD", "--", file]).is_ok() {
        return Ok(());
    }
    git(dir, &["restore", "--staged", "--worktree", "--", file]).map(|_| ())
}

pub fn commit_all(dir: &str, message: &str) -> io::Result<String> {
    let trimmed = message.trim();
    if trimmed.is_empty() {
        return Err(io::Error::other("Enter a commit message."));
    }
    git(dir, &["add", "-A"])?;
    git(dir, &["commit", "-m", trimmed])?;
    git(dir, &["rev-parse", "--short", "HEAD"])
}

pub fn commit_files(dir: &str, message: &str, files: &[String]) -> io::Result<String> {
    let trimmed = message.trim();
    if trimmed.is_empty() {
        return Err(io::Error::other("Enter a commit message."));
    }
    if files.is_empty() {
        return commit_all(dir, trimmed);
    }
    for file in files {
        safe_rel(dir, file)?;
    }
    git(dir, &["reset"]).ok();
    for file in files {
        git(dir, &["add", "--", file])?;
    }
    git(dir, &["commit", "-m", trimmed])?;
    git(dir, &["rev-parse", "--short", "HEAD"])
}

pub fn open_pr(
    dir: &str,
    title: &str,
    body: &str,
    base: Option<&str>,
    gh: &Path,
    env: &crate::process::Env,
) -> io::Result<String> {
    let title = title.trim();
    if title.is_empty() {
        return Err(io::Error::other("Enter a pull request title."));
    }
    git(dir, &["push", "-u", "origin", "HEAD"])?;
    let mut command = Command::new(gh);
    command
        .args(["pr", "create", "--title", title, "--body", body.trim()])
        .current_dir(dir)
        .env_clear()
        .envs(env);
    if let Some(base) = base.filter(|base| !base.is_empty()) {
        command.args(["--base", base]);
    }
    #[cfg(windows)]
    crate::process::hide_window(&mut command);
    let output = capture(&mut command, Some(Duration::from_secs(60)))?;
    if let Some(problem) = output.problem("gh pr create") {
        return Err(io::Error::other(problem));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

#[derive(Debug, Serialize)]
#[serde(untagged)]
pub enum Merged {
    Conflict {
        conflict: bool,
        base: String,
        branch: String,
        files: Vec<String>,
    },
    Done {
        base: String,
        commit: String,
    },
}

fn shell(command: &str) -> (String, Vec<String>, Command) {
    #[cfg(windows)]
    {
        let exe = std::env::var("ComSpec").unwrap_or_else(|_| "cmd.exe".to_owned());
        let quoted = format!("\"{command}\"");
        let args = vec!["/d".into(), "/s".into(), "/c".into(), quoted];
        let mut run = Command::new(&exe);
        for arg in &args {
            std::os::windows::process::CommandExt::raw_arg(&mut run, arg);
        }
        (exe, args, run)
    }
    #[cfg(not(windows))]
    {
        let exe = "/bin/zsh".to_owned();
        let args = vec!["-lc".to_owned(), command.to_owned()];
        let mut run = Command::new(&exe);
        run.args(&args);
        (exe, args, run)
    }
}

fn run_check(path: &str, check: &str) -> Result<(), String> {
    let (exe, args, mut command) = shell(check);
    let output =
        capture(command.current_dir(path), Some(CHECK_TIME)).map_err(|error| error.to_string())?;
    let Some(problem) = output.problem(&format!("{exe} {}", args.join(" "))) else {
        return Ok(());
    };
    let text = String::from_utf8_lossy(&output.stdout).into_owned()
        + &String::from_utf8_lossy(&output.stderr);
    let trimmed = text.trim();
    let lines: Vec<&str> = trimmed.split('\n').collect();
    let tail = lines
        .get(lines.len().saturating_sub(8)..)
        .unwrap_or_default()
        .join("\n");
    Err(if tail.is_empty() { problem } else { tail })
}

pub fn merge(worktree: &Worktree, check: &str) -> io::Result<Merged> {
    let Worktree {
        repo,
        path,
        branch,
        base,
    } = worktree;
    let current = ["rev-parse", "--abbrev-ref", "HEAD"];
    let on = git(path, &current)?;
    if on != *branch {
        return Err(io::Error::other(format!(
            "The agent's folder is on {on}, not its branch {branch}. Ask it to switch back first."
        )));
    }
    if !git(path, &["status", "--porcelain"])?.is_empty() {
        return Err(io::Error::other(
            "The agent has uncommitted changes. Ask it to commit on its branch first.",
        ));
    }
    let before = git(path, &["rev-parse", "HEAD"])?;
    if git(path, &["rebase", base]).is_err() {
        let files = git(path, &["diff", "--name-only", "--diff-filter=U"]).map_or_else(
            |_| Vec::new(),
            |names| {
                names
                    .split('\n')
                    .filter(|file| !file.is_empty())
                    .take(30)
                    .map(str::to_owned)
                    .collect()
            },
        );
        git(path, &["rebase", "--abort"]).ok();
        return Ok(Merged::Conflict {
            conflict: true,
            base: base.clone(),
            branch: branch.clone(),
            files,
        });
    }
    let ready = git(path, &["rev-parse", "HEAD"])?;
    if !check.is_empty()
        && let Err(failure) = run_check(path, check)
    {
        if git(path, &["rev-parse", "HEAD"])? == ready {
            git(path, &["reset", "--hard", &before])?;
        }
        return Err(io::Error::other(format!("Check failed: {failure}")));
    }
    if git(repo, &["rev-parse", &format!("refs/heads/{branch}")])? != ready {
        return Err(io::Error::other(
            "The agent's branch changed during the merge. Try again.",
        ));
    }
    if git(repo, &current)? == *base {
        git(repo, &["merge", "--ff-only", branch])?;
    } else {
        git(repo, &["fetch", ".", &format!("{branch}:{base}")])?;
    }
    Ok(Merged::Done {
        base: base.clone(),
        commit: git(repo, &["rev-parse", "--short", base])?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::{Folder, Outcome};

    fn sh(cwd: &str, args: &[&str]) -> io::Result<String> {
        git(cwd, args).map(|out| out.trim().to_owned())
    }

    fn commit(cwd: &str, message: &str) -> io::Result<()> {
        sh(cwd, &["add", "."])?;
        sh(cwd, &["commit", "-qm", message])?;
        Ok(())
    }

    fn fixture() -> io::Result<(Folder, String, String)> {
        let temp = Folder::new()?;
        let (repo, data) = (temp.text("repo"), temp.text("data"));
        fs::create_dir(&repo)?;
        sh(&repo, &["init", "-q", "-b", "main"])?;
        sh(&repo, &["config", "user.email", "t@example.com"])?;
        sh(&repo, &["config", "user.name", "T"])?;
        fs::write(temp.file("repo/a.txt"), "one\n")?;
        commit(&repo, "first")?;
        Ok((temp, repo, data))
    }

    fn put(folder: &str, name: &str, text: impl AsRef<[u8]>) -> io::Result<()> {
        fs::write(Path::new(folder).join(name), text)
    }

    fn message<T>(result: io::Result<T>) -> String {
        result.map_or_else(|error| error.to_string(), |_| String::new())
    }

    #[test]
    fn sha1_matches_known_digests() {
        assert_eq!(sha1(b"abc"), "a9993e364706816aba3e25717850c26c9cd0d89d");
        assert_eq!(sha1(b""), "da39a3ee5e6b4b0d3255bfef95601890afd80709");
    }

    #[test]
    fn agents_whose_names_slug_the_same_get_separate_branches_and_folders() -> Outcome {
        let (_temp, repo, data) = fixture()?;
        let one = create(&data, &repo, "Opus - H1", "id-aaaa")?;
        let two = create(&data, &repo, "Opus H1", "id-bbbb")?;
        assert_ne!(one.path, two.path);
        assert_ne!(one.branch, two.branch);
        assert!(one.branch.contains("id-aaaa") && one.path.ends_with("opus-h1-id-aaaa"));
        assert_eq!(create(&data, &repo, "Opus - H1", "id-aaaa")?.path, one.path);
        assert!(message(create(&data, &repo, "x", "")).contains("agent id"));
        Ok(())
    }

    #[test]
    fn an_existing_folder_that_is_not_the_agents_worktree_is_refused() -> Outcome {
        let (_temp, repo, data) = fixture()?;
        let one = create(&data, &repo, "Vega", "v1")?;
        fs::remove_dir_all(&one.path)?;
        fs::create_dir(&one.path)?;
        assert!(message(create(&data, &repo, "Vega", "v1")).contains("not this agent's worktree"));
        Ok(())
    }

    #[test]
    fn a_worktree_whose_folder_was_deleted_comes_back_with_its_work() -> Outcome {
        let (_temp, repo, data) = fixture()?;
        let one = create(&data, &repo, "Vega", "v1")?;
        put(&one.path, "b.txt", "agent\n")?;
        commit(&one.path, "agent work")?;
        fs::remove_dir_all(&one.path)?;
        let again = create(&data, &repo, "Vega", "v1")?;
        assert_eq!(again.path, one.path);
        assert!(Path::new(&again.path).join("b.txt").exists());
        Ok(())
    }

    #[test]
    fn a_merge_only_takes_the_commit_that_was_checked_on_the_agents_branch() -> Outcome {
        let (_temp, repo, data) = fixture()?;
        let w = create(&data, &repo, "Vega", "v1")?;
        sh(&w.path, &["checkout", "-qb", "side"])?;
        assert!(message(merge(&w, "true")).contains("not its branch"));
        sh(&w.path, &["checkout", "-q", &w.branch])?;
        let sneak = "echo x > late.txt && git add . && git commit -qm late";
        assert!(message(merge(&w, sneak)).contains("changed during the merge"));
        assert!(message(merge(&w, &format!("{sneak}r --allow-empty && exit 3"))).contains("failed"));
        assert_eq!(sh(&w.path, &["log", "-1", "--format=%s"])?, "later");
        assert!(!Path::new(&repo).join("late.txt").exists());
        Ok(())
    }

    #[test]
    fn a_failed_check_after_a_rebase_puts_the_branch_back_where_it_was() -> Outcome {
        let (_temp, repo, data) = fixture()?;
        let w = create(&data, &repo, "Vega", "v1")?;
        put(&w.path, "b.txt", "agent\n")?;
        commit(&w.path, "agent work")?;
        put(&repo, "c.txt", "base\n")?;
        commit(&repo, "base moved")?;
        let before = sh(&w.path, &["rev-parse", "HEAD"])?;
        assert!(message(merge(&w, "exit 3")).contains("Check failed"));
        assert_eq!(sh(&w.path, &["rev-parse", "HEAD"])?, before);
        assert!(!Path::new(&w.path).join("c.txt").exists());
        assert!(matches!(merge(&w, "true")?, Merged::Done { commit, .. } if !commit.is_empty()));
        Ok(())
    }

    #[test]
    fn diff_lists_committed_uncommitted_and_new_files_from_the_fork() -> Outcome {
        let (_temp, repo, data) = fixture()?;
        let w = create(&data, &repo, "Vega", "v1")?;
        put(&w.path, "a.txt", "one\ntwo\nthree\n")?;
        put(&w.path, "b.txt", "new\n")?;
        commit(&w.path, "work")?;
        put(&w.path, "a.txt", "one\nTWO\nthree\n")?;
        put(&w.path, "loose.txt", "untracked\n")?;
        put(&repo, "later.txt", "base moved on\n")?;
        commit(&repo, "base moved")?;
        let d = diff(&w)?;
        let rows: Vec<_> = d
            .files
            .iter()
            .map(|f| (f.file.as_str(), f.added, f.removed, f.fresh))
            .collect();
        assert_eq!(
            rows,
            [
                ("a.txt", 2, 0, false),
                ("b.txt", 1, 0, false),
                ("loose.txt", 0, 0, true)
            ]
        );
        assert!(d.patch.contains("+TWO") && d.patch.contains("+++ b/b.txt"));
        assert!(!d.patch.contains("base moved on") && !d.cut);
        Ok(())
    }

    #[test]
    fn diff_of_an_untouched_worktree_is_empty() -> Outcome {
        let (_temp, repo, data) = fixture()?;
        let d = diff(&create(&data, &repo, "Vega", "v1")?)?;
        assert!(d.files.is_empty() && d.patch.is_empty() && !d.cut);
        Ok(())
    }

    #[test]
    fn diff_marks_binary_files_keeps_names_with_spaces_and_cuts_a_huge_patch() -> Outcome {
        let (_temp, repo, data) = fixture()?;
        let w = create(&data, &repo, "Vega", "v1")?;
        put(&w.path, "pic.bin", [0, 1, 2, 3, 0, 255])?;
        put(&w.path, "my notes.txt", "x\n")?;
        put(&w.path, "big.txt", "line of text\n".repeat(40_000))?;
        commit(&w.path, "files")?;
        let d = diff(&w)?;
        let find = |name: &str| d.files.iter().find(|f| f.file == name).ok_or("missing");
        assert!(find("pic.bin")?.binary);
        assert_eq!(find("pic.bin")?.added, 0);
        assert_eq!(find("my notes.txt")?.added, 1);
        assert_eq!(find("big.txt")?.added, 40_000);
        assert!(d.cut);
        assert_eq!(d.patch.encode_utf16().count(), 400_000);
        Ok(())
    }

    #[test]
    fn diff_of_a_worktree_whose_folder_is_gone_fails_clearly() -> Outcome {
        let (_temp, repo, data) = fixture()?;
        let w = create(&data, &repo, "Vega", "v1")?;
        fs::remove_dir_all(&w.path)?;
        assert!(diff(&w).is_err());
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn review_preserves_exact_untracked_names_and_trailing_patch_whitespace() -> Outcome {
        let (_temp, repo, data) = fixture()?;
        let w = create(&data, &repo, "Vega", "v1")?;
        for edge in [" ", "\t", "\n", "  ", "\u{a0}"] {
            let name = format!("{edge}sample{edge}");
            put(&w.path, &name, "")?;
            put(&w.path, "a.txt", format!("line{edge}\n"))?;
            let d = diff(&w)?;
            let fresh: Vec<_> = d
                .files
                .iter()
                .filter(|f| f.fresh)
                .map(|f| &f.file)
                .collect();
            assert_eq!(fresh, [&name]);
            let exact = git(
                &w.path,
                &[
                    "diff",
                    "--no-color",
                    "--no-ext-diff",
                    "--no-renames",
                    "HEAD",
                ],
            )?;
            assert_eq!(d.patch, exact);
            fs::remove_file(Path::new(&w.path).join(name))?;
        }
        Ok(())
    }

    #[test]
    fn review_revert_and_commit_stay_inside_the_project() -> Outcome {
        let dir = Folder::new()?;
        let repo = dir.file("repo");
        fs::create_dir_all(&repo)?;
        let root = display(&repo);
        git(&root, &["init", "-b", "main"])?;
        git(&root, &["config", "core.autocrlf", "false"])?;
        git(&root, &["config", "user.email", "test@blackseal.local"])?;
        git(&root, &["config", "user.name", "Test"])?;
        put(&root, "a.txt", "one\n")?;
        git(&root, &["add", "."])?;
        git(&root, &["commit", "-m", "init"])?;
        put(&root, "a.txt", "two\n")?;
        put(&root, "new.txt", "hello\n")?;
        let review = folder_review(&root, None)?;
        assert_eq!(review.branch, "main");
        assert!(!review.worktree);
        assert_eq!(review.files.len(), 2);
        assert!(revert_file(&root, "../escape.txt", true).is_err());
        revert_file(&root, "new.txt", true)?;
        assert!(!repo.join("new.txt").exists());
        revert_file(&root, "a.txt", false)?;
        assert_eq!(fs::read_to_string(repo.join("a.txt"))?, "one\n");
        put(&root, "a.txt", "three\n")?;
        let sha = commit_all(&root, "update a")?;
        assert!(!sha.is_empty());
        assert!(folder_review(&root, None)?.files.is_empty());
        assert!(switch_branch(&root, "-bad", true).is_err());
        assert_eq!(switch_branch(&root, "feature-x", true)?, "feature-x");
        let after = folder_review(&root, None)?;
        assert_eq!(after.branch, "feature-x");
        assert!(after.branches.contains(&"main".to_owned()));
        assert!(after.branches.contains(&"feature-x".to_owned()));
        let sub = repo.join("sub");
        fs::create_dir_all(&sub)?;
        let sub_review = folder_review(&display(&sub), None)?;
        assert_eq!(sub_review.repo_root, after.repo_root);
        assert_eq!(sub_review.agent_folder, display(&sub));
        git(&root, &["remote", "add", "origin", "https://github.com/BlacksealApp/Blackseal.git"])?;
        let summary = repo_summary(&display(&sub));
        assert_eq!(summary.as_ref().map(|s| s.name.as_str()), Some("BlacksealApp/Blackseal"));
        assert_eq!(summary.as_ref().map(|s| s.folder.as_str()), Some("repo"));
        assert_eq!(summary.as_ref().map(|s| s.dirty), Some(0));
        assert!(!after.commits.is_empty());
        let first_hash = after
            .commits
            .first()
            .map(|c| c.hash.clone())
            .ok_or("missing commit")?;
        let patch = commit_diff(&root, &first_hash)?;
        assert!(patch.contains("a.txt"));
        assert!(commit_diff(&root, "not-a-hash!").is_err());
        assert!(commit_diff(&root, "abc").is_err());
        put(&root, "one.txt", "1\n")?;
        put(&root, "two.txt", "2\n")?;
        assert!(commit_files(&root, "bad", &["../escape.txt".to_owned()]).is_err());
        let partial = commit_files(&root, "only one", &["one.txt".to_owned()])?;
        assert_ne!(partial, "");
        let left = folder_review(&root, None)?;
        assert_eq!(left.files.len(), 1);
        assert_eq!(left.files.first().map(|f| f.file.as_str()), Some("two.txt"));
        assert!(worktree_paths(&root).iter().any(|p| p == &after.repo_root));
        assert_eq!(switch_branch(&root, "main", false)?, "main");
        Ok(())
    }

    #[test]
    fn commit_files_and_worktree_paths_handle_sibling_worktrees_and_clip() -> Outcome {
        let (_temp, repo, data) = fixture()?;
        let copy = create(&data, &repo, "Coder", "c1")?;
        let paths = worktree_paths(&repo);
        let main_root = root(&repo).ok_or("missing main root")?;
        let copy_root = root(&copy.path).ok_or("missing copy root")?;
        assert!(paths.contains(&main_root));
        assert!(paths.contains(&copy_root));
        let main_summary = repo_summary(&repo).ok_or("missing main summary")?;
        let copy_summary = repo_summary(&copy.path).ok_or("missing copy summary")?;
        assert!(main_summary.common_dir.is_some());
        assert_eq!(main_summary.common_dir, copy_summary.common_dir);
        let main_review = folder_review(&repo, None)?;
        assert_eq!(main_review.common_dir, main_summary.common_dir);
        let (_other_temp, other_repo, _other_data) = fixture()?;
        let other_summary = repo_summary(&other_repo).ok_or("missing other summary")?;
        assert!(other_summary.common_dir.is_some());
        assert_ne!(main_summary.common_dir, other_summary.common_dir);
        let long = "é".repeat(50_000);
        let clipped = clip_bytes(long, COMMIT_DIFF_BYTES);
        assert!(clipped.contains("truncated"));
        assert!(clipped.len() < COMMIT_DIFF_BYTES + 40);
        Ok(())
    }
}
