#![cfg(unix)]

use std::{fmt::Write, fs, path::Path};

use blackseal::{
    ledger::{Meter, Sources},
    models::{self, Models},
    names, openrouter,
    process::Environment,
    task_usage::{self, Begin, Session},
    testing::{Folder, Outcome, Random, mask, recorded},
    trends,
    usage::Provider,
};
use jiff::tz::TimeZone;
use serde_json::{Value, json};

const EASTERN: &str = "EST5EDT,M3.2.0,M11.1.0";

fn any<'a>(random: &mut Random, from: &'a [Value]) -> &'a Value {
    from.get(random.below(from.len())).unwrap_or(&Value::Null)
}

fn object(random: &mut Random, fields: &[(&str, &[Value])]) -> Value {
    let mut out = serde_json::Map::new();
    for (name, from) in fields {
        if random.below(8) > 0 {
            out.insert((*name).into(), any(random, from).clone());
        }
    }
    out.into()
}

fn same(left: &Value, right: &Value) {
    match (left.as_array(), right.as_array()) {
        (Some(one), Some(two)) => {
            assert_eq!(one.len(), two.len());
            for (at, (one, two)) in one.iter().zip(two).enumerate() {
                assert_eq!(one, two, "case {at}");
            }
        }
        _ => assert_eq!(left, right),
    }
}

fn line(random: &mut Random) -> (Provider, Value) {
    let numbers = [json!(0), json!(3), json!(70), json!("4"), Value::Null];
    let times = [
        json!("2100-01-02T03:04:05.000Z"),
        json!("2100-06-30T23:59:59Z"),
        json!("2000-01-01T00:00:00Z"),
        json!("nope"),
    ];
    let ids = [json!("a"), json!("b"), json!("g:a"), json!(1), json!("")];
    let mut usage = || {
        object(
            random,
            &[
                ("input_tokens", &numbers),
                ("cached_input_tokens", &numbers),
                ("cache_read_input_tokens", &numbers),
                ("cache_creation_input_tokens", &numbers),
                ("output_tokens", &numbers),
            ],
        )
    };
    let (first, second) = (usage(), usage());
    let message = object(random, &[("id", &ids), ("usage", &[first, Value::Null])]);
    let total = object(random, &[("total_tokens", &numbers)]);
    let info = object(
        random,
        &[
            ("last_token_usage", &[second]),
            ("total_token_usage", &[total]),
        ],
    );
    let rates = object(random, &[("primary", &numbers), ("secondary", &numbers)]);
    let payload = object(
        random,
        &[
            (
                "type",
                &[json!("token_count"), json!("token_count"), json!("x")],
            ),
            ("info", &[info]),
            ("rate_limits", &[rates, Value::Null]),
        ],
    );
    let loose = [
        json!(0),
        json!(5),
        json!("8"),
        json!("x"),
        Value::Null,
        json!(40),
    ];
    let tokens = object(
        random,
        &[
            ("input", &loose),
            ("cached", &loose),
            ("output", &loose),
            ("thoughts", &loose),
        ],
    );
    let kinds = [
        json!("assistant"),
        json!("event_msg"),
        json!("gemini"),
        json!("x"),
    ];
    let value = object(
        random,
        &[
            ("timestamp", &times),
            ("type", &kinds),
            ("message", &[message]),
            ("payload", &[payload]),
            ("tokens", &[tokens, Value::Null]),
            ("id", &ids),
            ("provider", &[json!("gemini"), json!("other")]),
            ("kind", &[json!("gemini_usage"), json!("other")]),
            ("input", &loose),
            ("cached", &loose),
            ("output", &loose),
        ],
    );
    let provider = Provider::ALL.get(random.below(3)).copied();
    (provider.unwrap_or(Provider::Claude), value)
}

