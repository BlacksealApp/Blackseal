#![cfg(unix)]

use std::{ffi::OsString, fs, path::Path};

use blackseal::{
    agents,
    process::Env,
    providers::{self, Kind, Places, Start},
    search_budget::{self, Budget, Step},
    secrets::Secrets,
    testing::{Folder, Outcome, Random, recorded},
};
use serde_json::{Map, Value, json};

fn any(random: &mut Random, from: &[Value]) -> Value {
    from.get(random.below(from.len()))
        .cloned()
        .unwrap_or_default()
}

fn object(random: &mut Random, fields: &[(&str, &[Value])]) -> Value {
    let mut out = Map::new();
    for (name, from) in fields {
        if random.below(6) > 0 {
            out.insert((*name).into(), any(random, from));
        }
    }
    out.into()
}

fn map(value: &Value) -> Map<String, Value> {
    value.as_object().cloned().unwrap_or_default()
}

fn answer(result: std::io::Result<impl Into<Value>>) -> Value {
    match result {
        Ok(value) => json!({"ok": value.into()}),
        Err(error) => json!({"error": error.to_string()}),
    }
}

fn at<'a>(value: &'a Value, name: &str) -> &'a Value {
    value.get(name).unwrap_or(&Value::Null)
}

fn put(value: &mut Value, name: &str, one: Value) {
    if let Some(value) = value.as_object_mut() {
        value.insert(name.into(), one);
    }
}

fn each(value: &Value) -> impl Iterator<Item = &Value> {
    value.as_array().into_iter().flatten()
}

const ATTEMPT: &str = "const attempt = f => { try { return { ok: f() }; } catch (e) { return { error: e.message }; } };";

fn team_cases(brain: &Folder) -> Vec<Value> {
    let mut random = Random(11);
    let names = [
        json!("Vega"),
        json!("vega "),
        json!(""),
        json!("7"),
        json!("Agent 2"),
        json!("Ünïcode  name"),
        json!("a'b.c_d-e"),
        json!("x".repeat(25)),
        json!("٣x"),
        json!("!no"),
        json!("Team"),
        json!("Sonnet"),
    ];
    let roles = [
        json!(["lead"]),
        json!(["long", "crlf"]),
        json!(["reviewer", "gone"]),
        json!([]),
    ];
    let mut cases = Vec::new();
    for _ in 0..120 {
        let panes: Vec<Value> = (0..random.below(5))
            .map(|n| {
                let mut pane = object(
                    &mut random,
                    &[
                        ("name", &names),
                        ("roles", &roles),
                        (
                            "provider",
                            &[json!("claude"), json!("gemini"), json!("codex")],
                        ),
                        (
                            "model",
                            &[
                                json!("claude-sonnet-5"),
                                json!("opus"),
                                json!("Neon x"),
                                json!(""),
                                Value::Null,
                            ],
                        ),
                        ("removed", &[json!(true), json!(false), json!(false)]),
                    ],
                );
                put(&mut pane, "id", format!("p{n}").into());
                if at(&pane, "name").is_null() {
                    put(&mut pane, "name", "".into());
                }
                pane
            })
            .collect();
        let state = json!({
            "panes": panes,
            "brainRoot": brain.text(""),
            "usagePilot": random.below(2) == 0,
            "shelf": if random.below(3) == 0 { json!([{"id": "s", "name": "Lyra", "closedAt": 1}]) } else { Value::Null },
            "mail": [object(&mut random, &[("to", &[json!(0), json!(1), json!(9), json!("0")]), ("fromAgent", &[json!(0), json!(2)]), ("toId", &[json!("p1"), json!("zz")])])],
            "lastSession": {"0": "a", "2": "b", "07": "c"},
            "sessions": {"one": object(&mut random, &[("number", &[json!(1), json!(2), json!("1")]), ("agent", &names)])},
            "threads": {"[0,\"x\"]": 1, "[\"p0\"]": 2, "[1]": 3, "bad": 4},
        });
        cases.push(json!({"state": state, "name": any(&mut random, &names), "to": any(&mut random, &[json!("lead"), json!("SONNET"), json!("opus"), json!("vega"), json!("nobody")])}));
    }
    cases
}

