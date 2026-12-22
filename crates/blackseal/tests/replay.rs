#![cfg(unix)]

use std::fs;

use blackseal::{
    chat::Provider,
    replay::{self, Dirs, Job, Replay, Want},
    testing::{Folder, Outcome, Random, recorded},
};
use jiff::{Timestamp, tz::TimeZone};
use serde_json::{Map, Value, json};

const CWD: &str = "/work/app";

fn any(random: &mut Random, from: &[Value]) -> Value {
    from.get(random.below(from.len()))
        .cloned()
        .unwrap_or_default()
}

fn object(random: &mut Random, fields: &[(&str, &[Value])]) -> Value {
    let mut out = Map::new();
    for (name, from) in fields {
        if random.below(8) > 0 {
            out.insert((*name).into(), any(random, from));
        }
    }
    out.into()
}

fn said() -> Vec<Value> {
    [
        "hello",
        "  two\nlines  ",
        "<system-reminder>x</system-reminder> kept",
        "<system-reminder>only</system-reminder>",
        "<command-name>x",
        "[Request interrupted by user]",
        "# AGENTS.md instructions",
        "Ünï 😀",
        "",
    ]
    .map(Value::from)
    .to_vec()
}

fn times() -> Vec<Value> {
    vec![
        json!("2026-12-01T10:00:00.000Z"),
        json!("2026-12-01T10:00:05.250Z"),
        json!("2026-12-01T10:01:00Z"),
        json!("not a time"),
        Value::Null,
        json!(1_796_000_000_000_u64),
    ]
}

fn blocks(random: &mut Random) -> Value {
    let tool = any(random, &[json!("t1"), json!("t2")]);
    let text = any(random, &said());
    any(
        random,
        &[
            text.clone(),
            json!([{"type": "text", "text": text}]),
            json!([{"type": "text", "text": "a"}, {"type": "text", "text": text}]),
            json!([{"type": "thinking", "thinking": text, "signature": "s"}]),
            json!([{"type": "tool_use", "id": tool, "name": "Bash", "input": {"command": "npm test"}}]),
            json!([{"type": "tool_use", "id": tool, "name": "Edit", "input": {"file_path": "/work/app/a.js", "old_string": "a", "new_string": "b"}}]),
            json!([{"type": "tool_use", "id": tool, "name": "TodoWrite", "input": {"todos": [{"content": "c", "status": "pending"}]}}]),
            json!([{"type": "tool_result", "tool_use_id": tool, "content": text}]),
            json!([{"type": "tool_result", "tool_use_id": tool, "content": text, "is_error": true}]),
        ],
    )
}

fn claude_record(random: &mut Random) -> Value {
    let mut record = object(
        random,
        &[
            (
                "type",
                &[
                    json!("user"),
                    json!("user"),
                    json!("assistant"),
                    json!("assistant"),
                    json!("system"),
                    json!("summary"),
                ],
            ),
            ("timestamp", &times()),
            ("subtype", &[json!("compact_boundary"), json!("other")]),
            (
                "toolUseResult",
                &[
                    json!({"stdout": "ok", "stderr": ""}),
                    json!("done"),
                    Value::Null,
                ],
            ),
        ],
    );
    let message = json!({
        "id": any(random, &[json!("m1"), json!("m2")]),
        "model": any(random, &[json!("claude-x"), json!("<synthetic>"), json!("")]),
        "content": blocks(random),
        "usage": any(random, &[Value::Null, json!({"input_tokens": 5, "output_tokens": 7, "cache_read_input_tokens": 2})]),
    });
    if let Some(fields) = record.as_object_mut() {
        fields.insert("message".into(), message);
        if random.below(12) == 0 {
            let flag = ["isSidechain", "isMeta", "isCompactSummary"];
            fields.insert(random.pick(&flag).into(), true.into());
        }
    }
    record
}

