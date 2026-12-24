#![cfg(unix)]

use std::{
    ffi::OsString,
    fs,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    sync::Arc,
};

use blackseal::{
    launch::{Launcher, Paths, Request, Run, Tools},
    process::{Env, Environment},
    secrets::Secrets,
    team,
    testing::{Folder, Outcome, Random, recorded},
};
use serde_json::{Map, Value, json};

const AGY: &str = r#"#!/bin/sh
[ "$1" = models ] && exit 1
cat >/dev/null
case "$*" in
  *--agent*)
    if grep -q bad_tool "$HOME/.gemini/config/agents/blackseal-toolcheck.md"; then
      echo 'tool \"bad_tool\" not found' >&2
    else
      echo '{"status": "SUCCESS"}'
    fi ;;
  *) echo noise; echo '{"event":"init","init":{"tools":["read","bad_tool","schedule","browser_x","Bad"]}}' ;;
esac
"#;

const JS: &str = r#"
const path = require("node:path"), fs = require("node:fs"), os = require("node:os");
for (const key of Object.keys(process.env)) delete process.env[key];
Object.assign(process.env, input.env);
if (os.homedir() !== input.env.HOME) throw Error("not the temporary home");
const core = path.dirname(path.resolve(process.argv[1])) + path.sep;
for (const key of Object.keys(require.cache)) if (key.startsWith(core)) delete require.cache[key];
require(path.join(core, "native.cjs")).find = () => input.program;
const desk = {
  state: input.state,
  env: require(path.join(core, "env.cjs")).environment({ data: input.data, home: input.env.HOME, env: input.env }),
  base: input.base, data: input.data, temp: input.temp, bridgeSocket: input.socket,
  transcripts: { claude: path.join(input.env.HOME, ".claude") },
  files: { claudeLimits: input.limits },
  secrets: { open: (sealed) => sealed },
};
const launcher = require(process.argv[1])(desk);
const node = "ELECTRON_RUN_AS_NODE=1 '" + process.execPath + "' '" + path.join(core, "statusline.cjs") + "'";
const read = (file) => (file && fs.existsSync(file) ? fs.readFileSync(file, "utf8").split(node).join("'" + input.program + "' statusline") : null);
const out = [];
for (const c of input.cases) {
  const run = await launcher.prepare(c.pane, input.cwd, { terminal: c.terminal, title: "T" });
  out.push({
    exe: run.exe, args: run.args, env: run.env, key: run.key,
    ticket: read(run.ticket), config: read(run.cfg), settings: read(run.cfg.replace(/\.json$/, ".settings.json")),
    agent: read(run.agentFile), shared: read(path.join(input.env.HOME, ".gemini/config/mcp_config.json")),
  });
  run.cleanup();
}
return { out, tools: read(path.join(input.data, "antigravity-tools.json")) };
"#;

fn put(file: &Path, text: &str, mode: u32) -> std::io::Result<()> {
    if let Some(parent) = file.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(file, text)?;
    fs::set_permissions(file, fs::Permissions::from_mode(mode))
}

fn home(folder: &Folder) -> std::io::Result<()> {
    put(&folder.file(".local/bin/agy"), AGY, 0o755)?;
    for name in ["claude", "codex"] {
        put(
            &folder.file(&format!(".local/bin/{name}")),
            "#!/bin/sh\n",
            0o755,
        )?;
    }
    put(
        &folder.file("source/package.json"),
        r#"{"name":"blackseal"}"#,
        0o600,
    )?;
    put(
        &folder.file(".gemini/config/blackseal-models.json"),
        r#"[{"id":"m-high","label":"m"}]"#,
        0o600,
    )?;
    put(
        &folder.file(".claude/settings.json"),
        r#"{"statusLine":{"command":"mine 'x'"}}"#,
        0o600,
    )?;
    for made in ["brain", "work"] {
        fs::create_dir_all(folder.file(made))?;
    }
    Ok(())
}

fn cases() -> Vec<Value> {
    let mut cases = Vec::new();
    for provider in ["shell", "command", "claude", "codex", "antigravity"] {
        for terminal in [false, true] {
            for endpoint in [
                Value::Null,
                json!({"kind":"local","url":"http://h/"}),
                json!({"kind":"openrouter"}),
            ] {
                let model = if endpoint.is_null() && provider != "antigravity" {
                    ""
                } else {
                    "m"
                };
                cases.push(json!({"terminal": terminal, "pane": {
                    "id":"a","name":"Ada \"1\"","provider":provider,"model":model,"effort":"high",
                    "enabled":["Plain"],"endpoint":endpoint,"command":"run me",
                }}));
            }
        }
    }
    cases
}