#[test]
fn agents_match_the_javascript() -> Outcome {
    let brain = Folder::new()?;
    agents::seed_roles(&brain.0)?;
    let long = format!("# x\n\n{}", "word 😀 ".repeat(400));
    fs::write(agents::role_path(&brain.0, "long"), long)?;
    fs::write(agents::role_path(&brain.0, "crlf"), "# x\r\nbody\r\n")?;
    let cases = team_cases(&brain);
    let expected = recorded(
        "agents_match_the_javascript",
        "agents.cjs",
        &format!(
            "{ATTEMPT} return input.map(({{state, name, to}}) => {{ const copy = structuredClone(state); const out = {{ valid: attempt(() => lib.validName(state, name, 'p0')), role: attempt(() => lib.validRole(name)), resolve: attempt(() => lib.resolve(state, new Set(['p1']), to, 'p0', true)), instructions: state.panes.map(p => lib.instructions(state, {{...p, name: p.name || 'n', roles: Array.isArray(p.roles) ? p.roles : []}}).replace(/^You run on a Mac[^\\n]*$/m, 'NOTE')) }}; if (state.panes.every(p => typeof p.name === 'string' && p.name && !/^(7|Agent 2|Team|vega )$/.test(p.name)) && new Set(state.panes.map(p => p.name.trim().toLowerCase())).size === state.panes.length && !(state.shelf && state.panes.some(p => p.name === 'Lyra'))) {{ lib.migrate(copy); out.migrated = copy; }} return out; }});"
        ),
        &cases.clone().into(),
    )?;
    let note = agents::computer_note(None);
    for (case, expected) in cases.iter().zip(each(&expected)) {
        let state = map(at(case, "state"));
        let text = |name: &str| case[name].as_str().unwrap_or_default().to_owned();
        assert_eq!(
            answer(agents::valid_name(&state, &text("name"), Some("p0"))),
            *at(expected, "valid")
        );
        assert_eq!(
            answer(agents::valid_role(&text("name"))),
            *at(expected, "role")
        );
        let resolved = agents::resolve(&state, |id| id == "p1", &text("to"), "p0", true);
        assert_eq!(answer(resolved), *at(expected, "resolve"));
        let written: Vec<Value> = state
            .get("panes")
            .into_iter()
            .flat_map(each)
            .map(|pane| {
                let mut pane = pane.clone();
                if at(&pane, "name").as_str().is_none_or(str::is_empty) {
                    put(&mut pane, "name", "n".into());
                }
                agents::instructions(&state, &pane, None)
                    .replace(&note, "NOTE")
                    .into()
            })
            .collect();
        assert_eq!(Value::from(written), *at(expected, "instructions"));
        if let Some(migrated) = expected.get("migrated") {
            let mut state = state.clone();
            agents::migrate(&mut state);
            assert_eq!(&Value::from(state), migrated, "{case}");
        }
    }
    Ok(())
}

