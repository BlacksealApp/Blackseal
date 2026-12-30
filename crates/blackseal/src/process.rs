use std::{
    collections::{BTreeMap, HashMap},
    env,
    ffi::{OsStr, OsString},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    process::{self, Command, Stdio},
    sync::{
        Arc, Mutex, PoisonError,
        mpsc::{self, Receiver, Sender},
    },
    thread,
    time::{Duration, Instant},
};

#[cfg(unix)]
use rustix::{
    fs::{Access, access},
    io::Errno,
    process::{Pid, Signal, WaitId, WaitIdOptions, kill_process, waitid},
};

use crate::{text, wire::Splitter};

pub type Env = BTreeMap<OsString, OsString>;

const PRIVATE: [&str; 9] = [
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDECODE",
    "ELECTRON_RUN_AS_NODE",
    "ELECTRON_NO_ATTACH_CONSOLE",
    "CODEX_THREAD_ID",
    "CODEX_INTERNAL_ORIGINATOR_OVERRIDE",
    "BLACKSEAL_DATA",
];
const LOOKUP: Duration = Duration::from_secs(10);
const ERROR_CHARS: usize = 800;

pub struct Environment {
    pub home: PathBuf,
    pub shell: OsString,
    folders: Vec<PathBuf>,
    base: Env,
    found: Mutex<HashMap<String, (Instant, Option<PathBuf>)>>,
}

#[cfg(windows)]
pub(crate) fn hide_window(command: &mut Command) {
    std::os::windows::process::CommandExt::creation_flags(command, 0x0800_0000);
}

#[cfg(windows)]
fn env_get_ci<'a>(base: &'a Env, name: &str) -> Option<&'a OsString> {
    base.iter()
        .find(|(key, _)| key.to_str().is_some_and(|key| key.eq_ignore_ascii_case(name)))
        .map(|(_, value)| value)
}

#[cfg(windows)]
fn env_take_ci(base: &mut Env, name: &str) -> Vec<OsString> {
    let keys: Vec<OsString> = base
        .keys()
        .filter(|key| key.to_str().is_some_and(|key| key.eq_ignore_ascii_case(name)))
        .cloned()
        .collect();
    keys.into_iter().filter_map(|key| base.remove(&key)).collect()
}

#[cfg(unix)]
pub(crate) fn hide_window(_command: &mut Command) {}