fn state(folder: &Folder) -> Value {
    let plain = json!({"type":"http","url":"https://x.test/mcp"}).to_string();
    let private = json!({"command":"c","env":{"A":"1"}}).to_string();
    json!({
        "panes":[{"id":"a","provider":"claude"},{"id":"b","provider":"codex","model":"mini"}],
        "servers":[{"name":"Plain","sealed":plain},{"name":"Private","sealed":private}],
        "keys":{"openrouter":"or-key"},
        "brainRoot":folder.text("brain"),"updateSource":folder.text("source"),
        "usagePilot":true,"claudeCodingTools":true,
    })
}

fn opened(state: &Map<String, Value>) -> Secrets {
    let mut secrets = Secrets::new();
    for server in state
        .get("servers")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let sealed = server
            .get("sealed")
            .and_then(Value::as_str)
            .unwrap_or_default();
        secrets.learn(&Value::Object(Map::from_iter([(
            sealed.to_owned(),
            sealed.into(),
        )])));
    }
    secrets.learn(&json!({"or-key":"or-key"}));
    secrets
}

fn read(file: &Path) -> Value {
    fs::read_to_string(file).map_or(Value::Null, Value::String)
}

fn record(folder: &Folder, run: &Run) -> Value {
    let env: Map<String, Value> = run
        .env
        .iter()
        .map(|(k, v)| (k.to_string_lossy().into_owned(), v.to_string_lossy().into()))
        .collect();
    json!({
        "exe": run.exe, "args": run.args, "env": env, "key": run.key,
        "ticket": read(&run.ticket), "config": read(&run.config),
        "settings": read(&run.config.with_extension("settings.json")),
        "agent": run.agent_file().map_or(Value::Null, read),
        "shared": read(&folder.file(".gemini/config/mcp_config.json")),
    })
}

fn without_key(mut record: Value) -> Value {
    let key = record
        .get("key")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    assert_eq!(key.len(), 64);
    let name: String = key.chars().take(12).collect();
    if let Some(record) = record.as_object_mut() {
        record.shift_remove("key");
    }
    let text = record
        .to_string()
        .replace(&key, "KEY")
        .replace(&name, "NAME");
    serde_json::from_str(&text).unwrap_or_default()
}