#[test]
fn notes_folder_files_match_the_javascript() -> Outcome {
    let (ours, theirs) = (Folder::new()?, Folder::new()?);
    let state = |root: &Folder| json!({"brainRoot": root.text(""), "panes": [{"name": "Vega"}, {"name": "a/b"}]});
    for root in [&ours, &theirs] {
        fs::create_dir_all(root.file("Briefs"))?;
        fs::write(root.file("Briefs/Agent 1.md"), "old")?;
        fs::write(
            root.file("CLAUDE.md"),
            "Briefs/Agent N.md [[Briefs/Agent 1]] · [[Briefs/Agent 2]] your own Briefs/Agent 1–4.md",
        )?;
    }
    recorded(
        "notes_folder_files_match_the_javascript",
        "agents.cjs",
        "lib.seedRoles(input.brainRoot); lib.createRole(input.brainRoot, 'My Role'); lib.migrateBriefs(input); lib.seedBriefs(input); lib.archiveBrief(input.brainRoot, 'a/b');",
        &state(&theirs),
    )?;
    agents::seed_roles(&ours.0)?;
    agents::create_role(&ours.0, "My Role")?;
    agents::migrate_briefs(&map(&state(&ours)));
    agents::seed_briefs(&map(&state(&ours)));
    agents::archive_brief(&ours.0, "a/b", 5)?;
    let read = |root: &Folder| -> std::io::Result<Vec<(String, String)>> {
        let mut files = Vec::new();
        for folder in ["", "Briefs", "Briefs/Removed", "Roles"] {
            for entry in fs::read_dir(root.file(folder))? {
                let path = entry?.path();
                if path.is_file() {
                    let name = path.file_name().unwrap_or_default().to_string_lossy();
                    let name = if folder == "Briefs/Removed" {
                        "removed".into()
                    } else {
                        name
                    };
                    files.push((format!("{folder}/{name}"), fs::read_to_string(&path)?));
                }
            }
        }
        files.sort();
        Ok(files)
    };
    assert_eq!(read(&ours)?, read(&theirs)?);
    assert_eq!(agents::roles(&ours.0).len(), 9);
    Ok(())
}

fn servers(random: &mut Random) -> Value {
    object(
        random,
        &[
            ("command", &[json!("run"), json!(""), json!(3)]),
            (
                "args",
                &[json!(["a", "b c"]), json!([1]), json!("x"), json!([])],
            ),
            (
                "url",
                &[
                    json!("https://x.test/a"),
                    json!("http://localhost:1/"),
                    json!("http://[::1]/"),
                    json!("http://x.test"),
                    json!("https://u:p@x.test"),
                    json!("ftp://x"),
                    json!("nope"),
                    json!(""),
                ],
            ),
            ("type", &[json!("sse"), json!("http")]),
            (
                "env",
                &[json!({"A": "1"}), json!({"A": 1}), json!([]), Value::Null],
            ),
            ("headers", &[json!({"H": "v\u{7f}"}), json!({}), json!("")]),
            ("http_headers", &[json!({"I": "w"}), Value::Null]),
            (
                "bearer_token_env_var",
                &[json!("TOKEN"), json!("MISSING"), json!("no-pe")],
            ),
        ],
    )
}

fn provider_cases(random: &mut Random) -> Vec<Value> {
    let mut cases = Vec::new();
    for at in 0..200 {
        let list: Vec<Value> = (0..random.below(3))
            .map(|_| {
                let mut server = object(
                    random,
                    &[
                        ("source", &[json!("codex"), json!("claude")]),
                        ("original", &[json!("abc"), json!("old")]),
                    ],
                );
                let name = any(
                    random,
                    &[json!("abc"), json!("zed"), json!("one"), json!("mine")],
                );
                put(&mut server, "name", name);
                if random.below(3) > 0 {
                    server.as_object_mut().map(|s| s.remove("source"));
                    put(&mut server, "config", servers(random));
                }
                server
            })
            .collect();
        cases.push(json!({
            "file": format!("{at}.json"),
            "provider": any(random, &[json!("shell"), json!("command"), json!("claude"), json!("codex"), json!("antigravity")]),
            "servers": list,
            "enabled": ["abc", "zed", "one", "mine"],
            "model": any(random, &[json!(""), json!("gemini-4-pro-high"), json!("m")]),
            "effort": any(random, &[json!(""), json!("low"), json!("max")]),
            "line": any(random, &[Value::Null, json!("cmd 'x'")]),
        }));
    }
    cases
}

