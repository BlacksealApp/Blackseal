#[cfg(windows)]
use std::sync::Mutex;
use std::{
    io,
    path::Path,
    sync::{Arc, LazyLock, mpsc},
    thread,
    time::{Duration, Instant},
};

#[cfg(windows)]
use portable_pty::{CommandBuilder, MasterPty, PtySize, native_pty_system};
#[cfg(unix)]
use pty_process::{
    Size,
    blocking::{Command, Pty, open},
};
use regex::Regex;
#[cfg(unix)]
use rustix::termios::{InputModes, OptionalActions, tcgetattr, tcsetattr};
use serde::Serialize;
use serde_json::{Value, json};

use crate::{
    process::{Child, Env, Input, Life, Program, chunks},
    text::{self, tail, units},
};

pub const FRAME: Duration = Duration::from_millis(16);
pub const FIRST_LOOK: Duration = Duration::from_secs(6);
pub const LOOK: Duration = Duration::from_mins(1);
const KEPT_CHARS: usize = 400_000;
const QUESTION_CHARS: usize = 2000;
const DRAIN: Duration = Duration::from_millis(200);
const NAMING: Duration = Duration::from_secs(20);

static QUESTION: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r"\?$|\[[yY]/[nN]\]|\([yY]/[nN]\)|(?i-u:press enter to continue|do you want to (?:proceed|continue))").ok()
});
static ESCAPES: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r"\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])").ok()
});

#[derive(Default)]
struct Decoder(Vec<u8>);

impl Decoder {
    fn push(&mut self, bytes: &[u8]) -> String {
        self.0.extend_from_slice(bytes);
        let (mut out, mut done) = (String::with_capacity(self.0.len()), 0);
        for chunk in self.0.utf8_chunks() {
            out.push_str(chunk.valid());
            done += chunk.valid().len();
            let broken = chunk.invalid();
            let last = done + broken.len() == self.0.len();
            let cut = std::str::from_utf8(broken).is_err_and(|error| error.error_len().is_none());
            if broken.is_empty() || last && cut {
                break;
            }
            out.push(char::REPLACEMENT_CHARACTER);
            done += broken.len();
        }
        self.0.drain(..done);
        out
    }
}

#[derive(Debug, Eq, PartialEq, Serialize)]
pub struct Attached<'a> {
    pub text: &'a str,
    pub running: bool,
}

#[derive(Default)]
pub struct Screen {
    text: String,
    units: usize,
    pending: String,
    asking: bool,
    running: bool,
}

pub struct Frame {
    pub chunk: String,
    pub asking_changed: bool,
}

impl Screen {
    #[must_use]
    pub fn started() -> Self {
        Self {
            running: true,
            ..Self::default()
        }
    }

    #[must_use]
    pub fn receive(&mut self, chunk: &str) -> bool {
        if chunk.is_empty() {
            return false;
        }
        let first = self.pending.is_empty();
        self.pending.push_str(chunk);
        self.text.push_str(chunk);
        self.units += units(chunk);
        if self.units > KEPT_CHARS + KEPT_CHARS / 4 {
            self.text = tail(&self.text, KEPT_CHARS).to_owned();
            self.units = units(&self.text);
        }
        first
    }

    pub fn frame(&mut self) -> Frame {
        let asking = self.running && asks(&self.text);
        let asking_changed = asking != self.asking;
        self.asking = asking;
        Frame {
            chunk: std::mem::take(&mut self.pending),
            asking_changed,
        }
    }

    pub fn ended(&mut self) {
        self.running = false;
        self.asking = false;
    }

    #[must_use]
    pub fn asking(&self) -> bool {
        self.asking
    }

    #[must_use]
    pub fn attach(&self) -> Attached<'_> {
        Attached {
            text: tail(&self.text, KEPT_CHARS),
            running: self.running,
        }
    }
}

fn asks(screen: &str) -> bool {
    let (Some(question), Some(escapes)) = (&*QUESTION, &*ESCAPES) else {
        return false;
    };
    let plain = escapes.replace_all(tail(screen, QUESTION_CHARS), "");
    let line = text::trim(&plain).rsplit('\n').next().unwrap_or_default();
    question.is_match(text::trim(line))
}

fn fit_dim(value: u16, fallback: u16) -> u16 {
    if value == 0 { fallback } else { value }.clamp(2, 500)
}

