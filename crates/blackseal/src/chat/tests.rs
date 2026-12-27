#[cfg(unix)]
use std::fs;

use serde_json::{Map, Value, json};

use super::{Act, Chat, Event, Force, Image, Message, Place, Provider, Setup, Status, arguments};
#[cfg(unix)]
use crate::testing::Folder;
use crate::{
    testing::{Outcome, Random, recorded},
    text::tail,
};

fn strip(value: Value) -> Value {
    match value {
        Value::Object(map) => map
            .into_iter()
            .filter(|(_, value)| !value.is_null())
            .map(|(name, value)| (name, strip(value)))
            .collect::<Map<_, _>>()
            .into(),
        Value::Array(list) => list.into_iter().map(strip).collect(),
        other => other,
    }
}

struct Player {
    chat: Chat,
    now: i64,
    force: Option<Force>,
    steps: Vec<Value>,
    out: Vec<Value>,
    asks: Vec<Value>,
    calls: Vec<Value>,
}

impl Player {
    fn open(provider: Provider, setup: Setup) -> Outcome<Self> {
        let mut player = Self {
            chat: Chat::open(provider, setup),
            now: 0,
            force: None,
            steps: Vec::new(),
            out: Vec::new(),
            asks: Vec::new(),
            calls: Vec::new(),
        };
        player.settle(None)?;
        Ok(player)
    }

    fn settle(&mut self, note: Option<Value>) -> Outcome {
        let mut log = Vec::new();
        for act in self.chat.take() {
            log.push(match act {
                Act::Event(event) => {
                    if let Event::Ask { id, .. } = &event {
                        self.asks.push(id.clone());
                    }
                    serde_json::to_value(event)?
                }
                Act::Write(line) => {
                    if line.get("method").is_some() {
                        self.calls.extend(line.get("id").cloned());
                    }
                    json!({ "write": line })
                }
                Act::Interrupt => json!({ "kill": "SIGINT" }),
                Act::Terminate => json!({ "kill": "SIGTERM" }),
                Act::EndInput => json!({ "end": true }),
                Act::Force(force) => {
                    self.force = force;
                    let Some(force) = force else { continue };
                    let after = u64::try_from(force.after.as_millis())?;
                    json!({ "force": after })
                }
            });
        }
        log.extend(note);
        self.out.push(strip(log.into()));
        Ok(())
    }

    fn step(&mut self, op: &str, value: Value) -> Outcome {
        self.now += 7;
        let mut note = None;
        match op {
            "line" => self.chat.line(&value, self.now),
            "send" => {
                let images = value.get("images").and_then(Value::as_array);
                let images = images.into_iter().flatten().filter_map(Value::as_str);
                let text = value.get("text").and_then(Value::as_str);
                let message = Message {
                    text: text.unwrap_or_default().to_owned(),
                    images: images.map(Image::read).collect(),
                };
                note = Some(match self.chat.send(message) {
                    Ok(steered) => json!({ "steered": steered }),
                    Err(error) => json!({ "thrown": error }),
                });
            }
            "answer" => {
                let id = value.get(0).unwrap_or(&Value::Null);
                self.chat
                    .answer(id, value.get(1) == Some(&Value::Bool(true)), "");
            }
            "plan" => self.chat.set_plan(value == Value::Bool(true)),
            "ended" => self
                .chat
                .ended(tail(value.as_str().unwrap_or_default(), 800)),
            "fire" => {
                if let Some(force) = self.force.take() {
                    self.chat.forced(force.always);
                }
            }
            "interrupt" => self.chat.interrupt(),
            "close" => self.chat.close(),
            _ => self.chat.kill(),
        }
        self.steps.push(Value::Array(vec![op.into(), value]));
        self.settle(note)
    }
}

fn maybe(value: Value, random: &mut Random) -> Value {
    if random.below(5) == 0 {
        Value::Null
    } else {
        value
    }
}

fn number(random: &mut Random) -> Value {
    let number = random.below(900);
    maybe(json!(number), random)
}

