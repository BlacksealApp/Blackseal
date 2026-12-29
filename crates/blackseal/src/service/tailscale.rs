use std::{
    path::{Path, PathBuf},
    process::Command,
    sync::Arc,
    time::Duration,
};

use serde_json::{Value, json};

use super::{Answer, Desk, fail, text};
use crate::{
    process::{Env, Environment, hide_window},
    text::trim,
    worktree::capture,
};

const STATUS_WAIT: Duration = Duration::from_secs(5);
const SEND_WAIT: Duration = Duration::from_secs(30);
const SERVE_WAIT: Duration = Duration::from_secs(15);
const MAX_DEVICE: usize = 253;
const NOT_INSTALLED: &str = "Tailscale is not installed on this computer.";

const fn fallback_paths() -> &'static [&'static str] {
    #[cfg(target_os = "macos")]
    {
        &["/Applications/Tailscale.app/Contents/MacOS/Tailscale"]
    }
    #[cfg(windows)]
    {
        &[r"C:\Program Files\Tailscale\tailscale.exe"]
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        &[]
    }
}

fn find_tailscale(env: &Environment) -> Option<PathBuf> {
    if let Some(found) = env.binary("tailscale") {
        return Some(found);
    }
    fallback_paths()
        .iter()
        .find(|path| Path::new(path).is_file())
        .map(PathBuf::from)
}

fn run_raw(exe: &Path, args: &[&str], env: &Env, timeout: Duration) -> Result<(bool, Vec<u8>, Vec<u8>), String> {
    let mut command = Command::new(exe);
    command.args(args).env_clear().envs(env);
    hide_window(&mut command);
    let output = capture(&mut command, Some(timeout))
        .map_err(|error| format!("Could not run tailscale: {error}"))?;
    Ok((output.status.success(), output.stdout, output.stderr))
}

fn run_checked(exe: &Path, args: &[&str], env: &Env, timeout: Duration) -> Result<Vec<u8>, String> {
    let mut command = Command::new(exe);
    command.args(args).env_clear().envs(env);
    hide_window(&mut command);
    let output = capture(&mut command, Some(timeout))
        .map_err(|error| format!("Could not run tailscale: {error}"))?;
    if let Some(problem) = output.problem("tailscale") {
        let stderr = trim(&String::from_utf8_lossy(&output.stderr)).to_owned();
        if !stderr.is_empty() {
            return Err(stderr);
        }
        return Err(problem);
    }
    Ok(output.stdout)
}

fn valid_device(raw: &str) -> Option<String> {
    let device = trim(raw);
    if device.is_empty()
        || device.len() > MAX_DEVICE
        || device.starts_with('-')
        || device.contains(':')
        || device.chars().any(|ch| ch.is_whitespace() || ch.is_control())
    {
        return None;
    }
    Some(device.to_owned())
}

fn empty_status(installed: bool, serve_url: &str, serve_port: Option<u16>, error: &str) -> Value {
    json!({
        "installed": installed,
        "connected": false,
        "dnsName": "",
        "ip": "",
        "devices": [],
        "serveUrl": serve_url,
        "servePort": serve_port,
        "error": error,
    })
}

fn pick_ip(node: Option<&Value>) -> String {
    let Some(ips) = node
        .and_then(|value| value.get("TailscaleIPs"))
        .and_then(Value::as_array)
    else {
        return String::new();
    };
    ips.iter()
        .filter_map(Value::as_str)
        .find(|ip| !ip.contains(':'))
        .or_else(|| ips.first().and_then(Value::as_str))
        .unwrap_or_default()
        .to_owned()
}