#[cfg(unix)]
fn size(cols: u16, rows: u16) -> Size {
    Size::new(fit_dim(rows, 30), fit_dim(cols, 100))
}

#[cfg(windows)]
fn size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        rows: fit_dim(rows, 30),
        cols: fit_dim(cols, 100),
        pixel_width: 0,
        pixel_height: 0,
    }
}

#[cfg(unix)]
pub struct Terminal {
    pub life: Life,
    input: Input,
    screen: Arc<Pty>,
}

#[cfg(unix)]
struct Typed(Arc<Pty>);

#[cfg(unix)]
impl io::Write for Typed {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        (&*self.0).write(bytes)
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[cfg(unix)]
impl Terminal {
    pub fn start(
        program: Program<'_>,
        cols: u16,
        rows: u16,
        mut on_output: impl FnMut(String) + Send + 'static,
        on_exit: impl FnOnce(i32) + Send + 'static,
    ) -> io::Result<Self> {
        let (master, inside) = open().map_err(io::Error::other)?;
        let mut modes = tcgetattr(&inside)?;
        modes.input_modes |= InputModes::IUTF8;
        tcsetattr(&inside, OptionalActions::Now, &modes)?;
        master.resize(size(cols, rows)).map_err(io::Error::other)?;
        let child = Command::new(program.exe)
            .args(program.args)
            .current_dir(program.cwd)
            .env_clear()
            .envs(program.env)
            .spawn(inside)
            .map_err(io::Error::other)?;
        let life = Life::of(&child);
        let screen = Arc::new(master);
        let input = Input::into(Typed(Arc::clone(&screen)));
        let reading = Arc::clone(&screen);
        let (drained, wait) = mpsc::channel::<()>();
        thread::spawn(move || {
            let mut decoder = Decoder::default();
            chunks(&mut &*reading, |chunk| on_output(decoder.push(chunk)));
            drop(drained);
        });
        let ending = life.clone();
        thread::spawn(move || {
            let code = ending.finish(child);
            wait.recv_timeout(DRAIN).ok();
            on_exit(code.unwrap_or(1));
        });
        Ok(Self {
            life,
            input,
            screen,
        })
    }

    #[must_use]
    pub fn write(&self, text: &str) -> bool {
        self.input.send(text.as_bytes().to_vec())
    }

    pub fn resize(&self, cols: u16, rows: u16) {
        if cols > 1 && rows > 1 {
            self.screen.resize(size(cols, rows)).ok();
        }
    }
}

#[cfg(windows)]
pub struct Terminal {
    pub life: Life,
    input: Input,
    screen: Arc<Mutex<Box<dyn MasterPty + Send>>>,
}

#[cfg(windows)]
impl Terminal {
    pub fn start(
        program: Program<'_>,
        cols: u16,
        rows: u16,
        mut on_output: impl FnMut(String) + Send + 'static,
        on_exit: impl FnOnce(i32) + Send + 'static,
    ) -> io::Result<Self> {
        let pair = native_pty_system()
            .openpty(size(cols, rows))
            .map_err(io::Error::other)?;
        let mut command = CommandBuilder::new(program.exe);
        command.args(program.args);
        command.cwd(program.cwd);
        command.env_clear();
        for (key, value) in program.env {
            command.env(key, value);
        }
        let mut child = pair
            .slave
            .spawn_command(command)
            .map_err(io::Error::other)?;
        drop(pair.slave);
        let life = Life::from_pid(child.process_id());
        let mut reader = pair.master.try_clone_reader().map_err(io::Error::other)?;
        let writer = pair.master.take_writer().map_err(io::Error::other)?;
        let input = Input::into(writer);
        let screen = Arc::new(Mutex::new(pair.master));
        let (drained, wait) = mpsc::channel::<()>();
        thread::spawn(move || {
            let mut decoder = Decoder::default();
            chunks(&mut reader, |chunk| on_output(decoder.push(chunk)));
            drop(drained);
        });
        let ending = life.clone();
        thread::spawn(move || {
            let code = child
                .wait()
                .ok()
                .and_then(|status| i32::try_from(status.exit_code()).ok());
            ending.clear();
            wait.recv_timeout(DRAIN).ok();
            on_exit(code.unwrap_or(1));
        });
        Ok(Self {
            life,
            input,
            screen,
        })
    }

    #[must_use]
    pub fn write(&self, text: &str) -> bool {
        self.input.send(text.as_bytes().to_vec())
    }