fn words(random: &mut Random) -> String {
    match random.below(8) {
        0 => String::new(),
        1 => random.text().repeat(1 + random.below(40)),
        2 => "# tests 4\n# pass 3\n# fail 1\n\nnot ok 2 - broke 😀\n".to_owned(),
        3 => "\u{1b}[32mℹ tests 2 \u{1b}[0m\nℹ pass 2\nℹ fail 0\nℹ cancelled 0\n".to_owned(),
        4 => r#"{"content":[{"type":"text","text":"{\"receipt\":\"r1\"}"}]}"#.to_owned(),
        5 => "--- a\n+++ b\n@@ -1 +1 @@\n-old\n+new\n\n".to_owned(),
        _ => random
            .pick(&["one", "two\nthree", "  padded  ", "é 漢"])
            .to_owned(),
    }
}

fn path(random: &mut Random) -> &'static str {
    const PATHS: [&str; 5] = [
        "/work/repo/src/a.rs",
        "/work/repository/b",
        "/home/dash/notes.md",
        "relative",
        "",
    ];
    PATHS.get(random.below(5)).copied().unwrap_or_default()
}

fn blocks(random: &mut Random) -> Value {
    match random.below(5) {
        0 => Value::Null,
        1 => {
            json!([{ "type": "text", "text": words(random) }, { "type": "image" }, { "type": "text", "text": words(random) }])
        }
        2 => json!([]),
        _ => json!([{ "type": "text", "text": words(random) }]),
    }
}

fn input(random: &mut Random, tool: &str) -> Value {
    let (old, new) = (words(random), words(random));
    match tool {
        "Bash" => json!({ "command": words(random) }),
        "Edit" => json!({ "file_path": path(random), "old_string": old, "new_string": new }),
        "MultiEdit" => {
            json!({ "file_path": path(random), "edits": [{ "old_string": old, "new_string": new }, { "new_string": new }] })
        }
        "Write" => json!({ "file_path": path(random), "content": maybe(new.into(), random) }),
        "Read" => json!({ "file_path": path(random), "offset": number(random) }),
        "Grep" | "Glob" => {
            json!({ "pattern": old, "path": maybe(path(random).into(), random) })
        }
        "TodoWrite" => {
            let status = random.pick(&["pending", "in_progress", "completed"]);
            json!({ "todos": [{ "content": old, "activeForm": maybe(new.into(), random), "status": status }, { "content": "b", "status": "pending" }] })
        }
        "Agent" => json!({ "description": maybe(old.into(), random), "prompt": new }),
        _ => json!({ "n": 4, "blank": " ", "first": old, "query": new, "url": old }),
    }
}

const TOOLS: &[&str] = &[
    "Bash",
    "Edit",
    "MultiEdit",
    "Write",
    "Read",
    "Grep",
    "Glob",
    "TodoWrite",
    "Agent",
    "WebFetch",
    "WebSearch",
    "NotebookEdit",
    "mcp__blackseal__delegate",
    "mcp__a__b__c",
    "mcp____x",
    "Other",
];

