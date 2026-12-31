use std::{
    env,
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::atomic::{AtomicU64, Ordering},
};

use serde_json::{Value, json};
use tauri::{AppHandle, Url};
use tauri_plugin_updater::{Updater, UpdaterExt};

const FOLDERS: [&str; 4] = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];
const RELEASES_LATEST: &str = "https://api.github.com/repos/BlacksealApp/Blackseal/releases/latest";
const RELEASES_LIST: &str = "https://api.github.com/repos/BlacksealApp/Blackseal/releases?per_page=1";
const RELEASES_PAGE: &str = "https://github.com/BlacksealApp/Blackseal/releases";
const UPDATER_ENDPOINT: &str =
    "https://github.com/BlacksealApp/Blackseal/releases/latest/download/latest.json";

pub fn config_pubkey(config: &tauri::Config) -> Option<String> {
    if let Some(key) = option_env!("BLACKSEAL_UPDATER_PUBKEY") {
        let trimmed = key.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_owned());
        }
    }
    config
        .plugins
        .0
        .get("updater")
        .and_then(|value| value.get("pubkey"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|key| !key.is_empty())
        .map(ToOwned::to_owned)
}

pub fn updater_pubkey(app: &AppHandle) -> Option<String> {
    config_pubkey(app.config())
}

fn updater_endpoints(app: &AppHandle) -> Result<Vec<Url>, String> {
    let configured: Vec<String> = app
        .config()
        .plugins
        .0
        .get("updater")
        .and_then(|value| value.get("endpoints"))
        .and_then(Value::as_array)
        .map_or_default(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|item| !item.is_empty())
                .map(ToOwned::to_owned)
                .collect()
        });
    let list = if configured.is_empty() {
        vec![UPDATER_ENDPOINT.to_owned()]
    } else {
        configured
    };
    list.into_iter()
        .map(|raw| Url::parse(&raw).map_err(|error| error.to_string()))
        .collect()
}

fn build_updater(app: &AppHandle, pubkey: &str) -> Result<Updater, String> {
    let endpoints = updater_endpoints(app)?;
    app.updater_builder()
        .pubkey(pubkey)
        .endpoints(endpoints)
        .map_err(|error| error.to_string())?
        .build()
        .map_err(|error| error.to_string())
}

pub fn check_updater(app: &AppHandle, current: &str) -> Value {
    let Ok(updater) = build_updater(app, updater_pubkey(app).as_deref().unwrap_or_default()) else {
        return check_latest_release(current);
    };
    match tauri::async_runtime::block_on(updater.check()) {
        Ok(Some(update)) => {
            let tag = if update.version.starts_with(['v', 'V']) {
                update.version.clone()
            } else {
                format!("v{}", update.version)
            };
            json!({
                "current": current,
                "latest": tag,
                "available": true,
                "canInstall": true,
                "body": update.body.unwrap_or_default(),
                "url": format!("{RELEASES_PAGE}/tag/{tag}"),
                "assetName": "",
                "assetUrl": "",
                "prerelease": update.version.contains('-'),
                "checked": true,
            })
        }
        Ok(None) => json!({
            "current": current,
            "latest": current,
            "available": false,
            "canInstall": true,
            "url": RELEASES_PAGE,
            "assetName": "",
            "assetUrl": "",
            "prerelease": false,
            "checked": true,
        }),
        Err(_) => check_latest_release(current),
    }
}

pub fn install_updater(
    app: &AppHandle,
    pubkey: &str,
    emit: impl Fn(&str, &str),
    shutdown: impl FnOnce(),
) -> Result<(), String> {
    let updater = build_updater(app, pubkey)?;
    let Some(update) = tauri::async_runtime::block_on(updater.check())
        .map_err(|error| format!("Could not check for updates: {error}"))?
    else {
        return Err("Blackseal is already up to date.".into());
    };
    emit(
        "updater",
        &json!({ "phase": "downloading", "downloaded": 0, "total": Value::Null, "percent": 0 })
            .to_string(),
    );
    let received = AtomicU64::new(0);
    let last_pct = AtomicU64::new(u64::MAX);
    let bytes = tauri::async_runtime::block_on(update.download(
        |chunk, total| {
            let added = u64::try_from(chunk).unwrap_or(0);
            let done = received.fetch_add(added, Ordering::Relaxed).saturating_add(added);
            let pct = total
                .filter(|size| *size > 0)
                .and_then(|size| done.saturating_mul(100).checked_div(size))
                .map(|value| value.min(100));
            let mark = pct.unwrap_or(done / 262_144);
            if last_pct.swap(mark, Ordering::Relaxed) != mark {
                emit(
                    "updater",
                    &json!({
                        "phase": "downloading",
                        "downloaded": done,
                        "total": total,
                        "percent": pct,
                    })
                    .to_string(),
                );
            }
        },
        || {
            emit("updater", &json!({ "phase": "verifying" }).to_string());
        },
    ))
    .map_err(|error| format!("Update download or signature check failed: {error}"))?;
    emit("updater", &json!({ "phase": "installing" }).to_string());
    shutdown();
    update
        .install(bytes)
        .map_err(|error| format!("Could not install update: {error}"))?;
    emit("updater", &json!({ "phase": "restarting" }).to_string());
    Ok(())
}

fn parse_semver(raw: &str) -> Option<(u64, u64, u64)> {
    let trimmed = raw.trim().trim_start_matches(['v', 'V']);
    let core = trimmed.split(['-', '+']).next().unwrap_or(trimmed);
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    let patch = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    Some((major, minor, patch))
}