    pub fn resize(&self, cols: u16, rows: u16) {
        if cols > 1
            && rows > 1
            && let Ok(master) = self.screen.lock()
        {
            master.resize(size(cols, rows)).ok();
        }
    }
}

#[must_use]
pub fn name_codex_thread(exe: &Path, env: &Env, version: &str, thread: &str, name: &str) -> bool {
    let (send, receive) = mpsc::channel();
    let cwd = if cfg!(unix) {
        std::path::PathBuf::from("/")
    } else {
        std::env::temp_dir()
    };
    let Ok(child) = Child::start(
        Program {
            exe,
            args: &["app-server".to_owned()],
            cwd: &cwd,
            env,
        },
        move |line| {
            if let Ok(message) = serde_json::from_str::<Value>(line) {
                send.send(message).ok();
            }
        },
        |_| {},
    ) else {
        return false;
    };
    let write = |message: Value| {
        child
            .input
            .as_ref()
            .is_some_and(|input| input.send(format!("{message}\n").into_bytes()))
    };
    write(json!({
        "id": 1,
        "method": "initialize",
        "params": { "clientInfo": { "name": "blackseal", "title": "Blackseal", "version": version } },
    }));
    let deadline = Instant::now() + NAMING;
    let mut named = false;
    while let Ok(message) = receive.recv_timeout(deadline.saturating_duration_since(Instant::now()))
    {
        match message.get("id").and_then(Value::as_u64) {
            Some(1) => {
                write(json!({ "method": "initialized", "params": {} }));
                write(json!({
                    "id": 2,
                    "method": "thread/name/set",
                    "params": { "threadId": thread, "name": name },
                }));
            }
            Some(2) => {
                named = message.get("error").is_none();
                break;
            }
            _ => {}
        }
    }
    let _ = child.life.terminate();
    named
}

#[cfg(all(test, unix))]
mod tests {
    use std::{error::Error, fs, os::unix::fs::PermissionsExt};

    use super::*;
    use crate::testing::{Folder, Outcome};

    enum Seen {
        Output(String),
        Exit(i32),
    }

    fn shell(args: &[String]) -> io::Result<(Terminal, mpsc::Receiver<Seen>)> {
        let (send, receive) = mpsc::channel();
        let out = send.clone();
        let env = Env::from([
            ("PATH".into(), "/usr/bin:/bin".into()),
            ("TERM".into(), "xterm-256color".into()),
        ]);
        let terminal = Terminal::start(
            Program {
                exe: Path::new("/bin/sh"),
                args,
                cwd: Path::new("/"),
                env: &env,
            },
            90,
            20,
            move |text| {
                out.send(Seen::Output(text)).ok();
            },
            move |code| {
                send.send(Seen::Exit(code)).ok();
            },
        )?;
        Ok((terminal, receive))
    }

    fn until(seen: &mpsc::Receiver<Seen>, text: &str) -> Result<String, Box<dyn Error>> {
        let mut all = String::new();
        while !all.contains(text) {
            match seen.recv_timeout(Duration::from_secs(10))? {
                Seen::Output(chunk) => all.push_str(&chunk),
                Seen::Exit(code) => return Err(format!("exit {code} after {all}").into()),
            }
        }
        Ok(all)
    }

    #[test]
    fn a_terminal_runs_a_shell_takes_input_resizes_and_reports_its_exit() -> Outcome {
        let (terminal, seen) = shell(&[])?;
        assert!(terminal.write("echo seen-$((6*7)); stty size; stty -a\n"));
        let first = until(&seen, "min =")?;
        assert!(first.contains("seen-42") && first.contains("20 90"));
        assert!(first.contains(" iutf8"));
        terminal.resize(123, 45);
        terminal.resize(1, 1);
        assert!(terminal.write("stty size\n"));
        until(&seen, "45 123")?;
        assert!(terminal.write("echo last-words; exit 3\n"));
        until(&seen, "last-words\r\n")?;
        let code = loop {
            if let Seen::Exit(code) = seen.recv_timeout(Duration::from_secs(10))? {
                break code;
            }
        };
        assert_eq!(code, 3);
        assert!(!terminal.life.running());
        Ok(())
    }

