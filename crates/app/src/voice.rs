use std::{
    io::{BufRead, BufReader, Write},
    path::PathBuf,
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
        mpsc::{self, RecvTimeoutError},
    },
    thread,
    time::{Duration, Instant},
};

use serde_json::{Value, json};

use crate::client::lock;

const LONGEST: Duration = Duration::from_secs(90);
const UNAVAILABLE: &str = "Dictation unavailable. Check microphone and speech permissions.";
#[cfg(target_os = "windows")]
const WINDOWS_DICTATION: &str = r"
$ErrorActionPreference = 'Stop'
function Say($k, $t) {
  $o = @{ kind = $k; text = [string]$t } | ConvertTo-Json -Compress
  [Console]::Out.WriteLine($o)
  [Console]::Out.Flush()
}
try {
  Add-Type -AssemblyName System.Speech
  $rec = New-Object System.Speech.Recognition.SpeechRecognitionEngine
  $rec.SetInputToDefaultAudioDevice()
  $rec.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))
  $script:parts = New-Object System.Collections.Generic.List[string]
  $script:done = $false
  $rec.add_SpeechHypothesized({
    param($s, $e)
    $all = (@($script:parts) + $e.Result.Text) -join ' '
    Say 'partial' $all.Trim()
  })
  $rec.add_SpeechRecognized({
    param($s, $e)
    if ($e.Result -and $e.Result.Text) {
      $script:parts.Add($e.Result.Text) | Out-Null
      Say 'partial' (($script:parts -join ' ').Trim())
    }
  })
  $rec.add_RecognizeCompleted({
    param($s, $e)
    $script:done = $true
  })
  Say 'listening' ''
  $rec.RecognizeAsync([System.Speech.Recognition.RecognizeMode]::Multiple)
  while (-not $script:done) {
    if ([Console]::In.Peek() -ge 0) {
      $line = [Console]::In.ReadLine()
      if ($line -eq 'stop') {
        $rec.RecognizeAsyncStop()
        Start-Sleep -Milliseconds 350
        break
      }
    }
    Start-Sleep -Milliseconds 60
  }
  $rec.Dispose()
  Say 'final' (($script:parts -join ' ').Trim())
} catch {
  Say 'error' $_.Exception.Message
}
";

struct Live {
    id: String,
    serial: u64,
    child: Child,
    input: ChildStdin,
}

pub struct Voice {
    #[cfg_attr(target_os = "windows", expect(dead_code))]
    helper: PathBuf,
    say: Box<dyn Fn(&Value) + Send + Sync>,
    live: Mutex<Option<Live>>,
    serial: AtomicU64,
}

fn heard(line: &str) -> Option<(String, String)> {
    let line: Value = serde_json::from_str(line).ok()?;
    let part = |name| line.get(name).and_then(Value::as_str).map(str::to_owned);
    Some((part("kind")?, part("text")?))
}

impl Voice {
    pub fn new(helper: PathBuf, say: impl Fn(&Value) + Send + Sync + 'static) -> Arc<Self> {
        Arc::new(Self {
            helper,
            say: Box::new(say),
            live: Mutex::new(None),
            serial: AtomicU64::new(1),
        })
    }

    fn take(&self, wanted: impl FnOnce(&Live) -> bool) -> Option<String> {
        let mut live = lock(&self.live).take_if(|live| wanted(live))?;
        live.child.kill().ok();
        live.child.wait().ok();
        Some(live.id)
    }

    pub fn cancel(&self, id: Option<&str>) {
        if let Some(id) = self.take(|live| id.is_none_or(|id| id == live.id)) {
            (self.say)(&json!({ "id": id, "kind": "cancel" }));
        }
    }

    pub fn stop(&self, id: &str) {
        if let Some(live) = lock(&self.live).as_mut().filter(|live| live.id == id) {
            live.input.write_all(b"stop\n").ok();
        }
    }

    pub fn start(self: &Arc<Self>, id: &str) -> Result<(), String> {
        let named = |c: char| c.is_ascii_alphanumeric() || c == '_' || c == '-';
        if id.is_empty() || id.len() > 64 || !id.chars().all(named) {
            return Err("Choose an agent.".into());
        }
        self.cancel(None);
        let mut command = {
            #[cfg(target_os = "windows")]
            {
                let mut cmd = Command::new("powershell.exe");
                cmd.args(["-NoProfile", "-NonInteractive", "-Command", WINDOWS_DICTATION]);
                std::os::windows::process::CommandExt::creation_flags(&mut cmd, 0x0800_0000);
                cmd
            }
            #[cfg(not(target_os = "windows"))]
            {
                Command::new(&self.helper)
            }
        };
        let started = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .ok()
            .and_then(|mut child| Some((child.stdin.take()?, child.stdout.take()?, child)));
        let Some((input, output, child)) = started else {
            (self.say)(&json!({ "id": id, "kind": "error", "text": UNAVAILABLE }));
            return Ok(());
        };
        let serial = self.serial.fetch_add(1, Ordering::Relaxed);
        let id = id.to_owned();
        let replaced = lock(&self.live).replace(Live {
            id: id.clone(),
            serial,
            child,
            input,
        });
        if let Some(mut old) = replaced {
            old.child.kill().ok();
            old.child.wait().ok();
        }
        let (send, lines) = mpsc::channel();
        thread::spawn(move || {
            for line in BufReader::new(output).lines().map_while(Result::ok) {
                if send.send(line).is_err() {
                    break;
                }
            }
        });
        let voice = Arc::clone(self);
        thread::spawn(move || voice.follow(&id, serial, &lines));
        Ok(())
    }