#[test]
fn ledger_matches_the_javascript() -> Outcome {
    let mut random = Random(11);
    let lines: Vec<(Provider, Value)> = (0..600).map(|_| line(&mut random)).collect();
    let temp = Folder::new()?;
    let dirs = ["c/projects/p", "x/sessions", "home/.gemini/tmp/q/chats"];
    for dir in dirs {
        fs::create_dir_all(temp.file(dir))?;
    }
    let text: String = lines
        .iter()
        .map(|(_, line)| format!("{line}\n"))
        .chain(["broken\n".into(), "{\"unfinished\":".into()])
        .collect();
    let zone = TimeZone::UTC;
    let today = jiff::Timestamp::now().to_zoned(zone.clone()).date();
    let dated = format!(
        "x/sessions/{}/{:02}/{:02}",
        today.year(),
        today.month(),
        today.day()
    );
    mask(dated.clone());
    fs::create_dir_all(temp.file(&dated))?;
    let files = [
        "c/projects/p/a.jsonl".to_owned(),
        format!("{dated}/b.jsonl"),
        "home/.gemini/tmp/q/chats/c.jsonl".to_owned(),
        "g.jsonl".to_owned(),
    ];
    let named: Vec<_> = lines
        .iter()
        .map(|(provider, line)| json!([provider.name(), line]))
        .collect();
    let script = "const fs = require('fs'); process.env.TZ = 'UTC'; process.env.HOME = input.root + '/home'; process.env.CLAUDE_CONFIG_DIR = input.root + '/c'; process.env.CODEX_HOME = input.root + '/x'; delete require.cache[require.resolve(process.argv[1])]; const fresh = require(process.argv[1]); const m = fresh.meter(() => {}, () => {}), c = { codex: {}, claude: {}, gemini: {} }; for (const [p, l] of input.lines) { try { m.ingest(p, l, c[p]); } catch {} } const t = fresh.meter(() => {}, () => {}, { geminiFile: input.root + '/g.jsonl' }); await new Promise(r => setTimeout(r, 20)); for (const f of input.files) fs.writeFileSync(input.root + '/' + f, input.text); t.tick(); t.tick(); return [m.stats, t.stats];";
    let expected = recorded(
        "ledger_matches_the_javascript",
        "ledger.cjs",
        script,
        &json!({ "lines": named, "root": temp.text(""), "files": files, "text": text }),
    )?;
    let since = |at: usize| {
        expected
            .pointer(&format!("/{at}/since"))
            .and_then(Value::as_i64)
    };
    let mut meter = Meter::new(since(0).unwrap_or_default());
    let mut last = [None, None, None];
    for (provider, line) in &lines {
        let at = Provider::ALL.iter().position(|p| p == provider);
        if let Some(last) = at.and_then(|at| last.get_mut(at)) {
            meter.ingest(*provider, line, last, &zone);
        }
    }
    let sources = Sources {
        claude: temp.file("c/projects"),
        codex: temp.file("x/sessions"),
        gemini: temp.file("home/.gemini/tmp"),
        gemini_file: Some(temp.file("g.jsonl")),
    };
    let mut ticked = Meter::new(since(1).unwrap_or_default());
    let now = jiff::Timestamp::now().as_millisecond();
    ticked.tick(&sources, now, &zone);
    ticked.tick(&sources, now, &zone);
    same(&json!([meter.stats(), ticked.stats()]), &expected);
    Ok(())
}

fn reset_times() -> [Value; 6] {
    [
        json!("2026-12-22T06:46:46Z"),
        json!("2026-12-01T00:00:00Z"),
        json!("2026-12-30"),
        json!(1_800_000_000),
        json!("x"),
        Value::Null,
    ]
}

fn gemini_payloads(random: &mut Random) -> Vec<Value> {
    let share = [
        json!(0),
        json!(0.9613),
        json!(0.5),
        json!(1.5),
        json!(-1),
        json!("0.25"),
        Value::Null,
    ];
    let resets = reset_times();
    let marks = [
        json!("5h"),
        json!("weekly"),
        json!("7d"),
        json!("g-5h"),
        json!("Week"),
        json!(1),
    ];
    let payloads: Vec<Value> = (0..300)
        .map(|_| {
            let buckets: Vec<Value> = (0..random.below(4))
                .map(|_| {
                    object(
                        random,
                        &[
                            ("window", &marks),
                            ("id", &marks),
                            ("remaining_fraction", &share),
                            ("reset_time", &resets),
                        ],
                    )
                })
                .collect();
            let names = [json!("Gemini Models"), json!("Other")];
            let group = object(random, &[("name", &names), ("buckets", &[json!(buckets)])]);
            json!({ "command": { "data": { "groups": [{}, group] } } })
        })
        .collect();
    payloads
}