#[test]
fn providers_match_the_javascript() -> Outcome {
    let mut random = Random(23);
    let (home, ours, theirs) = (Folder::new()?, Folder::new()?, Folder::new()?);
    fs::create_dir_all(home.file(".codex"))?;
    fs::write(
        home.file(".codex/config.toml"),
        "[mcp_servers.zed]\ncommand = \"z\"\n[mcp_servers.abc]\nurl = \"https://c.test\"\n[mcp_servers.blackseal]\ncommand = \"no\"\n[mcp_servers.old]\nurl = \"https://o.test\"\ntype = \"sse\"\n",
    )?;
    fs::write(home.file(".claude.json"), json!({"mcpServers": {"one": {"command": "c", "args": ["-x"]}, "bad name": {"command": "c"}, "empty": {}}}).to_string())?;
    let env = Env::from([(OsString::from("TOKEN"), OsString::from("t"))]);
    let places = Places::new(&home.0, &env);
    let found: Vec<Value> = providers::discover(&places)
        .into_iter()
        .map(|d| json!({"name": d.name, "provider": d.source.name(), "config": d.config}))
        .collect();
    let cases = provider_cases(&mut random);
    let ids = ["gemini-4-neon-high", "gemini-4-pro-low"]
        .map(str::to_owned)
        .to_vec();
    let script = format!(
        "{ATTEMPT} process.env.HOME = input.home; if (require('node:os').homedir() !== input.home) throw Error('real home'); delete process.env.CODEX_HOME; delete process.env.CLAUDE_CONFIG_DIR; process.env.TOKEN = 't'; delete process.env.MISSING; const os = require('node:os'); os.homedir = () => input.home; delete require.cache[require.resolve(process.argv[1])]; const providers = require(process.argv[1]); const models = require(require('node:path').join(process.argv[1], '../models.cjs')); models.models = () => ({{ antigravity: input.ids.map(id => ({{ id }})) }}); const fs = require('node:fs'); return {{ found: providers.discover(), cases: input.cases.map(c => attempt(() => {{ const file = input.folder + '/' + c.file; const out = providers.launch(c.provider, c.servers, c.enabled, {{ command: 'b', args: ['bridge', 't'] }}, c.model, file, c.effort, c.line); delete out.env; const read = f => {{ try {{ return JSON.parse(fs.readFileSync(f, 'utf8')); }} catch {{ return null; }} }}; return {{ ...out, args: out.args.map(a => a.replaceAll(input.folder, 'DIR')), file: read(file), settings: read(file.replace(/json$/, 'settings.json')) }}; }})) }};"
    );
    let expected = recorded(
        "providers_match_the_javascript",
        "providers.cjs",
        &script,
        &json!({"home": home.text(""), "folder": theirs.0, "ids": ids, "cases": cases}),
    )?;
    assert_eq!(
        Value::from(found),
        expected.get("found").cloned().unwrap_or_default()
    );
    for (case, expected) in cases
        .iter()
        .zip(expected.get("cases").into_iter().flat_map(each))
    {
        let text = |name: &str| case[name].as_str().unwrap_or_default().to_owned();
        let file = ours.file(&text("file"));
        let (model, effort) = (text("model"), text("effort"));
        let result = providers::launch(&Start {
            kind: Kind::parse(&text("provider")).ok_or("kind")?,
            servers: at(case, "servers").as_array().ok_or("servers")?,
            enabled: at(case, "enabled").as_array().ok_or("enabled")?,
            bridge: json!({"command": "b", "args": ["bridge", "t"]}),
            model: &model,
            effort: &effort,
            config: &file,
            status_line: at(case, "line").as_str(),
            antigravity: &ids,
            env: &env,
            places: &places,
        });
        let read = |file: &Path| -> Value {
            fs::read(file)
                .ok()
                .and_then(|bytes| serde_json::from_slice(&bytes).ok())
                .unwrap_or_default()
        };
        let out = result.map(|setup| {
            let root = ours.0.to_string_lossy().into_owned();
            let args: Vec<String> = setup.args.iter().map(|a| a.replace(&root, "DIR")).collect();
            let mut out = json!({"args": args, "file": read(&file), "settings": read(&file.with_extension("settings.json"))});
            if let Some(mcp) = setup.mcp {
                put(&mut out, "mcp", mcp.into());
            }
            out
        });
        let mine = answer(out);
        if at(expected, "error")
            .as_str()
            .is_some_and(|e| e.contains("Invalid URL"))
        {
            assert_eq!(*at(&mine, "error"), "Invalid URL", "{case}");
        } else {
            assert_eq!(&mine, expected, "{case}");
        }
    }
    Ok(())
}