fn codex_item(random: &mut Random) -> Value {
    let said = said();
    let text = any(random, &said);
    object(
        random,
        &[
            (
                "type",
                &[
                    json!("UserMessage"),
                    json!("AgentMessage"),
                    json!("Reasoning"),
                    json!("CommandExecution"),
                    json!("FileChange"),
                    json!("McpToolCall"),
                    json!("WebSearch"),
                    json!("ContextCompaction"),
                    json!("Other"),
                ],
            ),
            (
                "content",
                &[
                    json!([{"type": "text", "text": text}]),
                    json!([{"type": "text", "text": "a"}, {"type": "image"}]),
                    json!([]),
                ],
            ),
            ("summary_text", &[json!(["why"]), json!([])]),
            ("raw_content", &[json!(["raw"]), json!([])]),
            (
                "command",
                &[
                    json!(["/bin/zsh", "-lc", "npm test"]),
                    json!(["ls", "-l"]),
                    json!("pwd"),
                    json!(""),
                ],
            ),
            (
                "parsed_cmd",
                &[
                    json!([{"type": "read", "name": "a.js", "cmd": "cat a.js"}]),
                    json!([{"type": "list_files", "path": "src", "cmd": "ls"}]),
                    json!([{"type": "search", "cmd": "rg x"}]),
                    json!([{"type": "odd"}]),
                ],
            ),
            ("aggregated_output", &[json!("out\nmore"), json!("")]),
            ("exit_code", &[json!(0), json!(1), Value::Null]),
            (
                "status",
                &[json!("completed"), json!("failed"), json!("declined")],
            ),
            (
                "changes",
                &[
                    json!({"/work/app/a": {"type": "add", "content": "x\ny\n"}}),
                    json!({"/work/app/b": {"type": "delete", "content": "z"}, "/c": {"type": "update", "unified_diff": "@@\n-a\n+b"}}),
                    json!({}),
                ],
            ),
            ("server", &[json!("s")]),
            ("tool", &[json!("t")]),
            ("arguments", &[json!({"a": 1}), json!("x")]),
            (
                "result",
                &[
                    json!({"content": [{"type": "text", "text": "r"}]}),
                    Value::Null,
                ],
            ),
            ("error", &[json!({"message": "bad"}), Value::Null]),
            ("query", &[json!("q")]),
        ],
    )
}

fn codex_record(random: &mut Random, items: bool) -> Value {
    let kind = if items {
        random.pick(&[
            "item_completed",
            "item_completed",
            "item_completed",
            "task_complete",
            "turn_aborted",
            "token_count",
            "thread_settings_applied",
            "function_call",
        ])
    } else {
        random.pick(&["message", "message", "token_count", "function_call"])
    };
    let outer = match kind {
        "function_call" | "message" => "response_item",
        _ => "event_msg",
    };
    let mut payload = object(
        random,
        &[
            (
                "duration_ms",
                &[json!(1200), json!("40"), json!(0), json!("no")],
            ),
            (
                "info",
                &[
                    json!({"last_token_usage": {"total_tokens": 10}, "model_context_window": 100}),
                    json!({}),
                    Value::Null,
                ],
            ),
            (
                "thread_settings",
                &[json!({"model": "gpt-x"}), json!({"model": ""})],
            ),
            ("name", &[json!("update_plan"), json!("other")]),
            (
                "arguments",
                &[
                    json!("{\"plan\":[{\"step\":\"a\",\"status\":\"pending\"},{}]}"),
                    json!("{\"plan\":[null]}"),
                    json!("nope"),
                ],
            ),
            (
                "role",
                &[json!("user"), json!("assistant"), json!("system")],
            ),
            ("phase", &[json!("commentary")]),
        ],
    );
    let content = json!([{"type": "input_text", "text": any(random, &said())}]);
    let item = codex_item(random);
    if let Some(fields) = payload.as_object_mut() {
        fields.insert("type".into(), kind.into());
        fields.insert("content".into(), content);
        let mut item = item;
        if let Some(item) = item.as_object_mut() {
            item.insert("id".into(), random.pick(&["i1", "i2"]).into());
        }
        fields.insert("item".into(), item);
    }
    let strings: Vec<Value> = times().into_iter().filter(Value::is_string).collect();
    let at = any(random, &if items { times() } else { strings });
    json!({"type": outer, "timestamp": at, "payload": payload})
}

fn shown(replay: &Replay) -> Value {
    json!({"events": replay.events, "usage": replay.usage, "model": replay.model})
}

fn compare(ours: &[Value], theirs: &Value) {
    let theirs = theirs.as_array().map_or(&[][..], Vec::as_slice);
    assert_eq!(ours.len(), theirs.len());
    for (at, (ours, theirs)) in ours.iter().zip(theirs).enumerate() {
        assert_eq!(ours, theirs, "case {at}");
    }
}

#[test]
fn replayed_sessions_match_the_javascript() -> Outcome {
    let mut random = Random(31);
    let claude: Vec<Value> = (0..300)
        .map(|_| {
            (0..random.below(14))
                .map(|_| claude_record(&mut random))
                .collect()
        })
        .collect();
    let codex: Vec<Value> = (0..300)
        .map(|case| {
            (0..random.below(14))
                .map(|_| codex_record(&mut random, case % 5 > 0))
                .collect()
        })
        .collect();
    let home = "/Users/nobody";
    let expected = recorded(
        "replayed_sessions_match_the_javascript",
        "replay.cjs",
        "process.env.HOME = input.home; return { claude: input.claude.map(r => lib.claudeEvents(r, { cwd: input.cwd, model: 'm' })), codex: input.codex.map(r => lib.codexEvents(r, { cwd: input.cwd })) };",
        &json!({"home": home, "cwd": CWD, "claude": claude, "codex": codex}),
    )?;
    let records = |case: &Value| case.as_array().cloned().unwrap_or_default();
    let ours: Vec<Value> = claude
        .iter()
        .map(|case| shown(&replay::claude_events(&records(case), CWD, home, Some("m"))))
        .collect();
    compare(&ours, expected.get("claude").unwrap_or(&Value::Null));
    let ours: Vec<Value> = codex
        .iter()
        .map(|case| shown(&replay::codex_events(&records(case), CWD, home)))
        .collect();
    compare(&ours, expected.get("codex").unwrap_or(&Value::Null));
    Ok(())
}