#[test]
fn launches_like_the_javascript() -> Outcome {
    let folder = Folder::new()?;
    home(&folder)?;
    let short = Folder::known(PathBuf::from(format!(
        "/tmp/bsh-launch-{}",
        std::process::id()
    )));
    fs::create_dir_all(&short.0)?;
    let program = folder.text("app/blackseal");
    let base = Env::from(
        [
            ("HOME", folder.0.as_os_str().to_owned()),
            ("PATH", "/usr/bin:/bin".into()),
            ("SHELL", "/bin/zsh".into()),
        ]
        .map(|(k, v)| (OsString::from(k), v)),
    );
    let paths = Paths {
        data: folder.file("data"),
        temp: short.0.clone(),
        base: PathBuf::from(folder.text("nowhere")),
        build: None,
        socket: folder.file("sock"),
        limits: folder.file("limits.json"),
        program: PathBuf::from(&program),
    };
    let environment = Arc::new(Environment::new(&paths.data, &folder.0, base));
    let mut launcher = Launcher::new(paths, Arc::clone(&environment))?;
    let tools = match launcher.antigravity_tools() {
        Tools::Probe(probe) => probe.run(),
        Tools::Known(_) | Tools::Missing => None,
    };
    assert_eq!(
        tools.as_deref(),
        Some(&["read".to_owned(), "schedule".to_owned()][..])
    );
    assert!(matches!(launcher.antigravity_tools(), Tools::Known(_)));
    let saved = fs::read_to_string(folder.file("data/antigravity-tools.json"))?;

    let state = state(&folder);
    let state = state.as_object().ok_or("state")?;
    let secrets = opened(state);
    let cwd = folder.file("work");
    let models = ["m-high".to_owned()];
    let request = |pane, terminal| Request {
        state,
        pane,
        cwd: &cwd,
        terminal,
        title: "T",
        tools: tools.as_deref(),
        models: &models,
        secrets: &secrets,
    };
    let cases = cases();
    let mut ours = Vec::new();
    for case in &cases {
        let pane = case.get("pane").ok_or("pane")?;
        let terminal = case.get("terminal") == Some(&Value::Bool(true));
        let run = launcher.prepare(&request(pane, terminal))?;
        ours.push(without_key(record(&folder, &run)));
    }
    assert_eq!(fs::read_dir(&short.0)?.count(), 0);

    fs::remove_dir_all(folder.file("data"))?;
    let shared = folder.file(".gemini/config/mcp_config.json");
    if shared.exists() {
        fs::remove_file(&shared)?;
    }
    let env: Map<String, Value> = environment_base(&folder);
    let theirs = recorded(
        "launches_like_the_javascript",
        "launch.cjs",
        JS,
        &json!({
            "env": env, "state": state, "cases": cases, "program": program,
            "data": folder.file("data"), "base": folder.file("nowhere"), "temp": short.0,
            "socket": folder.file("sock"), "limits": folder.file("limits.json"), "cwd": cwd,
        }),
    )?;
    let out = theirs.get("out").and_then(Value::as_array).ok_or("out")?;
    assert_eq!(out.len(), ours.len());
    for ((mine, theirs), case) in ours.iter().zip(out).zip(&cases) {
        assert_eq!(*mine, without_key(theirs.clone()), "{case}");
    }
    let tools = |text: &str| -> Result<Value, Box<dyn std::error::Error>> {
        let mut saved: Value = serde_json::from_str(text)?;
        if let Some(stamp) = saved.get_mut("stamp") {
            let size = stamp.as_str().and_then(|stamp| stamp.split_once(':'));
            *stamp = size.ok_or("stamp")?.0.into();
        }
        Ok(saved)
    };
    let theirs = theirs.get("tools").and_then(Value::as_str);
    assert_eq!(tools(theirs.ok_or("tools")?)?, tools(&saved)?);

    let pane = json!({"id":"a","name":"Ada","provider":"antigravity","enabled":["Private"]});
    removes_private_servers(launcher.prepare(&request(&pane, false))?, &short.0)?;
    put(
        &shared,
        &json!({
            "mcpServers": {
                "blackseal": { "command": program, "args": ["bridge"], "env": {} },
                "other": { "command": "demo", "args": [] }
            }
        })
        .to_string(),
        0o600,
    )?;
    let run = launcher.prepare(&request(&pane, false))?;
    let agent_text = fs::read_to_string(run.agent_file().ok_or("agent")?)?;
    assert!(agent_text.contains(r#""name":"blackseal""#), "{agent_text}");
    assert!(agent_text.contains(r#""args":["bridge","#), "{agent_text}");
    let cleaned: Value = serde_json::from_str(&fs::read_to_string(&shared)?)?;
    assert!(cleaned.pointer("/mcpServers/blackseal").is_none(), "{cleaned}");
    assert!(cleaned.pointer("/mcpServers/other").is_some(), "{cleaned}");
    drop(run);
    launcher.stop();
    Ok(())
}

fn removes_private_servers(run: Run, temp: &Path) -> Outcome {
    let agent = run.agent_file().ok_or("agent")?.to_owned();
    let ticket = run.ticket.clone();
    assert!(fs::read_to_string(&agent)?.contains(r#""args":["relay","#));
    drop(run);
    assert!(!agent.exists() && !ticket.exists());
    assert_eq!(fs::read_dir(temp)?.count(), 0);
    Ok(())
}

fn environment_base(folder: &Folder) -> Map<String, Value> {
    Map::from_iter(
        [
            ("HOME", folder.0.to_string_lossy().into_owned()),
            ("PATH", "/usr/bin:/bin".into()),
            ("SHELL", "/bin/zsh".into()),
        ]
        .map(|(k, v)| (k.to_owned(), v.into())),
    )
}

#[test]
fn delegation_rules_match_the_javascript() -> Outcome {
    let mut random = Random(11);
    let mut cases = Vec::new();
    for _ in 0..400 {
        let mut pane = |id: &str| {
            let tiers = [json!(null), json!(1), json!(2), json!(3)];
            let tier = tiers.get(random.below(4)).cloned().unwrap_or_default();
            let model = random.pick(&["", "haiku", "opus", "x"]);
            let provider = random.pick(&["claude", "codex"]);
            let assign = random.pick(&["", "solo", "below", "same", "any"]);
            json!({"id": id, "name": id, "tier": tier, "model": model, "provider": provider, "assign": assign})
        };
        let panes = [pane("a"), pane("b")];
        cases.push(json!({"depth": random.below(4), "state": {
            "panes": panes,
            "delegateSame": random.below(2) == 1, "delegateUp": random.below(2) == 1,
        }}));
    }
    let script = r#"return input.map((c) => { try { lib.checkDelegation(c.state, "a", "b", c.depth); return [lib.mayDelegate(c.state, "a", "b"), null]; } catch (e) { return [lib.mayDelegate(c.state, "a", "b"), e.message]; } });"#;
    let theirs = recorded(
        "delegation_rules_match_the_javascript",
        "team.cjs",
        script,
        &json!(cases),
    )?;
    for (case, theirs) in cases.iter().zip(theirs.as_array().ok_or("list")?) {
        let state = case
            .get("state")
            .and_then(Value::as_object)
            .ok_or("state")?;
        let depth = u32::try_from(
            case.get("depth")
                .and_then(Value::as_u64)
                .unwrap_or_default(),
        )?;
        let mine = team::check_delegation(state, "a", "b", depth)
            .err()
            .map(|e| e.to_string());
        assert_eq!(
            *theirs,
            json!([team::may_delegate(state, "a", "b"), mine]),
            "{case}"
        );
    }
    Ok(())
}

#[test]
fn projects_folder_is_shared_and_trusted_for_subproject_cwd() -> Outcome {
    let folder = Folder::new()?;
    home(&folder)?;
    let projects = folder.file("Projects");
    let game = projects.join("Game");
    let source = projects.join("Blackseal");
    fs::create_dir_all(&game)?;
    fs::create_dir_all(source.join(".git"))?;
    put(&source.join("package.json"), r#"{"name":"blackseal"}"#, 0o600)?;
    let short = Folder::known(PathBuf::from(format!(
        "/tmp/bsh-launch-projects-{}",
        std::process::id()
    )));
    fs::create_dir_all(&short.0)?;
    let base = Env::from(
        [
            ("HOME", folder.0.as_os_str().to_owned()),
            ("PATH", "/usr/bin:/bin".into()),
            ("SHELL", "/bin/zsh".into()),
        ]
        .map(|(k, v)| (OsString::from(k), v)),
    );
    let paths = Paths {
        data: folder.file("data"),
        temp: short.0.clone(),
        base: PathBuf::from(folder.text("nowhere")),
        build: None,
        socket: folder.file("sock"),
        limits: folder.file("limits.json"),
        program: folder.file("app/blackseal"),
    };
    let environment = Arc::new(Environment::new(&paths.data, &folder.0, base));
    let mut launcher = Launcher::new(paths, Arc::clone(&environment))?;
    let raw_state = json!({
        "panes": [{"id": "a", "provider": "antigravity"}],
        "servers": [],
        "brainRoot": folder.text("brain"),
        "updateSource": source.to_string_lossy(),
    });
    let state = raw_state.as_object().ok_or("state")?;
    let secrets = Secrets::new();
    let models = ["m-high".to_owned()];
    let pane = json!({"id": "a", "name": "Halley", "provider": "antigravity", "model": "m", "enabled": []});
    let run = launcher.prepare(&Request {
        state,
        pane: &pane,
        cwd: &game,
        terminal: false,
        title: "",
        tools: None,
        models: &models,
        secrets: &secrets,
    })?;
    let projects_text = projects.to_string_lossy().into_owned();
    let brain_text = folder.text("brain");
    let source_text = source.to_string_lossy().into_owned();
    let game_text = game.to_string_lossy().into_owned();
    let added: Vec<&str> = run
        .args
        .windows(2)
        .filter(|pair| pair[0] == "--add-dir")
        .map(|pair| pair[1].as_str())
        .collect();
    assert_eq!(added, vec![brain_text.as_str(), projects_text.as_str()]);
    assert!(!added.contains(&source_text.as_str()));
    let settings_index = run
        .args
        .iter()
        .position(|arg| arg == "--settings")
        .ok_or("settings")?;
    let settings: Value = serde_json::from_str(&run.args[settings_index + 1])?;
    assert_eq!(
        settings.get("trustedWorkspaces"),
        Some(&json!([game_text, brain_text, projects_text]))
    );
    Ok(())
}