#[test]
fn search_budget_matches_the_javascript() -> Outcome {
    let mut random = Random(37);
    let mut runs = Vec::new();
    for _ in 0..40 {
        let calls: Vec<Value> = (0..14)
            .map(|at| {
                let count = random.below(40);
                let width = [5, 90, 600, 3000, 9000]
                    .get(random.below(5))
                    .copied()
                    .unwrap_or_default();
                let rows: Vec<Value> = (0..count)
                    .map(|n| json!({"file": "f", "line": n, "n": n, "text": "é".repeat(random.below(width))}))
                    .collect();
                let result = match random.below(5) {
                    0 => Value::from(rows),
                    1 => json!({"text": "x".repeat(random.below(20_000))}),
                    2 => json!({"messages": rows, "partial": random.below(2) == 0}),
                    _ => json!({"hits": rows, "more": random.below(2) == 0, "title": "t"}),
                };
                json!({"args": {"query": random.below(2), "b": [at % 2]}, "resume": random.below(2) == 0, "advance": random.below(3), "result": result})
            })
            .collect();
        runs.push(Value::from(calls));
    }
    let script = "return Promise.all(input.map(async calls => { const owner = {}; let last; const out = []; for (const call of calls) { const args = last && call.resume ? { ...last.args, cursor: last.cursor } : call.args; try { let seen; const got = await lib.run(owner, 'search', args, async page => { page.advance = call.advance; seen = [page.start, page.seen.size]; return structuredClone(call.result); }); if (got.cursor) { last = { args: call.args, cursor: got.cursor }; got.cursor = 'CURSOR'; } out.push({ got, seen: seen || null }); } catch (e) { out.push({ error: e.message }); } } return out; }));";
    let expected = recorded(
        "search_budget_matches_the_javascript",
        "search-budget.cjs",
        script,
        &runs.clone().into(),
    )?;
    for (calls, expected) in runs.iter().zip(each(&expected)) {
        let mut budget = Budget::default();
        let mut last: Option<(Value, Value)> = None;
        for (call, expected) in each(calls).zip(each(expected)) {
            let mut args = map(at(call, "args"));
            if let Some((before, cursor)) = last.as_ref().filter(|_| at(call, "resume") == true) {
                args = map(before);
                args.insert("cursor".into(), cursor.clone());
            }
            let mut seen = Value::Null;
            let got = budget.begin("search", &args).and_then(|step| match step {
                Step::Paused(out) => Ok(out),
                Step::Search { mut page, .. } => {
                    seen = json!([page.start, page.seen.len()]);
                    page.advance = at(call, "advance").as_u64().unwrap_or_default();
                    budget.finish(page, at(call, "result").clone())
                }
            });
            let mine = match got {
                Ok(mut got) => {
                    if let Some(cursor) = got.get_mut("cursor") {
                        last = Some((at(call, "args").clone(), cursor.clone()));
                        *cursor = "CURSOR".into();
                    }
                    json!({"got": got, "seen": seen})
                }
                Err(error) => json!({"error": error.to_string()}),
            };
            assert_eq!(&mine, expected);
        }
    }
    assert_eq!(
        search_budget::key(&json!({"file": "a", "n": 2})),
        "[\"a\",null,null,2]"
    );
    Ok(())
}

#[test]
fn secrets_open_only_what_was_learned() {
    let mut secrets = Secrets::new();
    secrets.learn(&json!({"s1": "plain", "s2": 3}));
    assert_eq!(secrets.open("s1", "it").ok(), Some("plain"));
    assert_eq!(
        secrets.open("s2", "the key").map_err(|e| e.to_string()),
        Err(
            "Open Blackseal and unlock your Mac Keychain to use the key, or save it again."
                .to_owned()
        )
    );
    let state =
        map(&json!({"keys": {"a": "s1", "b": "s3", "c": ""}, "servers": [{"sealed": "s4"}, {}]}));
    assert_eq!(secrets.missing(&state), ["s3", "s4"]);
    assert_eq!(Kind::parse("x"), None);
}
