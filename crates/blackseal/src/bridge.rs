use serde_json::{
    Value, json,
    value::{RawValue, to_raw_value},
};
use std::{
    collections::BTreeMap,
    fs,
    io::{self, BufRead, Read, Write},
    path::Path,
    process::ExitCode,
    thread,
    time::Duration,
};

use blackseal::ipc::LocalStream;

const TOOLS: &str = include_str!("bridge-tools.json");
const PATIENCE: Duration = Duration::from_secs(90);
const CALL_STACK: usize = 256 * 1024;

type Fields<'a> = BTreeMap<String, &'a RawValue>;

#[derive(Default)]
struct Ticket {
    key: Option<Value>,
    socket: Option<String>,
    delegate: bool,
    usage_pilot: bool,
}

impl Ticket {
    fn load(file: Option<&Path>) -> Self {
        let Some(Value::Object(mut saved)) = file
            .and_then(|path| fs::read(path).ok())
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        else {
            return Self::default();
        };
        let on = |name: &str| saved.get(name) == Some(&Value::Bool(true));
        Self {
            delegate: on("delegate"),
            usage_pilot: on("usagePilot"),
            socket: saved
                .get("socket")
                .and_then(Value::as_str)
                .filter(|path| !path.is_empty())
                .map(String::from),
            key: saved.remove("key"),
        }
    }

    fn tools(&self) -> Vec<Value> {
        let Ok(Value::Array(all)) = serde_json::from_str(TOOLS) else {
            return Vec::new();
        };
        all.into_iter()
            .filter_map(|mut tool| {
                let when = tool.as_object_mut()?.shift_remove("when");
                let offered = match when.as_ref().and_then(Value::as_str) {
                    None => true,
                    Some("delegate") => self.delegate,
                    Some("usagePilot") => self.usage_pilot,
                    Some("mac") => cfg!(target_os = "macos"),
                    Some(_) => false,
                };
                offered.then_some(tool)
            })
            .collect()
    }

    fn call(&self, socket: &str, name: &str, args: &RawValue) -> io::Result<Box<RawValue>> {
        let mut stream = LocalStream::connect(Path::new(socket))?;
        stream.set_read_timeout(Some(PATIENCE))?;
        stream.set_write_timeout(Some(PATIENCE))?;
        let request = match &self.key {
            Some(key) => json!({ "token": key, "name": name }),
            None => json!({ "name": name }),
        }
        .to_string();
        let open = request.strip_suffix('}').unwrap_or(&request);
        stream.write_all(format!("{open},\"args\":{args}}}\n").as_bytes())?;
        let mut reply = Vec::new();
        stream
            .read_to_end(&mut reply)
            .map_err(|error| match error.kind() {
                io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut => {
                    io::Error::other("Blackseal timed out")
                }
                _ => error,
            })?;
        one_line(&String::from_utf8_lossy(&reply)).ok_or_else(|| io::Error::other("Session closed"))
    }
}

fn one_line(text: &str) -> Option<Box<RawValue>> {
    let text = text.trim();
    if text.contains(['\n', '\r']) {
        let value: Value = serde_json::from_str(text).ok()?;
        return to_raw_value(&value).ok();
    }
    RawValue::from_string(text.to_owned()).ok()
}

fn fields<'a>(raw: Option<&&'a RawValue>) -> Fields<'a> {
    raw.and_then(|raw| serde_json::from_str(raw.get()).ok())
        .unwrap_or_default()
}

fn text(raw: Option<&&RawValue>) -> String {
    raw.and_then(|raw| serde_json::from_str(raw.get()).ok())
        .unwrap_or_default()
}

fn delegation(given: Option<&&RawValue>) -> serde_json::Result<Box<RawValue>> {
    let given = fields(given);
    let on = |name: &str| given.get(name).is_some_and(|raw| raw.get() == "true");
    let mut args = vec![
        ("action", to_raw_value("delegate")?),
        ("wait", to_raw_value(&!on("background"))?),
        ("inline", to_raw_value(&on("inline"))?),
    ];
    for name in ["to", "message"] {
        if let Some(raw) = given.get(name) {
            args.push((name, (*raw).to_owned()));
        }
    }
    let body: Vec<String> = args
        .iter()
        .map(|(name, raw)| format!("\"{name}\":{raw}"))
        .collect();
    RawValue::from_string(format!("{{{}}}", body.join(",")))
}