    fn follow(&self, id: &str, serial: u64, lines: &mpsc::Receiver<String>) {
        let until = Instant::now() + LONGEST;
        let (kind, text) = loop {
            match lines.recv_timeout(until.saturating_duration_since(Instant::now())) {
                Ok(line) => match heard(&line) {
                    Some((kind, text)) if matches!(kind.as_str(), "partial" | "listening") => {
                        let current = lock(&self.live)
                            .as_ref()
                            .is_some_and(|live| live.serial == serial);
                        if current {
                            (self.say)(&json!({ "id": id, "kind": kind, "text": text }));
                        }
                    }
                    Some((kind, text)) if matches!(kind.as_str(), "final" | "error") => {
                        break (kind, text);
                    }
                    _ => {}
                },
                Err(RecvTimeoutError::Timeout) => {
                    break ("error".into(), "Dictation timed out.".into());
                }
                Err(RecvTimeoutError::Disconnected) => break ("error".into(), UNAVAILABLE.into()),
            }
        };
        if self.take(|live| live.serial == serial).is_some() {
            (self.say)(&json!({ "id": id, "kind": kind, "text": text }));
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use std::{error::Error, fs, os::unix::fs::PermissionsExt};

    use super::*;

    type Outcome = Result<(), Box<dyn Error>>;

    fn fake(name: &str, script: &str) -> Result<(PathBuf, PathBuf), Box<dyn Error>> {
        let dir = std::env::temp_dir().join(format!("bs-voice-{name}-{}", std::process::id()));
        fs::create_dir_all(&dir)?;
        let file = dir.join("helper");
        fs::write(&file, format!("#!/bin/sh\n{script}\n"))?;
        fs::set_permissions(&file, fs::Permissions::from_mode(0o755))?;
        Ok((dir, file))
    }

    fn voice(helper: PathBuf) -> (Arc<Voice>, mpsc::Receiver<Value>) {
        let (send, said) = mpsc::channel();
        let voice = Voice::new(helper, move |value| {
            send.send(value.clone()).ok();
        });
        (voice, said)
    }

    #[test]
    fn a_dictation_reports_its_words_and_ends_once() -> Outcome {
        let script = r#"echo '{"kind":"listening","text":""}'; read line; echo "{\"kind\":\"final\",\"text\":\"$line\"}""#;
        let (dir, helper) = fake("words", script)?;
        let (voice, said) = voice(helper);
        assert!(voice.start("not an id").is_err());
        voice.start("a1")?;
        let wait = Duration::from_secs(10);
        let kind = json!({ "id": "a1", "kind": "listening", "text": "" });
        assert_eq!(said.recv_timeout(wait)?, kind);
        voice.stop("other");
        voice.stop("a1");
        let last = json!({ "id": "a1", "kind": "final", "text": "stop" });
        assert_eq!(said.recv_timeout(wait)?, last);
        voice.cancel(None);
        assert!(said.recv_timeout(Duration::from_millis(200)).is_err());
        fs::remove_dir_all(dir)?;
        Ok(())
    }

    #[test]
    fn a_new_dictation_cancels_the_old_one() -> Outcome {
        let (dir, helper) = fake("cancel", "exec sleep 30")?;
        let (voice, said) = voice(helper);
        voice.start("a")?;
        voice.start("b")?;
        let wait = Duration::from_secs(10);
        assert_eq!(
            said.recv_timeout(wait)?,
            json!({ "id": "a", "kind": "cancel" })
        );
        voice.cancel(Some("a"));
        voice.cancel(Some("b"));
        assert_eq!(
            said.recv_timeout(wait)?,
            json!({ "id": "b", "kind": "cancel" })
        );
        assert!(said.recv_timeout(Duration::from_millis(200)).is_err());
        fs::remove_dir_all(dir)?;
        Ok(())
    }

    #[test]
    fn a_missing_or_silent_helper_says_why() -> Outcome {
        let (dir, helper) = fake("silent", "exit 0")?;
        for helper in [helper, dir.join("absent")] {
            let (voice, said) = voice(helper);
            voice.start("a")?;
            let error = json!({ "id": "a", "kind": "error", "text": UNAVAILABLE });
            assert_eq!(said.recv_timeout(Duration::from_secs(10))?, error);
        }
        fs::remove_dir_all(dir)?;
        Ok(())
    }
}