fn limit_records(random: &mut Random) -> Vec<(i64, Value)> {
    let resets = reset_times();
    let used = [
        json!(0),
        json!(10),
        json!(10),
        json!(55.5),
        json!(120),
        json!("7"),
        Value::Null,
    ];
    let spans = [
        json!(300),
        json!(10080),
        json!("300"),
        json!(100),
        json!(0),
        json!(2000),
    ];
    let records: Vec<(i64, Value)> = (0..300)
        .map(|at| {
            let mut limits = || {
                let window = object(
                    random,
                    &[
                        ("used_percent", &used),
                        ("window_minutes", &spans),
                        ("resets_at", &resets),
                    ],
                );
                object(
                    random,
                    &[
                        ("primary", &[window.clone(), Value::Null]),
                        ("secondary", &[window]),
                    ],
                )
            };
            let (claude, gemini) = (limits(), limits());
            let stats = json!({ "claude": { "limits": claude }, "gemini": { "limits": gemini } });
            (1_790_000_000_000 + at * 3_000_000, stats)
        })
        .collect();
    records
}

const DAMAGED: &str = "[null, 7, \"x\", {}]";

#[test]
fn trends_match_the_javascript() -> Outcome {
    let mut random = Random(23);
    let zone = TimeZone::posix(EASTERN)?;
    let lines: Vec<(Provider, Value)> = (0..500).map(|_| line(&mut random)).collect();
    let payloads = gemini_payloads(&mut random);
    let records = limit_records(&mut random);
    let temp = Folder::new()?;
    let env = json!({ "CLAUDE_CONFIG_DIR": "/c", "CODEX_HOME": "" });
    fs::create_dir_all(temp.file("c/p"))?;
    let mut session = String::new();
    for at in 0..400 {
        let (month, day) = if at % 14 < 12 {
            (10, 20 + at % 14)
        } else {
            (11, at % 14 - 11)
        };
        let line = json!({ "type": "assistant", "timestamp": format!("2026-{month}-{day:02}T{:02}:30:00Z", at % 24), "message": { "id": format!("m{at}"), "usage": { "input_tokens": at, "cache_read_input_tokens": 3, "output_tokens": 1 } } });
        writeln!(session, "{line}")?;
    }
    fs::write(temp.file("c/p/s.jsonl"), session)?;
    let now = 1_793_718_000_000_i64;
    let named: Vec<_> = lines
        .iter()
        .map(|(provider, line)| json!([provider.name(), line]))
        .collect();
    fs::write(temp.file("js.json"), DAMAGED)?;
    let script = "process.env.TZ = 'America/New_York'; const seen = { claude: new Set(), codex: {}, gemini: new Set() }; const tokens = input.lines.map(([p, l]) => { try { return lib.tokens(p, l, seen[p]); } catch { return null; } }); const limits = input.payloads.map(p => lib.parseGeminiLimits(p, input.at)); const log = lib.limitLog(input.log); for (const [now, stats] of input.records) log.record(stats, now); log.save(); const trend = await lib.scan({ days: 20, now: input.now, dir: { claude: input.root + '/c', codex: '/none', gemini: [] } }); const last = input.records.at(-1); const summary = input.records.slice(-60).map(([now, stats]) => lib.summarize(trend, log.rows(), stats, now)); return { tokens, limits, rows: log.rows(), trend, summary, dirs: lib.dirs(input.env, '/h', { geminiUsage: '/u' }) };";
    let at = 1_796_000_000_000_i64;
    let expected = recorded(
        "trends_match_the_javascript",
        "trends.cjs",
        script,
        &json!({ "lines": named, "payloads": payloads, "records": records, "log": temp.text("js.json"), "root": temp.text(""), "now": now, "at": at, "env": env }),
    )?;
    let part = |name: &str| expected.get(name).cloned().unwrap_or_default();
    let mut seen = [(); 3].map(|()| trends::Seen::default());
    let tokens: Vec<Value> = lines
        .iter()
        .map(|(provider, line)| {
            let index = Provider::ALL.iter().position(|p| p == provider);
            let found = index
                .and_then(|index| seen.get_mut(index))
                .and_then(|seen| trends::tokens(*provider, line, seen));
            found.map_or(Value::Null, |found| json!(found))
        })
        .collect();
    let numbers = |list: &Value| -> Vec<Option<f64>> {
        list.as_array()
            .into_iter()
            .flatten()
            .map(Value::as_f64)
            .collect()
    };
    assert_eq!(numbers(&json!(tokens)), numbers(&part("tokens")));
    let limits: Vec<_> = payloads
        .iter()
        .map(|payload| trends::parse_gemini_limits(payload, 1.796e12, &zone))
        .collect();
    same(&json!(limits), &part("limits"));
    fs::write(temp.file("rust.json"), DAMAGED)?;
    let mut log = trends::LimitLog::open(&temp.file("rust.json"), trends::KEEP_DAYS);
    for (now, stats) in &records {
        log.record(stats, *now);
    }
    log.save()?;
    same(&json!(log.rows()), &part("rows"));
    assert_eq!(
        fs::read_to_string(temp.file("rust.json"))?,
        fs::read_to_string(temp.file("js.json"))?
    );
    let dirs = |dirs: trends::Dirs| json!({ "claude": dirs.claude, "codex": dirs.codex, "gemini": dirs.gemini });
    let var = |name: &str| env.get(name).and_then(Value::as_str).map(Into::into);
    assert_eq!(
        dirs(trends::dirs(var, Path::new("/h"), Some(Path::new("/u")))),
        part("dirs")
    );
    let found = trends::Dirs {
        claude: temp.file("c"),
        codex: "/none".into(),
        gemini: Vec::new(),
    };
    let trend = trends::scan(20, now, &zone, found, temp.file("cache")).ok_or("no trend")?;
    assert_eq!(json!(trend), part("trend"));
    let summary: Vec<_> = records
        .iter()
        .skip(records.len() - 60)
        .map(|(now, stats)| trends::summarize(&trend, log.rows(), stats, *now, &zone))
        .collect();
    same(&json!(summary), &part("summary"));
    Ok(())
}