#[test]
fn long_sessions_are_trimmed_like_the_javascript() -> Outcome {
    let turns = |count: usize, size: usize| -> Vec<Value> {
        (0..count)
            .flat_map(|n| {
                [
                    json!({"kind": "user", "value": {"text": n.to_string()}, "at": n}),
                    json!({"kind": "text", "value": "é".repeat(size), "at": null}),
                ]
            })
            .collect()
    };
    let cases = [
        turns(39, 1),
        turns(40, 1),
        turns(41, 1),
        turns(10, 700_000),
        turns(1, 4_000_000),
        Vec::new(),
    ];
    let expected = recorded(
        "long_sessions_are_trimmed_like_the_javascript",
        "replay.cjs",
        "return input.map(events => lib.trim(events));",
        &json!(cases),
    )?;
    let ours: Vec<Value> = cases.map(|case| replay::trim(case).into()).to_vec();
    compare(&ours, &expected);
    Ok(())
}

#[test]
fn saved_sessions_are_found_like_the_javascript() -> Outcome {
    let home = Folder::new()?;
    let dirs = Dirs::new(&home.0, |_| None);
    let now = Timestamp::now().to_zoned(TimeZone::UTC);
    let day = now.date();
    let claude = home.file(".claude/projects/-work-app");
    let codex = home.file(&format!(
        ".codex/sessions/{}/{:02}/{:02}",
        day.year(),
        day.month(),
        day.day()
    ));
    fs::create_dir_all(&claude)?;
    fs::create_dir_all(&codex)?;
    let ids: Vec<String> = (1..6)
        .map(|n| format!("0000000{n}-aaaa-bbbb-cccc-000000000000"))
        .collect();
    for (n, id) in ids.iter().enumerate() {
        let line = json!({"type": "user", "timestamp": "2026-12-01T10:00:00Z", "message": {"content": format!("hi {n}")}});
        fs::write(
            claude.join(format!("{id}.jsonl")),
            format!("{line}\nnot json\n[1]\n"),
        )?;
        let cwd = if n == 4 { "/elsewhere" } else { CWD };
        let meta = json!({"type": "session_meta", "payload": {"cwd": cwd}});
        fs::write(
            codex.join(format!("rollout-x-{id}.jsonl")),
            format!("{meta}\n"),
        )?;
    }
    let state = json!({
        "panes": [{"id": "me", "provider": "claude"}, {"id": "you", "provider": "codex", "cwd": "/other"}],
        "sessions": {(ids.first().cloned().unwrap_or_default()): {"agentId": "me"}, (ids.get(1).cloned().unwrap_or_default()): {"agentId": "you"}},
        "lastSessionById": {"me": {"provider": "claude", "id": ids.get(2)}},
    });
    let jobs = [Job {
        pane: "you".into(),
        provider: Provider::Claude,
        cwd: Some("/other".into()),
        session: ids.get(3).cloned(),
    }];
    let script = "process.env.TZ = 'UTC'; const d = { claude: input.home + '/.claude', codex: input.home + '/.codex' }; const jobs = new Map([['you', { provider: 'claude', cwd: '/other', session: { conversation: input.busy } }]]); return ['claude', 'codex'].map(provider => lib.find({ state: input.state, jobs, agent: 'me', provider, cwd: input.cwd, d }).map(c => c.id).sort()).concat([lib.load({ session: input.busy, provider: 'claude', cwd: input.cwd }, d).events]);";
    let expected = recorded(
        "saved_sessions_are_found_like_the_javascript",
        "replay.cjs",
        script,
        &json!({"home": home.text(""), "state": state, "cwd": CWD, "busy": ids.get(3)}),
    )?;
    let state = state.as_object().cloned().unwrap_or_default();
    let mut ours = Vec::new();
    for provider in [Provider::Claude, Provider::Codex] {
        let want = Want {
            agent: "me",
            provider,
            cwd: CWD,
        };
        let mut found: Vec<String> = replay::find(&state, &jobs, want, &dirs, &now)
            .into_iter()
            .map(|c| c.id)
            .collect();
        found.sort();
        ours.push(json!(found));
    }
    let saved = replay::Saved {
        provider: Provider::Claude,
        session: ids.get(3).map_or("", String::as_str),
        cwd: CWD,
        model: None,
    };
    let loaded = replay::load(saved, &home.text(""), &dirs).map(|(_, replay)| replay.events);
    ours.push(json!(loaded));
    compare(&ours, &expected);
    Ok(())
}
