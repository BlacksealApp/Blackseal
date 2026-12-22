use std::{
    collections::BTreeSet,
    fs::{self, OpenOptions},
    io::Write,
    os::unix::fs::{DirBuilderExt, OpenOptionsExt},
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};

use serde_json::Value;

use crate::{
    process::Env,
    workspace::{display, normalize},
    worktree::capture,
};

const ASK: Duration = Duration::from_secs(8);
const STOP: Duration = Duration::from_secs(15);

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Owner {
    pub id: String,
    pub busy: bool,
    pub cwd: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Held {
    Unknown,
    Free,
    By(Owner),
}

fn is_session(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(at, byte)| {
            if matches!(at, 8 | 13 | 18 | 23) {
                byte == b'-'
            } else {
                byte.is_ascii_hexdigit()
            }
        })
}

fn is_job(id: &str) -> bool {
    (6..=64).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_hexdigit())
}

#[must_use]
pub fn owner(exe: Option<&Path>, session: &str, env: &Env) -> Held {
    if !is_session(session) {
        return Held::Free;
    }
    let Some(exe) = exe else {
        return Held::Unknown;
    };
    let mut command = Command::new(exe);
    command.args(["agents", "--json"]).env_clear().envs(env);
    match capture(&mut command, Some(ASK)) {
        Ok(output) if output.problem("claude agents").is_none() => {
            owner_in(&String::from_utf8_lossy(&output.stdout), session)
        }
        _ => Held::Unknown,
    }
}

#[must_use]
pub fn owner_in(json: &str, session: &str) -> Held {
    let Ok(Value::Array(list)) = serde_json::from_str(json) else {
        return Held::Unknown;
    };
    let text = |job: &Value, key| job.get(key).and_then(Value::as_str).map(str::to_owned);
    list.iter()
        .filter(|job| {
            text(job, "kind").as_deref() == Some("background")
                && text(job, "sessionId").as_deref() == Some(session)
        })
        .find_map(|job| {
            Some(Owner {
                id: text(job, "id").filter(|id| is_job(id))?,
                busy: text(job, "status").as_deref() == Some("busy"),
                cwd: text(job, "cwd"),
            })
        })
        .map_or(Held::Free, Held::By)
}

#[must_use]
pub fn stop(exe: Option<&Path>, id: &str, env: &Env) -> bool {
    let Some(exe) = exe.filter(|_| is_job(id)) else {
        return false;
    };
    let mut command = Command::new(exe);
    command.args(["stop", id]).env_clear().envs(env);
    capture(&mut command, Some(STOP)).is_ok_and(|output| output.problem("claude stop").is_none())
}

#[must_use]
pub fn launch_paths(jobs: &Path) -> BTreeSet<String> {
    let mut found = BTreeSet::new();
    let Ok(folders) = fs::read_dir(jobs) else {
        return found;
    };
    for folder in folders.flatten() {
        let Some(Value::Array(flags)) = fs::read(folder.path().join("state.json"))
            .ok()
            .and_then(|json| serde_json::from_slice::<Value>(&json).ok())
            .and_then(|state| state.get("respawnFlags").cloned())
        else {
            continue;
        };
        for (flag, value) in flags.iter().zip(flags.iter().skip(1)) {
            if matches!(flag.as_str(), Some("--settings" | "--mcp-config"))
                && let Some(path) = value.as_str()
            {
                found.insert(display(&normalize(Path::new(path))));
            }
        }
    }
    found
}

fn real(path: &Path) -> Option<PathBuf> {
    path.ancestors().find_map(|parent| {
        let rest = path.strip_prefix(parent).ok()?;
        Some(fs::canonicalize(parent).ok()?.join(rest))
    })
}

fn bring_back(path: &Path, target: &Path) -> bool {
    if fs::symlink_metadata(path).is_ok() {
        return false;
    }
    let Some(parent) = target.parent() else {
        return false;
    };
    let settings = path.to_string_lossy().ends_with(".settings.json");
    let empty: &[u8] = if settings {
        b"{}"
    } else {
        br#"{"mcpServers":{}}"#
    };
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(parent)
        .and_then(|()| {
            OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(target)
        })
        .and_then(|mut file| file.write_all(empty))
        .is_ok()
}

pub fn restore<'a>(paths: impl IntoIterator<Item = &'a str>, roots: &[PathBuf]) -> Vec<String> {
    let roots: Vec<PathBuf> = roots
        .iter()
        .filter_map(|root| real(&normalize(root)))
        .collect();
    paths
        .into_iter()
        .map(|path| normalize(Path::new(path)))
        .filter(|path| path.is_absolute())
        .filter(|path| {
            real(path).is_some_and(|target| {
                roots
                    .iter()
                    .any(|root| target != *root && target.starts_with(root))
                    && bring_back(path, &target)
            })
        })
        .map(|path| display(&path))
        .collect()
}