fn key_replies(random: &mut Random) -> Vec<Value> {
    let money = [
        json!(0),
        json!(10),
        json!(15.25),
        json!(-2),
        json!("40"),
        json!("x"),
        json!(""),
        json!(true),
        Value::Null,
    ];
    let replies: Vec<Value> = (0..300)
        .map(|_| {
            let labels = [json!("Blackseal"), json!("  "), json!(" a "), json!(4)];
            let data = object(
                random,
                &[
                    ("label", &labels),
                    ("limit", &money),
                    ("limit_remaining", &money),
                    ("limit_reset", &labels),
                    ("usage", &money),
                    ("usage_daily", &money),
                    ("usage_weekly", &money),
                    ("usage_monthly", &money),
                    ("is_free_tier", &money),
                ],
            );
            let credits = object(
                random,
                &[("total_credits", &money), ("total_usage", &money)],
            );
            let message = [json!("bad thing"), json!(""), json!(7)];
            let error = object(random, &[("message", &message)]);
            let body = object(
                random,
                &[("data", &[data, Value::Null]), ("error", &[error])],
            );
            let status = [
                json!(200),
                json!(200),
                json!(200),
                json!(401),
                json!(403),
                json!(500),
            ];
            let key = json!([any(random, &status), body.to_string()]);
            let extra = json!([any(random, &status), json!({ "data": credits }).to_string()]);
            let garbled = [json!("nope"), json!("null"), json!("[1]"), json!("5")];
            let key = if random.below(10) == 0 {
                json!([200, any(random, &garbled)])
            } else {
                key
            };
            json!([key, extra])
        })
        .collect();
    replies
}