#[cfg(windows)]
pub(crate) fn terminate_pid(pid: u32) -> bool {
    let mut command = Command::new("taskkill");
    command.args(["/T", "/F", "/PID", &pid.to_string()]);
    hide_window(&mut command);
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

impl Environment {
    #[must_use]
    pub fn new(data: &Path, home: &Path, mut base: Env) -> Self {
        let mut folders = vec![
            data.join("runtime/node_modules/.bin"),
            home.join(".local/bin"),
            home.join(".npm-global/bin"),
        ];
        #[cfg(unix)]
        folders.extend(["/opt/homebrew/bin".into(), "/usr/local/bin".into()]);
        #[cfg(windows)]
        {
            let appdata = env_get_ci(&base, "APPDATA")
                .filter(|value| !value.is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join("AppData/Roaming"));
            let localappdata = env_get_ci(&base, "LOCALAPPDATA")
                .filter(|value| !value.is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join("AppData/Local"));
            folders.extend([
                appdata.join("npm"),
                localappdata.join("agy/bin"),
                localappdata.join("Programs/Antigravity/bin"),
                localappdata.join("Programs/Antigravity"),
                localappdata.join("Antigravity/bin"),
                localappdata.join("Microsoft/WinGet/Links"),
                localappdata.join("pnpm"),
                home.join(".antigravity/bin"),
                home.join(".codex/bin"),
                home.join(".bun/bin"),
                home.join(".cargo/bin"),
                home.join("scoop/shims"),
            ]);
        }
        #[cfg(unix)]
        {
            let inherited = base.remove(OsStr::new("PATH")).unwrap_or_default();
            folders.extend(env::split_paths(&inherited).filter(|dir| !dir.as_os_str().is_empty()));
        }
        #[cfg(windows)]
        for inherited in env_take_ci(&mut base, "PATH") {
            folders.extend(env::split_paths(&inherited).filter(|dir| !dir.as_os_str().is_empty()));
        }
        #[cfg(unix)]
        folders.extend(["/usr/bin".into(), "/bin".into()]);
        let mut seen = Vec::new();
        for folder in folders {
            if !seen.contains(&folder) {
                seen.push(folder);
            }
        }
        #[cfg(unix)]
        let shell = base
            .get(OsStr::new("SHELL"))
            .filter(|shell| !shell.is_empty())
            .cloned()
            .unwrap_or_else(|| "/bin/zsh".into());
        #[cfg(windows)]
        let shell = env_get_ci(&base, "COMSPEC")
            .filter(|shell| !shell.is_empty())
            .cloned()
            .unwrap_or_else(|| "cmd.exe".into());
        base.remove(OsStr::new("ELECTRON_RUN_AS_NODE"));
        base.remove(OsStr::new("BLACKSEAL_DATA"));
        #[cfg(unix)]
        let joined = seen
            .iter()
            .map(|dir| dir.as_os_str())
            .collect::<Vec<_>>()
            .join(OsStr::new(":"));
        #[cfg(windows)]
        let joined = env::join_paths(&seen).unwrap_or_else(|_| {
            seen.iter()
                .map(|dir| dir.as_os_str())
                .collect::<Vec<_>>()
                .join(OsStr::new(";"))
        });
        base.insert("PATH".into(), joined);
        Self {
            home: home.to_owned(),
            shell,
            folders: seen,
            base,
            found: Mutex::default(),
        }
    }

    pub fn recheck(&self) {
        self.found
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clear();
    }

    pub fn binary(&self, name: &str) -> Option<PathBuf> {
        let mut found = self.found.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some((at, file)) = found.get(name)
            && at.elapsed() < LOOKUP
        {
            return file.clone();
        }
        #[cfg(unix)]
        let file = self
            .folders
            .iter()
            .map(|dir| dir.join(name))
            .find(|file| file.is_file() && access(file, Access::EXEC_OK).is_ok());
        #[cfg(windows)]
        let file = self.folders.iter().find_map(|dir| {
            [".exe", ".cmd", ".bat", ".com"]
                .iter()
                .map(|ext| dir.join(format!("{name}{ext}")))
                .find(|candidate| candidate.is_file())
                .or_else(|| {
                    let direct = dir.join(name);
                    direct.is_file().then_some(direct)
                })
        });
        found.insert(name.to_owned(), (Instant::now(), file.clone()));
        file
    }

    #[must_use]
    pub fn cli(&self) -> Env {
        self.base.clone()
    }

    #[must_use]
    pub fn agent(&self) -> Env {
        let mut env = self.cli();
        for name in PRIVATE {
            env.remove(OsStr::new(name));
        }
        for (name, value) in [
            ("TERM", "xterm-256color"),
            ("COLORTERM", "truecolor"),
            ("TERM_PROGRAM", "Blackseal"),
        ] {
            env.insert(name.into(), value.into());
        }
        env
    }
}

#[derive(Clone, Copy)]
pub struct Program<'a> {
    pub exe: &'a Path,
    pub args: &'a [String],
    pub cwd: &'a Path,
    pub env: &'a Env,
}

#[cfg(unix)]
#[derive(Clone, Default)]
pub struct Life(Arc<Mutex<Option<Pid>>>);

#[cfg(unix)]
impl Life {
    pub(crate) fn of(child: &process::Child) -> Self {
        Self(Arc::new(Mutex::new(
            i32::try_from(child.id()).ok().and_then(Pid::from_raw),
        )))
    }

    fn signal(&self, signal: Signal) -> bool {
        self.0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .is_some_and(|pid| kill_process(pid, signal).is_ok())
    }

    #[must_use]
    pub fn terminate(&self) -> bool {
        self.signal(Signal::TERM)
    }

    #[must_use]
    pub fn interrupt(&self) -> bool {
        self.signal(Signal::INT)
    }

    #[must_use]
    pub fn hang_up(&self) -> bool {
        self.signal(Signal::HUP)
    }

    #[must_use]
    pub fn pid(&self) -> Option<u32> {
        let pid = *self.0.lock().unwrap_or_else(PoisonError::into_inner);
        pid.and_then(|pid| u32::try_from(pid.as_raw_nonzero().get()).ok())
    }

    #[must_use]
    pub fn running(&self) -> bool {
        self.0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .is_some()
    }