fn parse_tailscale_status(raw: &[u8], serve_url: &str, serve_port: Option<u16>) -> Value {
    let Ok(data) = serde_json::from_slice::<Value>(raw) else {
        return empty_status(true, serve_url, serve_port, "Could not read Tailscale status.");
    };
    let backend_state = text(&data, "BackendState");
    let connected = backend_state == "Running";
    let self_node = data.get("Self");
    let dns_name = self_node
        .map_or("", |node| text(node, "DNSName"))
        .trim_end_matches('.');
    let ip = pick_ip(self_node);
    let mut devices: Vec<Value> = data
        .get("Peer")
        .and_then(Value::as_object)
        .into_iter()
        .flat_map(serde_json::Map::values)
        .map(|peer| {
            let id = text(peer, "ID");
            let dns = text(peer, "DNSName").trim_end_matches('.');
            let host = text(peer, "HostName");
            let name = if !host.is_empty() {
                host
            } else if !dns.is_empty() {
                dns.split('.').next().unwrap_or(dns)
            } else {
                id
            };
            let os = text(peer, "OS");
            let online = peer.get("Online").and_then(Value::as_bool).unwrap_or(false);
            json!({
                "id": id,
                "name": name,
                "dns": dns,
                "os": os,
                "online": online,
            })
        })
        .collect();
    devices.sort_by(|left, right| {
        let left_online = left.get("online").and_then(Value::as_bool).unwrap_or(false);
        let right_online = right.get("online").and_then(Value::as_bool).unwrap_or(false);
        right_online
            .cmp(&left_online)
            .then_with(|| text(left, "name").to_ascii_lowercase().cmp(&text(right, "name").to_ascii_lowercase()))
    });
    let error = if connected {
        Value::Null
    } else if !backend_state.is_empty() {
        json!(format!("Tailscale is {backend_state}."))
    } else {
        json!("Tailscale is not connected.")
    };
    json!({
        "installed": true,
        "connected": connected,
        "dnsName": dns_name,
        "ip": ip,
        "devices": devices,
        "serveUrl": serve_url,
        "servePort": serve_port,
        "error": error,
    })
}

fn query_status(exe: &Path, env: &Env, serve_url: &str, serve_port: Option<u16>) -> Value {
    match run_raw(exe, &["status", "--json"], env, STATUS_WAIT) {
        Ok((ok, stdout, stderr)) => {
            if stdout.is_empty() {
                let message = trim(&String::from_utf8_lossy(&stderr)).to_owned();
                let error = if message.is_empty() {
                    "Tailscale is not connected."
                } else {
                    message.as_str()
                };
                empty_status(true, serve_url, serve_port, error)
            } else {
                let parsed = parse_tailscale_status(&stdout, serve_url, serve_port);
                if !ok && text(&parsed, "error") == "Could not read Tailscale status." {
                    let message = trim(&String::from_utf8_lossy(&stderr)).to_owned();
                    if !message.is_empty() {
                        return empty_status(true, serve_url, serve_port, &message);
                    }
                }
                parsed
            }
        }
        Err(error) => empty_status(true, serve_url, serve_port, &error),
    }
}

impl Desk {
    fn stored_serve(&self) -> (String, Option<u16>) {
        let url = self.setting("tailscaleServeUrl").to_owned();
        let port = self
            .store
            .state
            .get("tailscaleServePort")
            .and_then(Value::as_u64)
            .and_then(|value| u16::try_from(value).ok());
        (url, port)
    }

    pub(super) fn tailscale_status(&mut self, answer: Answer) {
        let (serve_url, serve_port) = self.stored_serve();
        let env = Arc::clone(&self.env);
        let cli_env = self.env.cli();
        self.work(
            move || {
                let Some(exe) = find_tailscale(&env) else {
                    return empty_status(false, &serve_url, serve_port, NOT_INSTALLED);
                };
                query_status(&exe, &cli_env, &serve_url, serve_port)
            },
            |desk, status| answer(desk, Ok(status)),
        );
    }

    pub(super) fn tailscale_send_file(&mut self, file: &str, device: &str, answer: Answer) {
        let file = trim(file);
        if file.is_empty() || file.starts_with('-') || !Path::new(file).is_file() {
            return answer(self, fail("Choose an existing file to send."));
        }
        let Some(device) = valid_device(device) else {
            return answer(self, fail("Choose a valid Tailscale device."));
        };
        let Some(exe) = find_tailscale(&self.env) else {
            return answer(self, fail(NOT_INSTALLED));
        };
        let file = file.to_owned();
        let cli_env = self.env.cli();
        self.work(
            move || {
                let target = format!("{device}:");
                run_checked(&exe, &["file", "cp", &file, &target], &cli_env, SEND_WAIT)?;
                Ok::<Value, String>(json!({
                    "sent": true,
                    "device": device,
                    "file": file,
                }))
            },
            |desk, result| answer(desk, result.map_err(Into::into)),
        );
    }