#[test]
fn openrouter_matches_the_javascript() -> Outcome {
    let mut random = Random(37);
    let amounts = [
        json!(0),
        json!(0.001),
        json!(0.01),
        json!(0.015),
        json!(1.005),
        json!("25.5"),
        json!(""),
        json!("  "),
        json!(-5),
        json!("abc"),
        json!(true),
        json!(false),
        json!([]),
        json!([7]),
        json!({}),
        json!(1_000_000),
        json!(1_000_001),
        Value::Null,
    ];
    let periods = [
        json!("daily"),
        json!("weekly"),
        json!("monthly"),
        json!("total"),
        json!("bogus"),
        json!(1),
    ];
    let inputs: Vec<Value> = (0..300)
        .map(|_| object(&mut random, &[("amount", &amounts), ("period", &periods)]))
        .chain([Value::Null, json!(3), json!("x"), json!([])])
        .collect();
    let replies = key_replies(&mut random);
    let script = "const budgets = input.inputs.map(i => { try { return lib.validBudget(i); } catch (e) { return e.message; } }); const out = []; for (const [index, [key, credits]] of input.replies.entries()) { let status; try { status = await lib.fetchStatus('k', async url => { const [code, text] = url.endsWith('/key') ? key : credits; return { ok: code < 300, status: code, text: async () => text }; }); } catch (e) { out.push(e.message); continue; } status.at = 5; const budget = budgets[index]; out.push([status, lib.summarize(status, typeof budget === 'string' ? null : budget)]); } return { budgets, out };";
    let expected = recorded(
        "openrouter_matches_the_javascript",
        "openrouter.cjs",
        script,
        &json!({ "inputs": inputs, "replies": replies }),
    )?;
    let budgets: Vec<_> = inputs.iter().map(openrouter::valid_budget).collect();
    let shown: Vec<Value> = budgets
        .iter()
        .map(|budget| match budget {
            Ok(budget) => json!(budget),
            Err(error) => json!(error.to_string()),
        })
        .collect();
    same(
        &json!(shown),
        expected.get("budgets").unwrap_or(&Value::Null),
    );
    let out: Vec<Value> = replies
        .iter()
        .zip(&budgets)
        .map(|(reply, budget)| {
            let status = openrouter::fetch_status("k", 5, |call| {
                let at = usize::from(!call.url.ends_with("/key"));
                let part = |of: usize| reply.get(at).and_then(|reply| reply.get(of));
                Ok(openrouter::Reply {
                    status: part(0)
                        .and_then(Value::as_u64)
                        .and_then(|code| u16::try_from(code).ok())
                        .unwrap_or(0),
                    text: part(1)
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned(),
                })
            });
            match status {
                Ok(status) => json!([status, openrouter::summarize(&status, budget.as_ref().ok())]),
                Err(error) => json!(error.to_string()),
            }
        })
        .collect();
    same(&json!(out), expected.get("out").unwrap_or(&Value::Null));
    Ok(())
}

fn model_files(temp: &Folder) -> Outcome {
    for dir in ["home/.local/bin", "home/.gemini/config", "codex", "claude"] {
        fs::create_dir_all(temp.file(dir))?;
    }
    let script_file = temp.file("home/.local/bin/agy");
    fs::write(&script_file, "#!/bin/sh\nexit 1\n")?;
    fs::set_permissions(
        &script_file,
        std::os::unix::fs::PermissionsExt::from_mode(0o755),
    )?;
    fs::write(
        temp.file("home/.gemini/config/blackseal-models.json"),
        json!([{ "id": "a-low", "label": "A" }, { "id": "a-max", "label": "B" }]).to_string(),
    )?;
    fs::write(
        temp.file("codex/models_cache.json"),
        json!({ "models": [
            { "slug": "one", "visibility": "list", "display_name": "", "supported_reasoning_levels": [{ "effort": "low" }] },
            { "slug": "two", "visibility": "hide" },
            { "slug": "three", "visibility": "list", "display_name": "Three" },
        ] })
        .to_string(),
    )?;
    fs::write(
        temp.file("claude/.claude.json"),
        json!({ "additionalModelOptionsCache": [
            null, { "value": " " }, { "value": "opus", "label": "Again" },
            { "value": "claude-opus-5-5[1m]", "description": "Big · more" },
            { "value": "claude-haiku-5", "description": "", "label": "H" },
            { "value": "other" },
        ] })
        .to_string(),
    )?;
    Ok(())
}