    #[test]
    fn stopping_a_terminal_ends_it_and_never_loses_what_it_printed_last() -> Outcome {
        let (terminal, seen) = if Path::new("/usr/bin/python3").exists() {
            let (send, receive) = mpsc::channel();
            let out = send.clone();
            let env = Env::from([
                ("PATH".into(), "/usr/bin:/bin".into()),
                ("TERM".into(), "xterm-256color".into()),
            ]);
            let terminal = Terminal::start(
                Program {
                    exe: Path::new("/usr/bin/python3"),
                    args: &[
                        "-c".into(),
                        "import os, signal; signal.signal(signal.SIGHUP, signal.SIG_DFL); os.execvp('sh', ['sh', '-c', 'echo up; exec sleep 60'])".into(),
                    ],
                    cwd: Path::new("/"),
                    env: &env,
                },
                90,
                20,
                move |text| {
                    out.send(Seen::Output(text)).ok();
                },
                move |code| {
                    send.send(Seen::Exit(code)).ok();
                },
            )?;
            (terminal, receive)
        } else {
            shell(&["-c".into(), "echo up; exec sleep 60".into()])?
        };
        until(&seen, "up")?;
        assert!(terminal.life.hang_up());
        while !matches!(seen.recv_timeout(Duration::from_secs(10))?, Seen::Exit(1)) {}
        for _ in 0..20 {
            let (_terminal, seen) = shell(&["-c".into(), "seq 1 3000; echo the-end".into()])?;
            until(&seen, "the-end")?;
        }
        Ok(())
    }

    #[test]
    fn a_character_split_between_reads_arrives_whole() {
        let mut decoder = Decoder::default();
        let bytes = "a🦭é".as_bytes();
        let (head, rest) = bytes.split_at(3);
        assert_eq!(decoder.push(head), "a");
        assert_eq!(decoder.push(rest), "🦭é");
        assert_eq!(decoder.push(b"\xffz\xc3"), "\u{fffd}z");
        assert_eq!(decoder.push(b"("), "\u{fffd}(");
    }

    #[test]
    fn a_screen_batches_output_keeps_the_end_and_notices_questions() {
        let mut screen = Screen::started();
        assert!(!screen.receive(""));
        assert!(screen.receive("one "));
        assert!(!screen.receive("two"));
        let frame = screen.frame();
        assert_eq!(
            (frame.chunk.as_str(), frame.asking_changed),
            ("one two", false)
        );
        assert!(screen.receive("\r\n\x1b[1mOverwrite?\x1b[0m [y/n] \x1b]0;title\x07"));
        assert!(screen.frame().asking_changed && screen.asking());
        assert!(screen.receive("y\r\nfine\r\n"));
        assert!(screen.frame().asking_changed && !screen.asking());
        for (text, asks_now) in [
            ("Continue?", true),
            ("PRESS ENTER to continue", true),
            ("Do you want to proceed with it", true),
            ("What? no\n$", false),
        ] {
            assert_eq!(asks(text), asks_now, "{text}");
        }
        for _ in 0..6 {
            let _ = screen.receive(&"🦭".repeat(50_000));
        }
        assert_eq!(units(screen.attach().text), KEPT_CHARS);
        screen.ended();
        assert!(!screen.attach().running);
    }

    #[test]
    fn a_codex_conversation_is_named_through_its_app_server() -> Outcome {
        let folder = Folder::new()?;
        let exe = folder.file("codex");
        fs::write(
            &exe,
            format!(
                "#!/bin/sh\nwhile read -r line; do echo \"$line\" >> '{}'; case \"$line\" in *initialize\\\"*) echo '{{\"id\":1}}';; *name/set*) echo '{{\"id\":2,\"result\":{{}}}}';; esac; done\n",
                folder.text("log")
            ),
        )?;
        fs::set_permissions(&exe, PermissionsExt::from_mode(0o755))?;
        let env = Env::from([("PATH".into(), "/usr/bin:/bin".into())]);
        assert!(name_codex_thread(&exe, &env, "1.0", "t-1", "Vega · Fix it"));
        let log = fs::read_to_string(folder.file("log"))?;
        assert_eq!(
            log.lines().last(),
            Some(
                r#"{"id":2,"method":"thread/name/set","params":{"threadId":"t-1","name":"Vega · Fix it"}}"#
            )
        );
        assert!(!name_codex_thread(
            &folder.file("none"),
            &env,
            "1.0",
            "t",
            "n"
        ));
        Ok(())
    }
}