    pub(crate) fn finish(&self, mut child: process::Child) -> Option<i32> {
        let pid = *self.0.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(pid) = pid {
            let ended = WaitIdOptions::EXITED | WaitIdOptions::NOWAIT;
            while waitid(WaitId::Pid(pid), ended).is_err_and(|error| error == Errno::INTR) {}
        }
        *self.0.lock().unwrap_or_else(PoisonError::into_inner) = None;
        child.wait().ok().and_then(|status| status.code())
    }
}

#[cfg(windows)]
#[derive(Clone, Default)]
pub struct Life(Arc<Mutex<Option<u32>>>);

#[cfg(windows)]
impl Life {
    pub(crate) fn from_pid(pid: Option<u32>) -> Self {
        Self(Arc::new(Mutex::new(pid)))
    }

    pub(crate) fn of(child: &process::Child) -> Self {
        Self::from_pid(Some(child.id()))
    }

    #[must_use]
    pub fn terminate(&self) -> bool {
        self.pid().is_some_and(terminate_pid)
    }

    #[must_use]
    pub fn interrupt(&self) -> bool {
        self.terminate()
    }

    #[must_use]
    pub fn hang_up(&self) -> bool {
        self.terminate()
    }

    #[must_use]
    pub fn pid(&self) -> Option<u32> {
        *self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    #[must_use]
    pub fn running(&self) -> bool {
        self.pid().is_some()
    }

    pub(crate) fn clear(&self) {
        *self.0.lock().unwrap_or_else(PoisonError::into_inner) = None;
    }

    pub(crate) fn finish(&self, mut child: process::Child) -> Option<i32> {
        let code = child.wait().ok().and_then(|status| status.code());
        self.clear();
        code
    }
}

#[derive(Clone)]
pub struct Input(Sender<Vec<u8>>);

impl Input {
    #[must_use]
    pub fn send(&self, bytes: Vec<u8>) -> bool {
        self.0.send(bytes).is_ok()
    }

    pub(crate) fn into(mut to: impl Write + Send + 'static) -> Self {
        let (send, receive): (_, Receiver<Vec<u8>>) = mpsc::channel();
        thread::spawn(move || {
            for bytes in receive {
                if to.write_all(&bytes).and_then(|()| to.flush()).is_err() {
                    break;
                }
            }
        });
        Self(send)
    }
}

pub struct Ended {
    pub code: Option<i32>,
    pub stderr: String,
}

pub struct Child {
    pub life: Life,
    pub input: Option<Input>,
}

impl Child {
    pub fn start(
        program: Program<'_>,
        mut on_line: impl FnMut(&str) + Send + 'static,
        on_end: impl FnOnce(Ended) + Send + 'static,
    ) -> io::Result<Self> {
        let mut command = Command::new(program.exe);
        command
            .args(program.args)
            .current_dir(program.cwd)
            .env_clear()
            .envs(program.env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        hide_window(&mut command);
        let mut child = command.spawn()?;
        let life = Life::of(&child);
        let input = child.stdin.take().map(Input::into);
        let errors = child
            .stderr
            .take()
            .map(|from| thread::spawn(move || last(from)));
        let out = child.stdout.take();
        let ending = life.clone();
        thread::spawn(move || {
            if let Some(mut out) = out {
                let mut lines = Splitter::default();
                let mut deliver = |line: &str| {
                    on_line(line);
                    true
                };
                chunks(&mut out, |chunk| {
                    lines.push(chunk, &mut deliver);
                });
                lines.end(&mut deliver);
            }
            let stderr = errors
                .and_then(|errors| errors.join().ok())
                .unwrap_or_default();
            let code = ending.finish(child);
            on_end(Ended { code, stderr });
        });
        Ok(Self { life, input })
    }
}

pub(crate) fn chunks(from: &mut impl Read, mut on: impl FnMut(&[u8])) {
    let mut buffer = vec![0; 65536];
    loop {
        match from.read(&mut buffer) {
            Ok(0) => break,
            Ok(read) => on(buffer.get(..read).unwrap_or_default()),
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            Err(_) => break,
        }
    }
}

fn last(mut from: impl Read) -> String {
    let mut kept = Vec::new();
    chunks(&mut from, |chunk| {
        kept.extend_from_slice(chunk);
        let extra = kept.len().saturating_sub(ERROR_CHARS * 4);
        kept.drain(..extra);
    });
    text::tail(&String::from_utf8_lossy(&kept), ERROR_CHARS).to_owned()
}

#[cfg(all(test, unix))]
mod tests {
    use std::fs;