#[test]
fn models_match_the_javascript() -> Outcome {
    let mut random = Random(41);
    let parts = [
        "gemini", "4", "neon", "-", "low", "high", "max", "xhigh", "medium", "x",
    ];
    let lists: Vec<Value> = (0..300)
        .map(|_| {
            (0..random.below(7))
                .map(|_| {
                    let id: String = (0..random.below(5)).map(|_| random.pick(&parts)).collect();
                    json!({ "id": id, "label": "L" })
                })
                .collect()
        })
        .collect();
    let temp = Folder::new()?;
    model_files(&temp)?;
    let script = "process.env.HOME = input.root + '/home'; process.env.CODEX_HOME = input.root + '/codex'; process.env.CLAUDE_CONFIG_DIR = input.root + '/claude'; delete require.cache[require.resolve(process.argv[1])]; const fresh = require(process.argv[1]); return { lists: input.lists.map(fresh.withLevels), catalog: fresh.models() };";
    let expected = recorded(
        "models_match_the_javascript",
        "models.cjs",
        script,
        &json!({ "lists": lists, "root": temp.text("") }),
    )?;
    let levelled: Vec<_> = lists
        .iter()
        .map(|list| {
            let list = list
                .as_array()
                .into_iter()
                .flatten()
                .map(|entry| models::Model {
                    id: entry
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .into(),
                    label: "L".into(),
                    levels: Vec::new(),
                });
            models::with_levels(list.collect())
        })
        .collect();
    same(
        &json!(levelled),
        expected.get("lists").unwrap_or(&Value::Null),
    );
    let home = temp.file("home");
    let mut known = Models::new(&home);
    let catalog =
        || json!(Models::new(&home).list(&temp.file("codex"), &temp.file("claude/.claude.json")));
    let listed = catalog();
    for name in ["codex", "claude", "antigravity", "shell"] {
        same(
            listed.get(name).ok_or("unlisted")?,
            expected
                .pointer(&format!("/catalog/{name}"))
                .ok_or("unlisted")?,
        );
    }
    let environment = Environment::new(&temp.0, &home, std::iter::empty().collect());
    assert!(!known.refresh(1, &environment, |_, _| Ok(String::new())));
    assert!(known.refresh(2, &environment, |program, args| {
        assert!(program.ends_with("agy"));
        assert_eq!(args, ["models"]);
        Ok("b-low\t Low \nb-high\tHigh\nBad\tx\nb\tx\nc-d\t\n".into())
    }));
    assert!(!known.refresh(3, &environment, |_, _| Ok("z-z\tZ".into())));
    assert_eq!(
        fs::read_to_string(temp.file("home/.gemini/config/blackseal-models.json"))?,
        r#"[{"id":"b-low","label":"Low"},{"id":"b-high","label":"High"}]"#
    );
    assert_eq!(
        catalog().pointer("/antigravity/0/levels"),
        Some(&json!(["low", "high"]))
    );
    Ok(())
}