fn claude(random: &mut Random) -> Value {
    let message = random.pick(&["m1", "m2", ""]);
    let usage = json!({
        "input_tokens": number(random), "output_tokens": number(random),
        "cache_read_input_tokens": number(random), "cache_creation_input_tokens": number(random),
    });
    let usage = maybe(usage, random);
    let parent = if random.below(12) == 0 {
        json!("t9")
    } else {
        Value::Null
    };
    let index = random.below(3);
    let tool = random.pick(&["t1", "t2", "t3"]);
    let name = random.pick(TOOLS);
    let stream = |event: Value| json!({ "type": "stream_event", "event": event, "parent_tool_use_id": parent });
    match random.below(20) {
        0 => {
            json!({ "type": "system", "subtype": "init", "session_id": random.pick(&["4ba19a6f-719b-486e-941b-f2e517e5d5c1", "bad"]), "model": random.pick(&["claude-opus-5-6[1m]", "claude-opus-5-6", "x-1m", "x-1mb", "no spaces allowed"]) })
        }
        1 => {
            json!({ "type": "system", "subtype": random.pick(&["compact_boundary", "status", "api_retry"]), "status": random.pick(&["compacting", "other"]) })
        }
        2 => json!({ "type": "rate_limit_event", "rate_limit_info": { "status": "allowed" } }),
        3 | 4 => stream(json!({ "type": "message_start", "message": { "id": message } })),
        5 | 6 => {
            let kind = random.pick(&["text", "thinking", "redacted_thinking", "tool_use"]);
            stream(
                json!({ "type": "content_block_start", "index": index, "content_block": { "type": kind, "id": tool, "name": name } }),
            )
        }
        7 | 8 => {
            let kind = random.pick(&["text_delta", "thinking_delta"]);
            stream(
                json!({ "type": "content_block_delta", "index": index, "delta": { "type": kind, "text": words(random), "thinking": words(random) } }),
            )
        }
        9 => stream(json!({ "type": "content_block_stop", "index": index })),
        10 => stream(json!({ "type": "message_delta", "usage": usage })),
        11 | 12 => {
            let content = json!([
                { "type": "thinking", "thinking": words(random) },
                { "type": "text", "text": words(random) },
                { "type": "tool_use", "id": tool, "name": name, "input": input(random, name) },
            ]);
            let start = random.below(3);
            let content: Vec<_> = content
                .as_array()
                .into_iter()
                .flatten()
                .skip(start)
                .collect();
            json!({ "type": "assistant", "message": { "id": message, "content": content, "usage": usage }, "parent_tool_use_id": parent })
        }
        13 | 14 => {
            let patch = json!([{ "oldStart": 3, "newStart": 4, "lines": [" a", "-b", "+c"] }]);
            let patch = if random.below(3) == 0 {
                patch
            } else {
                Value::Null
            };
            let content = if random.below(2) == 0 {
                json!(words(random))
            } else {
                blocks(random)
            };
            json!({ "type": "user", "parent_tool_use_id": parent, "tool_use_result": { "structuredPatch": patch, "exitCode": random.below(2) }, "message": { "content": [{ "type": "tool_result", "tool_use_id": tool, "content": content, "is_error": random.below(4) == 0 }] } })
        }
        15 => json!({ "type": "user", "isReplay": true, "message": { "content": blocks(random) } }),
        16 | 17 => {
            let subtype = random.pick(&["success", "success", "error_during_execution"]);
            let errors: &[&str] = if random.below(2) == 0 {
                &["a", "b"]
            } else {
                &[]
            };
            json!({ "type": "result", "subtype": subtype, "is_error": random.below(3) == 0, "result": words(random), "errors": errors, "num_turns": 1 + random.below(2), "modelUsage": {"claude-opus-5-6": {"contextWindow": 500_000}}, "usage": usage, "total_cost_usd": maybe(json!(0.125), random), "uuid": maybe(json!("u1"), random) })
        }
        18 => {
            json!({ "type": "control_request", "request_id": random.pick(&["a1", "a2"]), "request": { "subtype": "can_use_tool", "tool_name": name, "input": input(random, name), "decision_reason": words(random), "description": words(random) } })
        }
        _ => json!({ "type": "control_cancel_request", "request_id": random.pick(&["a1", "a2"]) }),
    }
}

fn codex_item(random: &mut Random) -> Value {
    let kind = random.pick(&[
        "userMessage",
        "agentMessage",
        "reasoning",
        "commandExecution",
        "commandExecution",
        "fileChange",
        "mcpToolCall",
        "dynamicToolCall",
        "webSearch",
        "imageView",
        "collabAgentToolCall",
        "plan",
        "contextCompaction",
        "unknown",
    ]);
    let action = random.pick(&["read", "search", "listFiles", "unknown"]);
    let action = json!({ "type": action, "path": path(random) });
    let actions = vec![action; random.below(3)];
    let change = json!({ "path": path(random), "kind": { "type": random.pick(&["add", "update"]) }, "diff": words(random) });
    let changes = vec![change; random.below(3)];
    let exit = random.pick(&["0", "0", "1", "-1"]).parse::<i64>().ok();
    let summary = if random.below(2) == 0 {
        vec!["one", "two"]
    } else {
        Vec::new()
    };
    let failure = if random.below(5) == 0 {
        json!({ "message": words(random) })
    } else {
        Value::Null
    };
    let result = match random.below(3) {
        0 => json!({ "receipt": "straight" }),
        _ => json!({ "content": blocks(random) }),
    };
    json!({
        "id": random.pick(&["i1", "i2"]), "type": kind, "text": words(random),
        "content": blocks(random), "summary": summary, "command": words(random),
        "commandActions": actions, "status": random.pick(&["completed", "failed", "declined", "inProgress"]),
        "aggregatedOutput": maybe(words(random).into(), random), "exitCode": maybe(json!(exit), random),
        "changes": changes, "server": random.pick(&["blackseal", "other"]), "tool": random.pick(&["delegate", "look"]),
        "arguments": input(random, "Other"), "error": failure, "result": maybe(result, random),
        "success": random.below(2) == 0, "query": words(random), "path": path(random),
        "prompt": maybe(words(random).into(), random),
    })
}

