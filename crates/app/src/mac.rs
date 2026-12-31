use std::{
    io::{BufRead, BufReader, Write},
    path::PathBuf,
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        Mutex,
        mpsc::{self, Receiver, RecvTimeoutError},
    },
    thread,
    time::Duration,
};

use serde_json::Value;

use crate::client::{Answer, lock};

const REPLY: Duration = Duration::from_secs(10);
const STOPPED: &str = "Mac control stopped.";

pub struct Mac {
    helper: PathBuf,
    reply: Duration,
    live: Mutex<Option<(Child, ChildStdin)>>,
    turn: Mutex<Option<Receiver<String>>>,
}

impl Mac {
    pub fn new(helper: PathBuf) -> Self {
        Self {
            helper,
            reply: REPLY,
            live: Mutex::new(None),
            turn: Mutex::new(None),
        }
    }

    fn start(&self) -> Option<((Child, ChildStdin), Receiver<String>)> {
        let mut child = Command::new(&self.helper)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .ok()?;
        let (input, output) = (child.stdin.take()?, child.stdout.take()?);
        let (said, replies) = mpsc::channel();
        thread::spawn(move || {
            for line in BufReader::new(output).lines().map_while(Result::ok) {
                if said.send(line).is_err() {
                    return;
                }
            }
        });
        Some(((child, input), replies))
    }

    fn write(&self, details: &str, replies: &mut Option<Receiver<String>>) -> Result<(), String> {
        let mut live = lock(&self.live);
        let gone = live
            .as_mut()
            .is_none_or(|(child, _)| !matches!(child.try_wait(), Ok(None)));
        if gone {
            let (started, heard) = self.start().ok_or(STOPPED)?;
            *live = Some(started);
            *replies = Some(heard);
        }
        let (_, input) = live.as_mut().ok_or(STOPPED)?;
        writeln!(input, "{details}").map_err(|_| STOPPED.to_owned())
    }

    pub fn ask(&self, details: &str) -> Answer {
        let mut replies = lock(&self.turn);
        self.write(details, &mut replies)
            .inspect_err(|_| self.stop())?;
        let heard = replies.as_ref().ok_or(STOPPED)?.recv_timeout(self.reply);
        let line = match heard {
            Ok(line) => line,
            Err(problem) => {
                self.stop();
                return Err(match problem {
                    RecvTimeoutError::Timeout => "App did not respond.",
                    RecvTimeoutError::Disconnected => STOPPED,
                }
                .into());
            }
        };
        let reply: Value =
            serde_json::from_str(&line).map_err(|_| "Invalid reply from macOS.".to_owned())?;
        match reply.get("error").and_then(Value::as_str) {
            Some(error) => Err(error.into()),
            None => Ok(line),
        }
    }

    pub fn stop(&self) {
        if let Some((mut child, _)) = lock(&self.live).take() {
            child.kill().ok();
            child.wait().ok();
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use std::{
        error::Error,
        fs,
        os::unix::fs::PermissionsExt,
        path::PathBuf,
        sync::Arc,
        thread,
        time::{Duration, Instant},
    };

    use super::{Mac, STOPPED};

    type Outcome = Result<(), Box<dyn Error>>;

    fn fake(name: &str, script: &str) -> Result<(PathBuf, Mac), Box<dyn Error>> {
        let dir = std::env::temp_dir().join(format!("bs-mac-{name}-{}", std::process::id()));
        fs::create_dir_all(&dir)?;
        let file = dir.join("helper");
        fs::write(&file, format!("#!/bin/sh\n{script}\n"))?;
        fs::set_permissions(&file, fs::Permissions::from_mode(0o755))?;
        Ok((dir, Mac::new(file)))
    }

    #[test]
    fn one_helper_answers_each_request_and_passes_on_its_errors() -> Outcome {
        let script = r#"while read line; do case $line in
bad) echo '{"error":"Bad input"}';; odd) echo nonsense;; *) echo "{\"ok\":$line,\"pid\":$$}";; esac; done"#;
        let (dir, mac) = fake("answers", script)?;
        let first = mac.ask("1")?;
        assert_eq!(mac.ask("bad"), Err("Bad input".into()));
        assert_eq!(mac.ask("odd"), Err("Invalid reply from macOS.".into()));
        assert_eq!(mac.ask("1")?, first);
        mac.stop();
        assert_ne!(mac.ask("1")?, first);
        mac.stop();
        fs::remove_dir_all(dir)?;
        Ok(())
    }

    #[test]
    fn a_stop_ends_a_request_in_progress() -> Outcome {
        let (dir, mac) = fake("stop", "read line; touch \"$0.asked\"; exec sleep 30")?;
        let mac = Arc::new(mac);
        let asking = Arc::clone(&mac);
        let began = Instant::now();
        let asked = thread::spawn(move || asking.ask("1"));
        while !dir.join("helper.asked").exists() && began.elapsed() < Duration::from_secs(5) {
            thread::sleep(Duration::from_millis(5));
        }
        mac.stop();
        assert_eq!(asked.join().ok(), Some(Err(STOPPED.into())));
        assert!(began.elapsed() < Duration::from_secs(8));
        fs::remove_dir_all(dir)?;
        Ok(())
    }

    #[test]
    fn a_silent_missing_or_finished_helper_says_why() -> Outcome {
        let (dir, mut mac) = fake("silent", "exec sleep 30")?;
        mac.reply = Duration::from_millis(200);
        assert_eq!(mac.ask("1"), Err("App did not respond.".into()));
        assert_eq!(Mac::new(dir.join("absent")).ask("1"), Err(STOPPED.into()));
        fs::write(dir.join("helper"), "#!/bin/sh\nread line\n")?;
        assert_eq!(mac.ask("1"), Err(STOPPED.into()));
        fs::remove_dir_all(dir)?;
        Ok(())
    }
}
