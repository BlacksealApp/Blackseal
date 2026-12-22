use blackseal::{
    pick::{self, Candidate},
    recover::{self, Class, Turn},
    testing::{Outcome, Random, recorded},
};
use jiff::tz::TimeZone;
use serde_json::{Value, json};

const ERRORS: &[&str] = &[
    "There was a network issue connecting to the server, please try again.",
    "The session ended. Check sign-in or open the interactive terminal.",
    "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h28m53s.",
    "You've hit your limit · resets 3pm",
    "You've hit your limit · resets 3:20am (America/Chicago)",
    "You've hit your 5-hour limit · resets 3:20am (America/Chicago)",
    "You've hit your weekly limit · resets Dec 24 at 9am",
    "You've hit your weekly limit · resets Jan 2, 10:59pm (Europe/Paris)",
    "usage limit reached, resets at 12:30 PM",
    "usage limit reached, resets at 12am",
    "usage limit reached, try again at 19:90 PM",
    "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 4:01 AM.",
    "You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Mar 8th, 2026 2:30 AM.",
    "You’ve hit your usage limit, try again at Nov 1st, 2026 1:30 AM.",
    "Claude usage limit reached",
    "Resets in 2 hours 15 minutes 30 seconds",
    "Quota exceeded, reset in 1 hour, 1 minute and 1 second",
    "quota: resets in 45 minutes 10 seconds",
    "quota: resets in 2 days 3h",
    "quota: resets in 2 months",
    "You've hit your limit · resets Feb 29 at 3pm",
    "You've hit your limit · resets Feb 30 at 3pm",
    "429 Too Many Requests",
    "rate limit exceeded",
    "You are not logged into Antigravity.",
    "401 Unauthorized",
    "Invalid API key",
    "Please run /login",
    "model gemini-9 not found",
    "overloaded_error: Overloaded",
    "ECONNRESET",
    "  many\n\n  lines \t of text  ",
    "",
];

fn rounded(value: &mut Value) {
    if let Some(wait) = value.get_mut("wait") {
        *wait = format!("{:.0}", wait.as_f64().unwrap_or_default()).into();
    }
}

#[test]
fn failed_turns_are_resumed_like_the_javascript() -> Outcome {
    let zones = ["UTC", "America/Chicago", "Asia/Kolkata", "Australia/Sydney"];
    let days = [
        "2026-12-17T13:00:00Z",
        "2026-12-22T19:44:10Z",
        "2026-12-31T23:59:30Z",
        "2026-03-08T07:30:00Z",
        "2026-11-01T05:45:00Z",
        "2027-02-28T12:00:00Z",
        "2028-02-01T00:00:00Z",
    ];
    let mut cases = Vec::new();
    for zone in zones {
        for day in days {
            let now = day.parse::<jiff::Timestamp>()?.as_millisecond();
            for (at, error) in ERRORS.iter().enumerate() {
                for (stopped, user) in [(false, false), (true, false), (true, true)] {
                    cases.push(json!({
                        "zone": zone, "now": now, "error": error, "attempt": at % 13,
                        "stopped": stopped, "userStopped": user,
                    }));
                }
            }
        }
    }
    let expected = recorded(
        "failed_turns",
        "recover.cjs",
        "return input.map(c => { process.env.TZ = c.zone; return [lib.plan(c, c.attempt, c.now), lib.plan(c, 0, c.now), lib.classify(c.error, c.now)]; });",
        &json!(cases),
    )?;
    let expected = expected.as_array().ok_or("expected")?;
    assert_eq!(expected.len(), cases.len());
    for (case, expected) in cases.iter().zip(expected) {
        let text = |name: &str| case.get(name).and_then(Value::as_str).unwrap_or_default();
        let on = |name: &str| case.get(name) == Some(&Value::Bool(true));
        let rules = std::fs::read(format!("/usr/share/zoneinfo/{}", text("zone")))?;
        let zone = TimeZone::tzif(text("zone"), &rules)?;
        let now = case.get("now").and_then(Value::as_f64).ok_or("now")?;
        let attempt = case
            .get("attempt")
            .and_then(Value::as_u64)
            .ok_or("attempt")?;
        let plan = |attempt| {
            let turn = Turn {
                error: Some(text("error")),
                stopped: on("stopped"),
                user_stopped: on("userStopped"),
            };
            recover::plan(turn, attempt, now, &zone)
        };
        let class = match recover::classify(text("error"), now, &zone) {
            Class::Quota { wait } => json!({ "kind": "quota", "wait": wait }),
            Class::Fatal => json!({ "kind": "fatal" }),
            Class::Transient => json!({ "kind": "transient" }),
        };
        let mut ours = [plan(u32::try_from(attempt)?), plan(0), class];
        let mut theirs = expected.as_array().cloned().ok_or("answers")?;
        ours.iter_mut().for_each(rounded);
        theirs.iter_mut().for_each(rounded);
        assert_eq!(ours.to_vec(), theirs, "{case}");
    }
    Ok(())
}