fn codex(random: &mut Random, calls: &mut Vec<Value>) -> Value {
    let turn = random.pick(&["u1", "u2", "u3"]);
    let note = |method: &str, params: Value| json!({ "method": method, "params": params });
    let request = |method: &str, id: usize, params: Value| json!({ "id": id, "method": method, "params": params });
    match random.below(22) {
        0..=5 if !calls.is_empty() => {
            let id = calls.remove(random.below(calls.len()));
            if random.below(6) == 0 {
                let error = json!({ "message": random.pick(&["", "no  such turn"]) });
                return json!({ "id": id, "error": error });
            }
            json!({ "id": id, "result": { "thread": { "id": "th1" }, "model": maybe(json!("gpt-5.6"), random), "turn": { "id": turn } } })
        }
        0..=6 => note("turn/started", json!({ "turn": { "id": turn } })),
        7 | 8 => note(
            "turn/completed",
            json!({ "turn": { "id": turn, "status": random.pick(&["completed", "completed", "interrupted"]) } }),
        ),
        9 | 10 => note("item/started", json!({ "item": codex_item(random) })),
        11 | 12 => note("item/completed", json!({ "item": codex_item(random) })),
        13 => {
            let method = random.pick(&[
                "item/agentMessage/delta",
                "item/reasoning/textDelta",
                "item/reasoning/summaryTextDelta",
                "item/reasoning/summaryPartAdded",
                "item/commandExecution/outputDelta",
            ]);
            note(
                method,
                json!({ "itemId": "i1", "delta": words(random), "threadId": random.pick(&["", "th1", "th2"]) }),
            )
        }
        14 => note(
            "turn/plan/updated",
            json!({ "plan": [{ "step": words(random), "status": random.pick(&["inProgress", "pending"]) }] }),
        ),
        15 => {
            let last = json!({ "inputTokens": number(random), "cachedInputTokens": number(random), "outputTokens": number(random), "totalTokens": number(random) });
            let total = json!({ "totalTokens": random.below(3) });
            let usage = json!({ "last": maybe(last, random), "total": maybe(total, random), "modelContextWindow": number(random) });
            note("thread/tokenUsage/updated", json!({ "tokenUsage": usage }))
        }
        16 => note(
            random.pick(&["model/rerouted", "error", "else"]),
            json!({ "toModel": "gpt-6", "willRetry": random.below(2) == 0, "error": { "message": words(random) } }),
        ),
        17 => {
            let method = random.pick(&[
                "item/commandExecution/requestApproval",
                "execCommandApproval",
                "item/fileChange/requestApproval",
                "applyPatchApproval",
                "else",
            ]);
            let command = if random.below(2) == 0 {
                json!(["ls", "-l"])
            } else {
                json!(words(random))
            };
            request(
                method,
                70 + random.below(3),
                json!({ "command": command, "reason": words(random), "grantRoot": maybe(path(random).into(), random) }),
            )
        }
        18 => request(
            "mcpServer/elicitation/request",
            80 + random.below(2),
            json!({ "mode": random.pick(&["form", "url"]), "serverName": maybe(json!("srv"), random), "message": words(random),
                "requestedSchema": { "properties": { "a": { "type": "boolean" }, "b": { "type": "string", "default": "x" }, "c": { "type": "string" } }, "required": [random.pick(&["a", "b", "c"])] } }),
        ),
        19 => {
            let files = json!({ "write": [path(random)], "read": [path(random)], "entries": [{ "path": { "path": path(random) } }, { "path": { "pattern": "*.rs" } }] });
            let wanted = json!({ "fileSystem": maybe(files, random), "network": { "enabled": random.below(2) == 0 } });
            request(
                "item/permissions/requestApproval",
                90,
                json!({ "permissions": maybe(wanted, random), "reason": words(random) }),
            )
        }
        _ => json!({ "id": 999, "result": {} }),
    }
}

