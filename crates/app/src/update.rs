use std::{
    env,
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

use serde_json::Value;

const FOLDERS: [&str; 4] = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];

pub enum Said {
    Show(Value),
    Ask(Value),
    Quit,
}

pub fn script(source: &Path) -> Option<PathBuf> {
    let script = source.join("scripts/update-app.cjs");
    (source.join(".git").exists() && script.is_file()).then_some(script)
}

pub fn node() -> Option<PathBuf> {
    let home = env::home_dir().unwrap_or_default();
    let path = env::var_os("PATH").unwrap_or_default();
    FOLDERS
        .iter()
        .map(PathBuf::from)
        .chain([home.join(".local/bin"), home.join(".npm-global/bin")])
        .chain(env::split_paths(&path))
        .map(|folder| folder.join("node"))
        .find(|file| file.is_file())
}

pub fn run(
    mut command: Command,
    mut heard: impl FnMut(Said) -> Option<usize>,
) -> Result<(), String> {
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| error.to_string())?;
    let (Some(mut input), Some(output), Some(mut errors)) =
        (child.stdin.take(), child.stdout.take(), child.stderr.take())
    else {
        return Err("The update did not start.".into());
    };
    let problems = std::thread::spawn(move || {
        let mut text = String::new();
        errors.read_to_string(&mut text).ok();
        text
    });
    for line in BufReader::new(output).lines().map_while(Result::ok) {
        let Ok(Value::Object(mut said)) = serde_json::from_str(&line) else {
            continue;
        };
        let said = if let Some(ask) = said.remove("ask") {
            Said::Ask(ask)
        } else if let Some(show) = said.remove("show") {
            Said::Show(show)
        } else if said.contains_key("quit") {
            Said::Quit
        } else {
            continue;
        };
        if let Some(answer) = heard(said) {
            writeln!(input, "{answer}").map_err(|error| error.to_string())?;
        }
    }
    let status = child.wait().map_err(|error| error.to_string())?;
    let text = problems.join().unwrap_or_default();
    if status.success() {
        return Ok(());
    }
    Err(match text.trim() {
        "" => "The update stopped early.".into(),
        text => text.into(),
    })
}

#[cfg(test)]
mod tests {
    use std::process::Command;

    use super::{Said, run};

    fn shell(script: &str) -> Command {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", script]);
        command
    }

    #[test]
    fn questions_are_answered_and_steps_are_shown_in_order() {
        let script = r#"echo '{"show":{"step":"Checking"}}'; echo noise; echo '{"ask":{"message":"Go?"}}'
read answer; echo "{\"show\":{\"step\":\"$answer\"}}"; echo '{"show":null}'; echo '{"quit":true}'"#;
        let mut seen = Vec::new();
        let done = run(shell(script), |said| {
            let (text, answer) = match said {
                Said::Show(step) => (step.to_string(), None),
                Said::Ask(ask) => (ask.to_string(), Some(1)),
                Said::Quit => ("quit".to_owned(), None),
            };
            seen.push(text);
            answer
        });
        assert_eq!(done, Ok(()));
        assert_eq!(
            seen,
            [
                r#"{"step":"Checking"}"#,
                r#"{"message":"Go?"}"#,
                r#"{"step":"1"}"#,
                "null",
                "quit"
            ]
        );
    }

    #[test]
    fn a_failed_update_says_why() {
        let quiet = |script| run(shell(script), |_| None);
        assert_eq!(quiet("echo no git >&2; exit 1"), Err("no git".into()));
        assert_eq!(quiet("exit 3"), Err("The update stopped early.".into()));
        assert!(run(Command::new("/nonexistent/node"), |_| None).is_err());
    }
}