fn candidate(case: &Value) -> Candidate {
    let text = |name: &str| case[name].as_str().unwrap_or_default().to_owned();
    let on = |name: &str| case[name] == Value::Bool(true);
    let number = |name: &str| case[name].as_u64().unwrap_or_default();
    Candidate {
        id: text("id"),
        name: text("name"),
        roles: case["roles"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|role| role.as_str().map(str::to_owned))
            .collect(),
        provider: text("provider"),
        tier: u8::try_from(number("tier")).unwrap_or_default(),
        near: on("near"),
        busy: on("busy"),
        full: on("full"),
        order: usize::try_from(number("order")).unwrap_or_default(),
        ..Candidate::default()
    }
}

fn teams() -> Vec<Value> {
    let mut random = Random(41);
    let names = [
        "Vega",
        "Lyra",
        "a.b",
        "Opus1",
        "Astra - M1",
        "Σίσυφος",
        "C++",
    ];
    let roles = [
        "lead",
        "planner",
        "engineer",
        "frontend",
        "backend",
        "reviewer",
        "tester",
        "writer",
        "researcher",
        "data-science",
        "constructor",
        "ops",
    ];
    let requests = [
        "Vega, fix the crash",
        "@lyra: review the diff",
        "please a.b: look",
        "Astra - M1, plan the release notes",
        "fix the server build",
        "Write docs for the API and test them",
        "data-science report on the constructor",
        "hello",
        "",
        "C++: refactor the design of every screen",
        "SUMMARISE the sources, then break it down",
        "ops, ops, ops",
    ];
    let mut cases = Vec::new();
    for _ in 0..600 {
        let count = random.below(5);
        let field: Vec<Value> = (0..count)
            .map(|order| {
                let held: Vec<&str> = (0..random.below(3)).map(|_| random.pick(&roles)).collect();
                json!({
                    "id": format!("p{order}"), "name": random.pick(&names), "roles": held,
                    "provider": "claude", "tier": random.below(3) + 1, "near": random.below(2) == 0,
                    "busy": random.below(3) == 0, "full": random.below(4) == 0, "order": order,
                })
            })
            .collect();
        cases.push(json!({ "text": random.pick(&requests), "candidates": field }));
    }
    cases
}

#[test]
fn agents_are_picked_like_the_javascript() -> Outcome {
    let cases = teams();
    let replies = [
        "2",
        " 1 - fits best",
        "3: tests\nmore",
        "0",
        "12",
        "7",
        "100",
        "1x",
        "1.5 two",
        "2 · ok ",
        "none",
        "",
        "\u{a0}2\u{2003}. why",
        "1-",
        "2 -- twice",
    ];
    let expected = recorded(
        "picks",
        "pick.cjs",
        "return { picks: input.cases.map(c => lib.choose(c)), replies: input.replies.map(r => lib.parseReply(r, 7)) };",
        &json!({ "cases": cases, "replies": replies }),
    )?;
    let part = |name: &str| expected.get(name).and_then(Value::as_array).cloned();
    let picks = part("picks").ok_or("picks")?;
    assert_eq!(picks.len(), cases.len());
    for (case, expected) in cases.iter().zip(picks) {
        let field: Vec<Candidate> = case
            .get("candidates")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .map(candidate)
            .collect();
        let request = case.get("text").and_then(Value::as_str).unwrap_or_default();
        let ours = pick::choose(request, &field)
            .map(|choice| json!({ "id": choice.id, "why": choice.why, "sure": choice.sure }));
        assert_eq!(json!(ours), expected, "{case}");
    }
    let ours: Vec<Value> = replies
        .iter()
        .map(|reply| {
            json!(
                pick::parse_reply(reply, 7)
                    .map(|reply| json!({ "index": reply.index, "why": reply.why }))
            )
        })
        .collect();
    assert_eq!(Some(ours), part("replies"));
    Ok(())
}