fn pane_groups(random: &mut Random) -> Vec<Value> {
    let providers = [
        "claude",
        "codex",
        "gemini",
        "antigravity",
        "shell",
        "command",
        "openrouter",
        "local",
    ]
    .map(Value::from);
    let models = [
        "",
        "claude-opus-5-5",
        "Claude-Sonnet-5[1M]",
        "opus",
        "gpt-6.3-astra",
        "maker/tiny:free",
        "gemini-4-neon-high",
        "gemini-4.5-pro-xhigh",
        "gpt",
        "ß_model",
        "😀x",
        "claude-fable",
        "İstanbul-ΣΟΣ",
        "gemini-4-flash-odd",
        "a/averyveryveryverylongmodelnamethatkeepsgoing",
    ]
    .map(Value::from);
    let efforts = ["", "low", "high", "xhigh", "persistent", "odd", "ßx"].map(Value::from);
    let commands = [
        "",
        "  ",
        "/bin/example -q",
        "vim",
        "a/b/",
        "/",
        "\u{feff}x y",
    ]
    .map(Value::from);
    let endpoints = [
        Value::Null,
        json!({}),
        json!({ "kind": "local" }),
        json!({ "kind": "openrouter" }),
    ];
    let groups: Vec<Value> = (0..300)
        .map(|_| {
            (0..random.below(6))
                .map(|_| {
                    object(
                        random,
                        &[
                            ("provider", &providers),
                            ("model", &models),
                            ("effort", &efforts),
                            ("command", &commands),
                            ("endpoint", &endpoints),
                            ("name", &commands),
                        ],
                    )
                })
                .collect()
        })
        .collect();
    groups
}

#[test]
fn names_match_the_javascript() -> Outcome {
    let mut random = Random(53);
    let groups = pane_groups(&mut random);
    let temp = Folder::new()?;
    let configs = [
        "model = 'gpt-6.3-astra'\nmodel_reasoning_effort = 'high'\n[profiles.x]\nmodel = \"other\"\n",
        "model = = =\n",
        "model = 5\nmodel_reasoning_effort = \"\"\"low\"\"\"\n",
    ];
    let settings = json!({ "model": "claude-opus-5-5", "effortLevel": "max", "modelSettings": {
        "Claude-Opus-5-5": { "effortLevel": "low" }, "x_sonnet": { "effortLevel": "medium" }, "tiny": {}, "codex": null,
    } });
    for (at, config) in configs.iter().enumerate() {
        fs::create_dir(temp.file(&at.to_string()))?;
        fs::write(temp.file(&format!("{at}/config.toml")), config)?;
        fs::write(
            temp.file(&format!("{at}/settings.json")),
            settings.to_string(),
        )?;
    }
    let script = "const defaults = [0, 1, 2].map(at => { process.env.CODEX_HOME = process.env.CLAUDE_CONFIG_DIR = input.root + '/' + at; return lib.defaults(); }); return { defaults, out: input.groups.map((panes, i) => { const d = defaults[i % 3], runs = lib.effective(panes, d), labels = panes.map((p, j) => lib.label(p, runs[j])), names = lib.names(panes, d), changed = lib.apply(panes, d); return { runs, labels, names, changed, panes }; }) };";
    let expected = recorded(
        "names_match_the_javascript",
        "names.cjs",
        script,
        &json!({ "groups": groups, "root": temp.text("") }),
    )?;
    let defaults: Vec<_> = (0..3)
        .map(|at| {
            let dir = temp.file(&at.to_string());
            names::defaults(&dir, &dir)
        })
        .collect();
    assert_eq!(Some(&json!(defaults)), expected.get("defaults"));
    let out: Vec<Value> = groups
        .iter()
        .zip(defaults.iter().cycle())
        .map(|(group, fallback)| {
            let mut panes = group.as_array().cloned().unwrap_or_default();
            let runs = names::effective(&panes, fallback);
            let labels: Vec<_> = panes.iter().zip(&runs).map(|(pane, run)| names::label(pane, run)).collect();
            let shown = names::names(&panes, fallback);
            let changed = names::apply(&mut panes, fallback);
            json!({ "runs": runs, "labels": labels, "names": shown, "changed": changed, "panes": panes })
        })
        .collect();
    same(&json!(out), expected.get("out").unwrap_or(&Value::Null));
    Ok(())
}