    pub(super) fn tailscale_serve_start(&mut self, port: u16, answer: Answer) {
        if port == 0 {
            return answer(self, fail("Choose a valid local port."));
        }
        let Some(exe) = find_tailscale(&self.env) else {
            return answer(self, fail(NOT_INSTALLED));
        };
        let cli_env = self.env.cli();
        self.work(
            move || {
                let target = format!("http://127.0.0.1:{port}");
                run_checked(&exe, &["serve", "--bg", &target], &cli_env, SERVE_WAIT)?;
                let status = query_status(&exe, &cli_env, "", Some(port));
                let dns = text(&status, "dnsName");
                let url = if dns.is_empty() {
                    String::new()
                } else {
                    format!("https://{dns}")
                };
                Ok::<(String, u16), String>((url, port))
            },
            |desk, result| match result {
                Ok((url, port)) => {
                    desk.store
                        .state
                        .insert("tailscaleServePort".into(), json!(port));
                    desk.store
                        .state
                        .insert("tailscaleServeUrl".into(), url.clone().into());
                    desk.save();
                    desk.sync();
                    answer(desk, Ok(json!({ "url": url, "port": port })));
                }
                Err(error) => answer(desk, fail(error)),
            },
        );
    }

    pub(super) fn tailscale_serve_stop(&mut self, answer: Answer) {
        let Some(exe) = find_tailscale(&self.env) else {
            self.store.state.shift_remove("tailscaleServePort");
            self.store.state.shift_remove("tailscaleServeUrl");
            self.save();
            self.sync();
            return answer(self, Ok(json!({ "running": false })));
        };
        let cli_env = self.env.cli();
        self.work(
            move || run_checked(&exe, &["serve", "--https=443", "off"], &cli_env, SERVE_WAIT),
            |desk, result| {
                desk.store.state.shift_remove("tailscaleServePort");
                desk.store.state.shift_remove("tailscaleServeUrl");
                desk.save();
                desk.sync();
                let body = match result {
                    Ok(_) => json!({ "running": false }),
                    Err(error) => json!({ "running": false, "error": error }),
                };
                answer(desk, Ok(body));
            },
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_tailscale_status_json_cleanly() {
        let sample = br#"{
            "BackendState": "Running",
            "Self": {
                "ID": "n1",
                "HostName": "studio",
                "DNSName": "studio.tailnet.ts.net.",
                "TailscaleIPs": ["fd7a:115c:a1e0::1", "100.64.0.10"],
                "OS": "macOS",
                "Online": true
            },
            "Peer": {
                "a": {
                    "ID": "n2",
                    "HostName": "desktop",
                    "DNSName": "desktop.tailnet.ts.net.",
                    "OS": "windows",
                    "Online": false
                },
                "b": {
                    "ID": "n3",
                    "HostName": "",
                    "DNSName": "phone.tailnet.ts.net.",
                    "OS": "iOS",
                    "Online": true
                }
            }
        }"#;
        let parsed = parse_tailscale_status(sample, "https://studio.tailnet.ts.net", Some(48196));
        assert_eq!(parsed.get("installed"), Some(&json!(true)));
        assert_eq!(parsed.get("connected"), Some(&json!(true)));
        assert_eq!(parsed.get("dnsName"), Some(&json!("studio.tailnet.ts.net")));
        assert_eq!(parsed.get("ip"), Some(&json!("100.64.0.10")));
        assert_eq!(
            parsed.get("serveUrl"),
            Some(&json!("https://studio.tailnet.ts.net"))
        );
        assert_eq!(parsed.get("servePort"), Some(&json!(48196)));
        assert_eq!(parsed.get("error"), Some(&Value::Null));
        let empty: &[Value] = &[];
        let devices = parsed
            .get("devices")
            .and_then(Value::as_array)
            .map_or(empty, Vec::as_slice);
        assert_eq!(devices.len(), 2);
        assert_eq!(devices.first().map(|d| text(d, "name")), Some("phone"));
        assert_eq!(devices.first().map(|d| text(d, "dns")), Some("phone.tailnet.ts.net"));
        assert_eq!(devices.get(1).map(|d| text(d, "name")), Some("desktop"));
    }

    #[test]
    fn validates_device_and_handles_invalid_status_json() {
        assert_eq!(valid_device("laptop.ts.net"), Some("laptop.ts.net".into()));
        assert_eq!(valid_device(""), None);
        assert_eq!(valid_device("-flag"), None);
        assert_eq!(valid_device("bad name"), None);
        assert_eq!(valid_device("bad:name"), None);
        assert_eq!(valid_device("bad\0name"), None);
        let invalid = parse_tailscale_status(b"not-json", "", None);
        assert_eq!(invalid.get("installed"), Some(&json!(true)));
        assert_eq!(invalid.get("connected"), Some(&json!(false)));
        assert!(invalid.get("error").is_some_and(Value::is_string));
    }
}