fn antigravity(random: &mut Random) -> Value {
    let usage = json!({
        "input_tokens": number(random), "output_tokens": number(random), "thinking_tokens": number(random),
        "cache_read_tokens": number(random), "total_tokens": number(random),
    });
    let usage = maybe(usage, random);
    let index = random.below(4);
    let index = maybe(json!(index), random);
    match random.below(9) {
        0 => {
            json!({ "event": "init", "conversation_id": "c1", "init": { "model": maybe(json!("gemini"), random) } })
        }
        1 => {
            json!({ "event": "step_update", "step_update": { "conversation_id": "c1", "step_index": index, "step_type": "user_input" } })
        }
        2..=4 => json!({ "event": "step_update", "step_update": {
            "conversation_id": "c1", "step_index": index, "step_type": "agent_response", "usage": usage,
            "state": random.pick(&["DONE", "ACTIVE"]), "thinking_delta": words(random), "text_delta": words(random),
        } }),
        5 | 6 => {
            let output = match random.below(3) {
                0 => json!({ "content": [{ "type": "text", "text": r#"{"receipt":"r2"}"# }] }),
                1 => Value::Null,
                _ => json!(words(random)),
            };
            let params = match random.below(6) {
                0 => json!({ "ServerName": "blackseal", "ToolName": "delegate" }),
                1 => json!({ "server": "blackseal", "tool_name": "delegate" }),
                2 => json!({ "CommandLine": words(random) }),
                3 => json!({ "AbsolutePath": path(random), "Query": words(random) }),
                4 => json!({ "SearchPath": words(random) }),
                _ => input(random, "Other"),
            };
            let name = random.pick(&[
                "run_command",
                "view_file",
                "list_dir",
                "call_mcp_tool",
                "mcp_blackseal_delegate",
                "mcp__blackseal__delegate",
                "",
            ]);
            let state = random.pick(&["DONE", "DONE", "ACTIVE", "ERROR", "STATE_CANCELLED"]);
            json!({ "event": "step_update", "step_update": {
                "conversation_id": "c1", "step_index": index, "step_type": "tool", "tool_name": name, "state": state,
                "tool_info": { "name": "spare", "parameters": params, "output": output },
            } })
        }
        _ => {
            let status = random.pick(&["SUCCESS", "SUCCESS", "ERROR", ""]);
            json!({ "event": "result", "conversation_id": maybe(json!("c1"), random), "result": { "status": status, "error": maybe(json!("went wrong"), random), "usage": usage } })
        }
    }
}

fn setup(random: &mut Random) -> (Setup, Value) {
    let mut flag = |value: &str| (random.below(2) == 0).then(|| value.to_owned());
    let mut setup = Setup {
        place: Place {
            cwd: "/work/repo".to_owned(),
            home: "/home/dash".to_owned(),
        },
        session: flag("s1"),
        title: flag("A title"),
        model: flag("opus[1m]"),
        effort: flag("high"),
        fast: flag("").is_some(),
        permission_mode: flag("acceptEdits"),
        config_model: flag("gpt-5.6"),
        ..Setup::default()
    };
    let mut args = Vec::new();
    if let Some(mode) = &setup.permission_mode {
        args.extend(["--permission-mode".to_owned(), mode.clone()]);
    }
    if let Some(model) = &setup.config_model {
        args.extend(["--model".to_owned(), model.clone()]);
    }
    for name in ["sandbox_mode", "approval_policy"] {
        if random.below(2) == 0 {
            setup.config.insert(name.to_owned(), json!("never"));
            args.extend(["-c".to_owned(), format!("{name}=\"never\"")]);
        }
    }
    let options = json!({
        "exe": "x", "args": args, "cwd": "/work/repo", "session": setup.session, "title": setup.title,
        "model": setup.model, "effort": setup.effort, "fast": setup.fast,
    });
    (setup, options)
}

fn wander(provider: Provider, random: &mut Random) -> Outcome<(Value, Value)> {
    let (setup, mut options) = setup(random);
    let args = options.get("args").cloned().unwrap_or_default();
    let args: Vec<String> = serde_json::from_value(args)?;
    let launched = arguments(provider, &args, &setup);
    let name = match provider {
        Provider::Claude => "claude",
        Provider::Codex => "codex",
        Provider::Antigravity => "antigravity",
    };
    if let Some(options) = options.as_object_mut() {
        options.insert("provider".to_owned(), json!(name));
    }
    let mut player = Player::open(provider, setup)?;
    for _ in 0..60 {
        let (op, value) = match random.below(40) {
            0..=4 => {
                let images: &[&str] = if random.below(4) == 0 {
                    &["/none/a.png"]
                } else {
                    &[]
                };
                ("send", json!({ "text": words(random), "images": images }))
            }
            5 => ("interrupt", Value::Null),
            6 => ("plan", json!(random.below(2) == 0)),
            7..=9 => {
                let id = player.asks.pop().unwrap_or(json!("none"));
                ("answer", json!([id, random.below(2) == 0]))
            }
            10 => ("fire", Value::Null),
            11 if random.below(6) == 0 => ("ended", json!(words(random))),
            12 if random.below(6) == 0 => ("close", Value::Null),
            13 if random.below(6) == 0 => ("kill", Value::Null),
            _ if player.chat.base.ended => continue,
            _ => {
                let line = match provider {
                    Provider::Claude => claude(random),
                    Provider::Codex => codex(random, &mut player.calls),
                    Provider::Antigravity => antigravity(random),
                };
                ("line", line)
            }
        };
        player.step(op, value)?;
    }
    let script = json!({ "options": options, "steps": player.steps });
    Ok((script, json!({ "launched": launched, "out": player.out })))
}

fn compare(name: &str, provider: Provider) -> Outcome {
    let mut random = Random(0x9e37_79b9_7f4a_7c15);
    for _ in 0..30 {
        let mut scripts = Vec::new();
        let mut mine = Vec::new();
        for _ in 0..8 {
            let (script, out) = wander(provider, &mut random)?;
            scripts.push(script);
            mine.push(out);
        }
        let theirs = recorded(name, &scripts.clone().into())?;
        let theirs = theirs.as_array().cloned().unwrap_or_default();
        assert_eq!(theirs.len(), mine.len());
        for ((script, theirs), mine) in scripts.iter().zip(theirs).zip(mine) {
            let theirs = strip(theirs);
            assert_eq!(theirs.get("launched"), mine.get("launched"));
            let steps = script.get("steps").and_then(Value::as_array);
            let steps = std::iter::once(None).chain(steps.into_iter().flatten().map(Some));
            let outs = |of: &Value| of.get("out").and_then(Value::as_array).cloned();
            let pairs = outs(&theirs)
                .into_iter()
                .flatten()
                .zip(outs(&mine).into_iter().flatten());
            for (at, (step, (theirs, mine))) in steps.zip(pairs).enumerate() {
                assert_eq!(theirs, mine, "step {at}: {step:?}");
            }
        }
    }
    Ok(())
}

#[test]
fn claude_streams_match_the_recording() -> Outcome {
    compare("claude_streams", Provider::Claude)
}

#[test]
fn codex_streams_match_the_recording() -> Outcome {
    compare("codex_streams", Provider::Codex)
}

#[test]
fn antigravity_streams_match_the_recording() -> Outcome {
    compare("antigravity_streams", Provider::Antigravity)
}

#[cfg(unix)]
#[test]
fn claude_images_are_sent_as_data() -> Outcome {
    let folder = Folder::new()?;
    let (good, bad) = (folder.file("a.JPG"), folder.file("b.txt"));
    fs::write(&good, [1, 2, 3])?;
    fs::write(&bad, "no")?;
    let mut player = Player::open(Provider::Claude, Setup::default())?;
    player.step("send", json!({ "text": "look", "images": [good, bad] }))?;
    let script = json!([{ "options": { "provider": "claude", "exe": "x", "args": [] }, "steps": player.steps }]);
    let theirs = recorded("claude_images_are_sent_as_data", &script)?;
    let theirs = theirs.pointer("/0/out").cloned().map(strip);
    assert_eq!(theirs, Some(player.out.into()));
    Ok(())
}

#[test]
fn claude_native_subagents_track_steps_and_finish() {
    let mut chat = Chat::open(
        Provider::Claude,
        Setup {
            place: Place {
                cwd: "/repo".into(),
                home: "/home".into(),
            },
            ..Setup::default()
        },
    );
    let _ = chat.send(Message {
        text: "audit repo".into(),
        images: Vec::new(),
    });
    let _ = chat.take();
    let _ = chat.take_children();
    chat.line(
        &json!({
            "type": "assistant",
            "message": {
                "id": "m1",
                "content": [{
                    "type": "tool_use",
                    "id": "t_sub1",
                    "name": "Agent",
                    "input": {
                        "subagent_type": "Explore",
                        "description": "Scan store module",
                        "model": "haiku"
                    }
                }]
            }
        }),
        100,
    );
    let started = chat.take_children();
    assert!(started.is_some());
    assert_eq!(chat.native_children().len(), 1);
    assert_eq!(
        chat.native_children().first().map(|c| c.name.as_str()),
        Some("Explore")
    );
    assert_eq!(
        chat.native_children().first().map(|c| c.source),
        Some("claude")
    );
    chat.line(
        &json!({
            "type": "assistant",
            "parent_tool_use_id": "t_sub1",
            "message": {
                "id": "m2",
                "content": [{
                    "type": "tool_use",
                    "id": "t_read1",
                    "name": "Read",
                    "input": { "file_path": "src/store.rs" }
                }]
            }
        }),
        150,
    );
    assert!(chat.take_children().is_some());
    assert_eq!(
        chat.native_children().first().map(|c| c.step.as_str()),
        Some("Read src/store.rs")
    );
    chat.line(
        &json!({
            "type": "user",
            "message": {
                "content": [{
                    "type": "tool_result",
                    "tool_use_id": "t_sub1",
                    "content": "all clear"
                }]
            }
        }),
        200,
    );
    assert!(chat.take_children().is_some());
    assert_eq!(
        chat.native_children().first().map(|c| c.status),
        Some(Status::Done)
    );
    assert_eq!(
        chat.native_children()
            .first()
            .and_then(|c| c.output.as_deref()),
        Some("all clear")
    );
}

#[test]
fn codex_native_subagents_track_agents_states() {
    let mut chat = Chat::open(Provider::Codex, Setup::default());
    let _ = chat.send(Message {
        text: "parallel check".into(),
        images: Vec::new(),
    });
    let _ = chat.take();
    let _ = chat.take_children();
    chat.item(
        &json!({
            "id": "c1",
            "type": "collabAgentToolCall",
            "tool": "spawnAgent",
            "prompt": "Check Windows build",
            "receiverThreadIds": ["th-1"],
            "agentsStates": {
                "th-1": {
                    "nickname": "WinCheck",
                    "status": "running",
                    "message": "Inspecting workflow"
                }
            },
            "status": "inProgress"
        }),
        100,
    );
    assert!(chat.take_children().is_some());
    assert_eq!(chat.native_children().len(), 1);
    assert_eq!(
        chat.native_children().first().map(|c| c.name.as_str()),
        Some("WinCheck")
    );
    assert_eq!(
        chat.native_children().first().map(|c| c.step.as_str()),
        Some("Inspecting workflow")
    );
    chat.item(
        &json!({
            "id": "c1",
            "type": "collabAgentToolCall",
            "tool": "wait",
            "receiverThreadIds": ["th-1"],
            "agentsStates": {
                "th-1": {
                    "nickname": "WinCheck",
                    "status": "completed",
                    "message": "Workflow clean"
                }
            },
            "status": "completed"
        }),
        250,
    );
    assert!(chat.take_children().is_some());
    assert_eq!(
        chat.native_children().first().map(|c| c.status),
        Some(Status::Done)
    );
}

#[test]
fn codex_subagent_activity_tracks_all_children_and_ignores_empty_wait() {
    let mut chat = Chat::open(Provider::Codex, Setup::default());
    let _ = chat.send(Message {
        text: "pick colors".into(),
        images: Vec::new(),
    });
    let _ = chat.take();
    let _ = chat.take_children();
    for (tid, path) in [
        ("01a2b925-4816-7092-9b85-fb6ff4c824f8", "/root/astra_1"),
        ("01a2b925-518f-78a1-a200-7ff76a24224f", "/root/astra_2"),
        ("01a2b925-5b13-7ab3-b196-e34a89bffc65", "/root/astra_3"),
    ] {
        chat.item(
            &json!({
                "type": "SubAgentActivity",
                "model": "gpt-6.3-astra",
                "id": tid,
                "kind": "started",
                "agent_thread_id": tid,
                "agent_path": path
            }),
            100,
        );
    }
    chat.item(
        &json!({
            "type": "CollabAgentToolCall",
            "id": "call_wait_1",
            "tool": "wait",
            "status": "completed",
            "receiver_thread_ids": [],
            "agents_states": {}
        }),
        120,
    );
    chat.item(
        &json!({
            "type": "SubAgentActivity",
            "id": "subagent-completed-1",
            "kind": "completed",
            "agent_thread_id": "01a2b925-4816-7092-9b85-fb6ff4c824f8",
            "agent_path": "/root/astra_1"
        }),
        150,
    );
    assert!(chat.take_children().is_some());
    assert_eq!(chat.native_children().len(), 3);
    let names: Vec<&str> = chat.native_children().iter().map(|c| c.name.as_str()).collect();
    assert_eq!(names, vec!["astra_1", "astra_2", "astra_3"]);
    assert_eq!(
        chat.native_children().first().map(|c| c.status),
        Some(Status::Done)
    );
    assert_eq!(
        chat.native_children().get(1).map(|c| c.status),
        Some(Status::Running)
    );
}

#[test]
fn gemini_native_subagents_isolate_child_steps_and_alias_conversation_id() {
    let mut chat = Chat::open(Provider::Antigravity, Setup::default());
    let _ = chat.send(Message {
        text: "research".into(),
        images: Vec::new(),
    });
    let _ = chat.take();
    let _ = chat.take_children();
    chat.line(
        &json!({
            "event": "init",
            "conversation_id": "root-1",
            "init": { "model": "gemini-helium" }
        }),
        10,
    );
    let _ = chat.take();
    chat.line(
        &json!({
            "event": "step_update",
            "step_update": {
                "conversation_id": "root-1",
                "step_index": 1,
                "step_type": "tool",
                "tool_name": "invoke_subagent",
                "state": "DONE",
                "tool_info": {
                    "name": "invoke_subagent",
                    "parameters": {
                        "Role": "Codebase Researcher",
                        "Prompt": "Find parser hooks",
                        "Model": "flash"
                    },
                    "output": { "conversationId": "sub-conv-99" }
                }
            }
        }),
        50,
    );
    let _ = chat.take();
    assert!(chat.take_children().is_some());
    assert_eq!(
        chat.native_children().first().map(|c| c.id.as_str()),
        Some("sub-conv-99")
    );
    assert_eq!(
        chat.native_children().first().map(|c| c.name.as_str()),
        Some("Codebase Researcher")
    );
    assert_eq!(
        chat.native_children().first().map(|c| c.source),
        Some("gemini")
    );
    chat.line(
        &json!({
            "event": "step_update",
            "step_update": {
                "conversation_id": "sub-conv-99",
                "step_index": 1,
                "step_type": "tool",
                "tool_name": "grep_search",
                "state": "RUNNING",
                "tool_info": {
                    "name": "grep_search",
                    "parameters": { "Query": "collabAgentToolCall" }
                }
            }
        }),
        90,
    );
    assert!(chat.take().is_empty());
    assert!(chat.take_children().is_some());
    assert_eq!(
        chat.native_children().first().map(|c| c.step.as_str()),
        Some("Grep collabAgentToolCall")
    );
    chat.line(
        &json!({
            "event": "step_update",
            "step_update": {
                "conversation_id": "root-1",
                "step_index": 2,
                "step_type": "tool",
                "tool_name": "manage_subagents",
                "state": "DONE",
                "tool_info": {
                    "name": "manage_subagents",
                    "parameters": {
                        "Action": "kill",
                        "ConversationIds": ["sub-conv-99"]
                    }
                }
            }
        }),
        140,
    );
    assert!(chat.take_children().is_some());
    assert_eq!(
        chat.native_children().first().map(|c| c.status),
        Some(Status::Done)
    );
}
