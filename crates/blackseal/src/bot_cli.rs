use std::{
    env, fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::ExitCode,
};

use serde_json::{Value, json};

use crate::ipc::LocalStream;

fn default_data_dir() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        Some(env::home_dir()?.join("Library/Application Support/Blackseal"))
    }
    #[cfg(windows)]
    {
        env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .or_else(|| env::home_dir().map(|h| h.join("AppData/Local")))
            .map(|dir| dir.join("Blackseal"))
    }
    #[cfg(all(not(target_os = "macos"), not(windows)))]
    {
        env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .or_else(|| env::home_dir().map(|h| h.join(".local/share")))
            .map(|dir| dir.join("Blackseal"))
    }
}

fn send(socket: &Path, token: &str, bot: &Value) -> Result<String, String> {
    let mut stream =
        LocalStream::connect(socket).map_err(|err| format!("Could not connect to Blackseal: {err}"))?;
    let payload = json!({ "token": token, "bot": bot }).to_string() + "\n";
    stream
        .write_all(payload.as_bytes())
        .map_err(|err| format!("Could not send request: {err}"))?;
    let mut out = String::new();
    stream
        .read_to_string(&mut out)
        .map_err(|err| format!("Could not read reply: {err}"))?;
    if out.is_empty() {
        return Err("Blackseal returned an empty response.".to_owned());
    }
    Ok(out)
}

fn execute(args: Vec<String>) -> Result<String, String> {
    let mut token = env::var("BLACKSEAL_BOT_TOKEN").unwrap_or_default();
    let mut data = default_data_dir();
    let mut rest = Vec::new();
    let mut iter = args.into_iter();
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--token" => token = iter.next().ok_or("Missing value for --token.")?,
            "--data" => data = Some(PathBuf::from(iter.next().ok_or("Missing value for --data.")?)),
            _ => rest.push(arg),
        }
    }
    if token.is_empty() {
        return Err("Pass --token bsb_... or set BLACKSEAL_BOT_TOKEN.".to_owned());
    }
    let data = data.ok_or("Could not find Blackseal data folder. Pass --data <path>.")?;
    let info_text = fs::read_to_string(data.join("daemon.json"))
        .map_err(|_| "Blackseal is not running (daemon.json not found).".to_owned())?;
    let info: Value =
        serde_json::from_str(&info_text).map_err(|_| "Invalid daemon.json.".to_owned())?;
    let socket = info
        .get("botSocket")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or("Update and restart Blackseal to enable the local bot bridge.")?;
    let cmd = rest.first().map_or_default(String::as_str);
    let bot = match cmd {
        "me" => json!({ "op": "me" }),
        "health" => json!({ "op": "health" }),
        "inbox" => json!({ "op": "inbox", "all": rest.iter().any(|a| a == "--all") }),
        "ack" => {
            let id = rest.get(1).ok_or("Usage: blackseal bot ack <mail-id>")?;
            json!({ "op": "ack", "id": id })
        }
        "reply" => {
            let id = rest
                .get(1)
                .ok_or("Usage: blackseal bot reply <mail-id> <message>")?;
            let body = rest
                .get(2..)
                .filter(|parts| !parts.is_empty())
                .ok_or("Usage: blackseal bot reply <mail-id> <message>")?
                .join(" ");
            json!({ "op": "reply", "replyTo": id, "body": body })
        }
        "status" => {
            let state = rest
                .get(1)
                .ok_or("Usage: blackseal bot status <idle|working|offline> [note]")?;
            let note = rest.get(2..).map_or_else(String::new, |parts| parts.join(" "));
            json!({ "op": "status", "state": state, "note": note })
        }
        "tool" => {
            let name = rest
                .get(1)
                .ok_or("Usage: blackseal bot tool <name> [json-args]")?;
            let raw = rest.get(2).map_or("{}", String::as_str);
            let parsed: Value =
                serde_json::from_str(raw).map_err(|err| format!("Invalid tool JSON: {err}"))?;
            json!({ "op": "tool", "name": name, "args": parsed })
        }
        _ => {
            return Err(
                "Usage: blackseal bot [--token <bsb_...>] [--data <dir>] <me|health|inbox [--all]|ack <id>|reply <id> <msg>|status <idle|working|offline> [note]|tool <name> [json]>"
                    .to_owned(),
            );
        }
    };
    send(Path::new(socket), &token, &bot)
}

pub fn run(args: Vec<String>) -> ExitCode {
    match execute(args) {
        Ok(out) => {
            println!("{out}");
            ExitCode::SUCCESS
        }
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}