#[cfg(test)]
mod tests {
    use std::os::unix::fs::{PermissionsExt, symlink};

    use serde_json::json;

    use super::*;
    use crate::testing::{Folder, Outcome};

    const ID: &str = "49af0281-5065-4d01-856f-547f818b5f79";

    fn held(busy: bool) -> Held {
        Held::By(Owner {
            id: "49af0281".into(),
            busy,
            cwd: None,
        })
    }

    #[test]
    fn a_background_conversation_is_found_by_its_session_id() {
        let list = json!([
            { "kind": "interactive", "sessionId": ID, "pid": 1 },
            { "kind": "background", "id": "49af0281", "sessionId": ID, "status": "busy" },
            { "kind": "background", "id": "aaaa1111", "sessionId": "other" },
        ])
        .to_string();
        assert_eq!(owner_in(&list, ID), held(true));
        assert_eq!(
            owner_in(&list, "0dc9e4d3-d166-4c91-a7fe-9d29cd4b1a29"),
            Held::Free
        );
        assert_eq!(owner_in("not json", ID), Held::Unknown);
        let unsafe_id = json!([{ "kind": "background", "id": "../x", "sessionId": ID }]);
        assert_eq!(owner_in(&unsafe_id.to_string(), ID), Held::Free);
    }

    #[test]
    fn a_failed_question_is_not_the_same_as_a_free_conversation() -> Outcome {
        let folder = Folder::new()?;
        let make = |name: &str, body: &str| -> std::io::Result<PathBuf> {
            let file = folder.file(name);
            fs::write(&file, format!("#!/bin/sh\n{body}\n"))?;
            fs::set_permissions(&file, PermissionsExt::from_mode(0o755))?;
            Ok(file)
        };
        let env = Env::new();
        let broken = make("broken", "exit 1")?;
        let empty = make("empty", "echo '[]'")?;
        let found = make(
            "found",
            &format!(
                "echo '[{{\"kind\":\"background\",\"id\":\"49af0281\",\"sessionId\":\"{ID}\",\"status\":\"idle\"}}]'"
            ),
        )?;
        assert_eq!(owner(Some(&broken), ID, &env), Held::Unknown);
        assert_eq!(owner(None, ID, &env), Held::Unknown);
        assert_eq!(owner(Some(&empty), ID, &env), Held::Free);
        assert_eq!(owner(Some(&empty), "not-a-session", &env), Held::Free);
        assert_eq!(owner(Some(&found), ID, &env), held(false));
        assert!(stop(Some(&empty), "49af0281", &env));
        assert!(!stop(Some(&empty), "../x", &env) && !stop(Some(&broken), "49af0281", &env));
        Ok(())
    }

    #[test]
    fn launch_files_come_back_only_inside_the_real_folders() -> Outcome {
        let folder = Folder::new()?;
        let (launch, gone, outside) = (
            folder.file("launch"),
            folder.file("gone"),
            folder.file("outside"),
        );
        fs::create_dir(&launch)?;
        fs::create_dir(&outside)?;
        symlink(&outside, launch.join("link"))?;
        fs::write(launch.join("keep.json"), "kept")?;
        let job = folder.file("jobs/49af0281");
        fs::create_dir_all(&job)?;
        fs::create_dir_all(folder.file("jobs/broken"))?;
        fs::write(folder.file("jobs/broken/state.json"), "{")?;
        let flags = [
            "--settings".to_owned(),
            display(&gone.join("a.settings.json")),
            "--mcp-config".to_owned(),
            display(&launch.join("sub/../a.json")),
            "--mcp-config".to_owned(),
            display(&launch.join("keep.json")),
            "--settings".to_owned(),
            display(&launch.join("link/b.json")),
            "--settings".to_owned(),
            display(&folder.file("launch-evil/c.json")),
            "--mcp-config".to_owned(),
        ];
        fs::write(
            job.join("state.json"),
            json!({ "respawnFlags": flags }).to_string(),
        )?;
        let paths = launch_paths(&folder.file("jobs"));
        assert_eq!(paths.len(), 5);
        let restored = restore(
            paths.iter().map(String::as_str),
            &[launch.clone(), gone.clone()],
        );
        assert_eq!(
            restored,
            [
                display(&gone.join("a.settings.json")),
                display(&launch.join("a.json"))
            ]
        );
        assert_eq!(fs::read_to_string(gone.join("a.settings.json"))?, "{}");
        assert_eq!(
            fs::read_to_string(launch.join("a.json"))?,
            r#"{"mcpServers":{}}"#
        );
        assert_eq!(fs::read_to_string(launch.join("keep.json"))?, "kept");
        assert_eq!(fs::read_dir(&outside)?.count(), 0);
        assert!(!folder.file("launch-evil").exists());
        assert!(launch_paths(&folder.file("missing")).is_empty());
        Ok(())
    }
}