    use super::*;
    use crate::testing::{Folder, Outcome};

    fn env(pairs: &[(&str, &str)]) -> Env {
        pairs
            .iter()
            .map(|(name, value)| (name.into(), value.into()))
            .collect()
    }

    fn sh(script: &str) -> Vec<String> {
        vec!["-c".into(), script.into()]
    }

    type Seen = (
        Sender<Result<String, Ended>>,
        Receiver<Result<String, Ended>>,
    );

    fn start(script: &str) -> io::Result<(Child, Receiver<Result<String, Ended>>)> {
        let (send, receive): Seen = mpsc::channel();
        let lines = send.clone();
        let child = Child::start(
            Program {
                exe: Path::new("/bin/sh"),
                args: &sh(script),
                cwd: Path::new("/"),
                env: &env(&[("PATH", "/usr/bin:/bin")]),
            },
            move |line| {
                lines.send(Ok(line.to_owned())).ok();
            },
            move |ended| {
                send.send(Err(ended)).ok();
            },
        )?;
        Ok((child, receive))
    }

    #[test]
    fn agents_get_the_tool_folders_and_none_of_the_private_variables() -> Outcome {
        let folder = Folder::new()?;
        let tool = folder.file("tool");
        fs::write(&tool, "#!/bin/sh\n")?;
        let path = format!("{}:/usr/bin::/opt/homebrew/bin", folder.0.display());
        let mut pairs = vec![("PATH", path.as_str()), ("KEEP", "1"), ("SHELL", "")];
        pairs.extend(PRIVATE.iter().map(|name| (*name, "secret")));
        let made = Environment::new(Path::new("/data"), Path::new("/home"), env(&pairs));
        let agent = made.agent();
        assert!(
            PRIVATE
                .iter()
                .all(|name| !agent.contains_key(OsStr::new(name)))
        );
        assert_eq!(agent.get(OsStr::new("KEEP")), Some(&"1".into()));
        assert_eq!(
            agent.get(OsStr::new("TERM")),
            Some(&"xterm-256color".into())
        );
        assert_eq!(
            agent.get(OsStr::new("PATH")).and_then(|path| path.to_str()),
            Some(format!("/data/runtime/node_modules/.bin:/home/.local/bin:/home/.npm-global/bin:/opt/homebrew/bin:/usr/local/bin:{}:/usr/bin:/bin", folder.0.display()).as_str())
        );
        let cli = made.cli();
        assert!(cli.contains_key(OsStr::new("ANTHROPIC_API_KEY")));
        assert!(!cli.contains_key(OsStr::new("BLACKSEAL_DATA")));
        assert_eq!(made.shell, "/bin/zsh");
        assert_eq!(made.binary("tool"), None);
        fs::set_permissions(&tool, std::os::unix::fs::PermissionsExt::from_mode(0o755))?;
        assert_eq!(made.binary("tool"), None);
        made.recheck();
        assert_eq!(made.binary("tool"), Some(tool));
        Ok(())
    }

    #[test]
    fn a_child_answers_its_input_line_by_line_and_ends_with_its_code_and_last_errors() -> Outcome {
        let (mut child, seen) =
            start("while read -r x; do echo \"got $x\"; done; printf tail; echo bad >&2; exit 7")?;
        let input = child.input.take().ok_or("no input")?;
        assert!(input.send(b"one\ntwo\n".to_vec()));
        drop(input);
        let mut lines = Vec::new();
        let ended = loop {
            match seen.recv_timeout(Duration::from_secs(10))? {
                Ok(line) => lines.push(line),
                Err(ended) => break ended,
            }
        };
        assert_eq!(lines, ["got one", "got two", "tail"]);
        assert_eq!((ended.code, ended.stderr.as_str()), (Some(7), "bad\n"));
        assert!(!child.life.running());
        assert!(!child.life.terminate());
        Ok(())
    }

    #[test]
    fn stopping_a_child_ends_it() -> Outcome {
        let (child, seen) = start("echo ready; exec sleep 60")?;
        assert!(matches!(seen.recv_timeout(Duration::from_secs(10))?, Ok(line) if line == "ready"));
        assert!(child.life.running() && child.life.terminate());
        assert!(matches!(
            seen.recv_timeout(Duration::from_secs(10))?,
            Err(Ended { code: None, .. })
        ));
        Ok(())
    }
}