pub fn newer_version(current: &str, latest: &str) -> bool {
    match (parse_semver(current), parse_semver(latest)) {
        (Some(cur), Some(lat)) => lat > cur,
        _ => false,
    }
}

fn pick_asset(release: &Value) -> (String, String) {
    let assets = release
        .get("assets")
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice);
    let preferred: &[&str] = if cfg!(target_os = "windows") {
        &["-setup.exe", ".msi", ".exe"]
    } else {
        &[".dmg", ".zip"]
    };
    for suffix in preferred {
        for asset in assets {
            let name = asset
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let url = asset
                .get("browser_download_url")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if name.to_ascii_lowercase().ends_with(suffix) && !url.is_empty() {
                return (name.to_owned(), url.to_owned());
            }
        }
    }
    (String::new(), String::new())
}

fn curl_json(url: &str, current: &str) -> Option<Value> {
    let mut command = Command::new("curl");
    command.args([
        "-fsSL",
        "--max-time",
        "6",
        "-H",
        "Accept: application/vnd.github+json",
        "-H",
        &format!("User-Agent: Blackseal/{current}"),
        url,
    ]);
    #[cfg(target_os = "windows")]
    std::os::windows::process::CommandExt::creation_flags(&mut command, 0x0800_0000);
    let output = command.output().ok()?;
    if !output.status.success() {
        return None;
    }
    serde_json::from_slice(&output.stdout).ok()
}

pub fn parse_release(current: &str, release: &Value) -> Value {
    let tag = release
        .get("tag_name")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let url = release
        .get("html_url")
        .and_then(Value::as_str)
        .unwrap_or(RELEASES_PAGE);
    let prerelease = release.get("prerelease") == Some(&Value::Bool(true));
    let (asset_name, asset_url) = pick_asset(release);
    let available = !tag.is_empty() && newer_version(current, tag);
    json!({
        "current": current,
        "latest": tag,
        "available": available,
        "url": url,
        "assetName": asset_name,
        "assetUrl": asset_url,
        "prerelease": prerelease,
        "checked": true,
    })
}

pub fn check_latest_release(current: &str) -> Value {
    let release = curl_json(RELEASES_LATEST, current).or_else(|| {
        curl_json(RELEASES_LIST, current)
            .and_then(|list| list.as_array().and_then(|items| items.first()).cloned())
    });
    match release {
        Some(release) if release.is_object() => parse_release(current, &release),
        _ => json!({
            "current": current,
            "latest": "",
            "available": false,
            "url": RELEASES_PAGE,
            "assetName": "",
            "assetUrl": "",
            "prerelease": false,
            "checked": true,
            "error": "No public GitHub release reachable right now.",
        }),
    }
}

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
    #[cfg(unix)]
    use std::process::Command;

    #[cfg(unix)]
    use super::{Said, run};

    #[cfg(unix)]
    fn shell(script: &str) -> Command {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", script]);
        command
    }

    #[test]
    fn compares_semver_and_selects_release_assets() {
        use super::{newer_version, parse_release};
        use serde_json::json;
        assert!(newer_version("0.5.0", "v0.5.1"));
        assert!(newer_version("0.5.0", "v0.6.0-beta"));
        assert!(!newer_version("0.5.0", "v0.5.0-beta"));
        assert!(!newer_version("0.5.2", "v0.5.1"));
        let sample = json!({
            "tag_name": "v0.5.1",
            "html_url": "https://github.com/BlacksealApp/Blackseal/releases/tag/v0.5.1",
            "prerelease": false,
            "assets": [
                { "name": "Blackseal-arm64.dmg", "browser_download_url": "https://example.test/Blackseal.dmg" },
                { "name": "Blackseal_0.5.1_x64-setup.exe", "browser_download_url": "https://example.test/Blackseal-setup.exe" }
            ]
        });
        let parsed = parse_release("0.5.0", &sample);
        assert_eq!(parsed.get("available"), Some(&json!(true)));
        assert_eq!(parsed.get("latest"), Some(&json!("v0.5.1")));
        assert_eq!(
            parsed.get("assetName"),
            Some(&json!(if cfg!(target_os = "windows") {
                "Blackseal_0.5.1_x64-setup.exe"
            } else {
                "Blackseal-arm64.dmg"
            }))
        );
    }

    #[cfg(unix)]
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
    fn updater_plugin_stays_off_without_a_public_key() {
        use super::config_pubkey;
        use serde_json::json;
        let mut config = tauri::Config::default();
        assert_eq!(config_pubkey(&config), None);
        let raw_overlay: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.updater.conf.json")).unwrap_or_default();
        if let Some(updater) = raw_overlay.get("plugins").and_then(|p| p.get("updater")) {
            config.plugins.0.insert("updater".to_owned(), updater.clone());
            assert_eq!(config_pubkey(&config), None);
        }
        config
            .plugins
            .0
            .insert("updater".to_owned(), json!({ "pubkey": "   " }));
        assert_eq!(config_pubkey(&config), None);
        config
            .plugins
            .0
            .insert("updater".to_owned(), json!({ "pubkey": "abc123" }));
        assert_eq!(config_pubkey(&config), Some("abc123".to_owned()));
    }

    #[cfg(unix)]
    #[test]
    fn a_failed_update_says_why() {
        let quiet = |script| run(shell(script), |_| None);
        assert_eq!(quiet("echo no git >&2; exit 1"), Err("no git".into()));
        assert_eq!(quiet("exit 3"), Err("The update stopped early.".into()));
        assert!(run(Command::new("/nonexistent/node"), |_| None).is_err());
    }
}