fn call(ticket: &Ticket, socket: &str, name: &str, args: Option<&&RawValue>) -> String {
    let reply = if name == "delegate" {
        delegation(args)
            .map_err(io::Error::from)
            .and_then(|args| ticket.call(socket, "team", &args))
    } else {
        match args.filter(|raw| raw.get().starts_with('{')) {
            Some(args) => ticket.call(socket, name, args),
            None => RawValue::from_string("{}".into())
                .map_err(io::Error::from)
                .and_then(|args| ticket.call(socket, name, &args)),
        }
    };
    match reply {
        Ok(raw) => raw.get().to_owned(),
        Err(error) => json!({
            "isError": true,
            "content": [{ "type": "text", "text": error.to_string() }],
        })
        .to_string(),
    }
}

fn answer(ticket: &Ticket, line: &str) -> Option<String> {
    let request: Fields = serde_json::from_str(line).ok()?;
    let id = request.get("id").filter(|raw| raw.get() != "null")?;
    let params = fields(request.get("params"));
    let tools = || {
        ticket
            .socket
            .as_ref()
            .map_or_else(Vec::new, |_| ticket.tools())
    };
    let name = text(params.get("name"));
    let result = match (text(request.get("method")).as_str(), &ticket.socket) {
        ("initialize", _) => {
            let version = params
                .get("protocolVersion")
                .map_or_else(String::new, |raw| format!("\"protocolVersion\":{raw},"));
            let server = json!({ "name": "blackseal", "version": "0.1.0" });
            format!("{{{version}\"capabilities\":{{\"tools\":{{}}}},\"serverInfo\":{server}}}")
        }
        ("tools/list", _) => json!({ "tools": tools() }).to_string(),
        ("ping", _) => "{}".into(),
        ("tools/call", None) => {
            json!({
                "isError": true,
                "content": [{ "type": "text", "text": "Blackseal session ticket is missing or expired. Retry this turn to reconnect." }],
            })
            .to_string()
        }
        ("tools/call", Some(socket)) if tools().iter().any(|tool| tool["name"] == name) => {
            call(ticket, socket, &name, params.get("arguments"))
        }
        _ => {
            let error = json!({ "code": -32601, "message": "Method not found" });
            return Some(format!(
                "{{\"jsonrpc\":\"2.0\",\"id\":{id},\"error\":{error}}}\n"
            ));
        }
    };
    Some(format!(
        "{{\"jsonrpc\":\"2.0\",\"id\":{id},\"result\":{result}}}\n"
    ))
}

fn serve(ticket: &Ticket) -> io::Result<()> {
    let mut input = io::stdin().lock();
    thread::scope(|scope| {
        loop {
            let mut line = Vec::new();
            if input.read_until(b'\n', &mut line)? == 0 {
                return Ok(());
            }
            thread::Builder::new()
                .stack_size(CALL_STACK)
                .spawn_scoped(scope, move || {
                    if let Some(reply) = answer(ticket, &String::from_utf8_lossy(&line)) {
                        let mut out = io::stdout().lock();
                        if out
                            .write_all(reply.as_bytes())
                            .and_then(|()| out.flush())
                            .is_err()
                        {
                            std::process::exit(1);
                        }
                    }
                })?;
        }
    })
}

pub fn run(file: Option<&Path>) -> ExitCode {
    match serve(&Ticket::load(file)) {
        Ok(()) => ExitCode::SUCCESS,
        Err(_) => ExitCode::FAILURE,
    }
}

#[cfg(test)]
mod tests {
    use super::{Ticket, answer};

    #[test]
    fn missing_ticket_explains_itself_instead_of_method_not_found() {
        let request = r#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"team","arguments":{"action":"list"}}}"#;
        let reply = answer(&Ticket::default(), request).unwrap_or_default();
        assert!(reply.contains(r#""isError":true"#), "{reply}");
        assert!(reply.contains("session ticket is missing"), "{reply}");
        assert!(!reply.contains("-32601"), "{reply}");
    }
}