fn task_steps(random: &mut Random) -> (Value, Vec<Value>) {
    let agents = [json!("a"), json!("b")];
    let ids = [json!("one"), json!("two"), json!("three"), json!("")];
    let numbers = [
        json!(0),
        json!(2),
        json!(5),
        json!(9),
        json!(-1),
        json!("4"),
        Value::Null,
    ];
    let requests = [json!(1), json!(2), json!("1"), Value::Null];
    let docket = json!([{ "id": 3, "who": "a", "state": "doing" }, { "who": "b", "state": "doing" }, { "id": 4, "who": "a", "state": "done" }]);
    let steps: Vec<Value> = (0..600)
        .map(|_| match random.below(5) {
            0 => json!([
                "begin",
                any(random, &agents),
                any(random, &ids),
                random.below(2) == 0,
                any(random, &ids),
                random.below(2)
            ]),
            1 => json!(["switch", random.below(2), random.below(4)]),
            2 | 3 => {
                let request = object(
                    random,
                    &[
                        ("id", &requests),
                        ("uncached", &numbers),
                        ("cached", &numbers),
                        ("output", &numbers),
                    ],
                );
                json!(["usage", random.below(2), request])
            }
            _ => {
                let tool = object(
                    random,
                    &[("id", &requests), ("bytes", &numbers), ("lines", &numbers)],
                );
                json!(["tool", random.below(2), tool])
            }
        })
        .collect();
    (docket, steps)
}

#[test]
fn task_usage_matches_the_javascript() -> Outcome {
    let mut random = Random(67);
    let (docket, steps) = task_steps(&mut random);
    let script = "const state = { docket: input.docket }, sessions = [{}, {}], made = []; Date.now = () => 7; for (const [kind, a, b, c, d, e] of input.steps) { if (kind === 'begin') made.push(lib.begin(state, a, b, c, e ? d : undefined)); else if (kind === 'switch') sessions[a].turn = { task: made[made.length - 1 - b] }; else lib.record(sessions[a], kind, kind === 'usage' ? { request: b } : b); } return state.taskUsage;";
    let expected = recorded(
        "task_usage_matches_the_javascript",
        "task-usage.cjs",
        script,
        &json!({ "docket": docket, "steps": steps }),
    )?;
    let mut rows = Vec::new();
    let mut sessions = [Session::default(), Session::default()];
    let mut made = Vec::new();
    let docket = docket.as_array().cloned().unwrap_or_default();
    let empty = Value::Null;
    for step in &steps {
        let at = |at: usize| step.get(at).unwrap_or(&empty);
        let text = |of: usize| at(of).as_str().unwrap_or_default();
        let index = |of: usize| {
            at(of)
                .as_u64()
                .and_then(|n| usize::try_from(n).ok())
                .unwrap_or(0)
        };
        if text(0) == "begin" {
            let new = Begin {
                agent: text(1),
                id: text(2),
                background: at(3).as_bool().unwrap_or_default(),
                parent: (index(5) == 1).then(|| text(4)),
            };
            made.push(task_usage::begin(&mut rows, &docket, &new, 7));
            continue;
        }
        let Some(session) = sessions.get_mut(index(1)) else {
            continue;
        };
        match text(0) {
            "switch" => session.start(made.iter().rev().nth(index(2)).cloned()),
            "usage" => session.usage(&mut rows, at(2)),
            _ => session.tool(&mut rows, at(2)),
        }
    }
    same(&json!(rows), &expected);
    Ok(())
}

#[test]
fn a_rewritten_log_is_read_again_and_a_huge_one_from_its_tail() -> Outcome {
    let temp = Folder::new()?;
    let file = temp.file("g.jsonl");
    let row = |id: &str, input: u32| {
        let line = json!({ "timestamp": "2100-01-01T00:00:00Z", "provider": "gemini", "id": id, "input": input, "output": 1 });
        format!("{line}\n")
    };
    let sources = Sources {
        claude: temp.file("none"),
        codex: temp.file("none"),
        gemini: temp.file("none"),
        gemini_file: Some(file.clone()),
    };
    let zone = TimeZone::UTC;
    let mut meter = Meter::new(0);
    fs::write(&file, row("old", 1000).repeat(90_000) + &row("new", 5))?;
    let first = meter.tick(&sources, 0, &zone).gemini.input;
    assert!((first - 1005.0).abs() < 0.5);
    fs::write(&file, row("d", 7))?;
    let second = meter.tick(&sources, 0, &zone).gemini.input;
    assert!((second - 1012.0).abs() < 0.5);
    Ok(())
}
