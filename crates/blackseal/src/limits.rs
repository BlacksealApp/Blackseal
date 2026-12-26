use std::{borrow::Borrow, io, path::Path};

use jiff::{SignedDuration, Timestamp, civil::DateTime, tz::TimeZone};
use serde::{Serialize, Serializer};
use serde_json::{Map, Value, json};

use crate::{
    docket,
    store::{read_json, truthy, write_atomic},
};

const WINDOWS: [&str; 2] = ["five_hour", "seven_day"];
const MAX_DATE_MS: f64 = 8.64e15;

pub(crate) fn json_number(value: f64) -> Value {
    serde_json::from_str(&value.to_string()).unwrap_or_default()
}

pub(crate) fn rounded(value: f64) -> f64 {
    let floor = value.floor();
    if value - floor >= 0.5 {
        floor + 1.0
    } else {
        floor
    }
}

pub(crate) fn float(value: i64) -> f64 {
    SignedDuration::from_millis(value).as_millis_f64()
}

pub(crate) fn shown<S: Serializer, T: Copy + Into<f64>>(
    value: &T,
    out: S,
) -> Result<S::Ok, S::Error> {
    json_number((*value).into()).serialize(out)
}

pub(crate) fn maybe_shown<S: Serializer, T: Borrow<Option<f64>>>(
    value: &T,
    out: S,
) -> Result<S::Ok, S::Error> {
    value.borrow().map(json_number).serialize(out)
}

pub(crate) fn plain(value: &mut Value) {
    match value {
        Value::Number(number) if number.is_f64() => {
            if let Some(float) = number.as_f64() {
                *value = json_number(float);
            }
        }
        Value::Array(list) => list.iter_mut().for_each(plain),
        Value::Object(map) => map.values_mut().for_each(plain),
        _ => {}
    }
}

pub(crate) fn coerced(value: Option<&Value>) -> Option<f64> {
    match value? {
        Value::Null => Some(0.0),
        Value::Bool(on) => Some(f64::from(u8::from(*on))),
        Value::Number(number) => number.as_f64(),
        Value::String(text) => docket::number(text),
        Value::Array(_) | Value::Object(_) => None,
    }
}

fn either<'a>(value: &'a Value, names: &[&str]) -> Option<&'a Value> {
    names
        .iter()
        .find_map(|name| value.get(name).filter(|v| !v.is_null()))
        .or_else(|| value.get(names.last()?))
}

pub(crate) fn date_seconds(raw: &str, zone: &TimeZone) -> Option<f64> {
    let bytes = raw.as_bytes();
    if bytes.get(4) != Some(&b'-') || bytes.get(7) != Some(&b'-') {
        return None;
    }
    let at = raw.parse::<Timestamp>().ok().or_else(|| {
        let local: DateTime = raw.parse().ok()?;
        let zone = if bytes.len() == 10 {
            TimeZone::UTC
        } else {
            zone.clone()
        };
        Some(zone.to_zoned(local).ok()?.timestamp())
    })?;
    Some(SignedDuration::from_millis(at.as_millisecond()).as_millis_f64() / 1000.0)
}

#[must_use]
pub fn reset_seconds(window: Option<&Value>, zone: &TimeZone) -> Option<f64> {
    let raw = window.and_then(|w| either(w, &["resets_at", "resetsAt"]));
    let value = match raw {
        Some(Value::String(text)) if !docket::number(text).is_some_and(f64::is_finite) => {
            date_seconds(text, zone)?
        }
        other => coerced(other)?,
    };
    let seconds = if value >= 1e12 { value / 1000.0 } else { value };
    (seconds > 0.0 && seconds * 1000.0 <= MAX_DATE_MS).then_some(seconds)
}

#[derive(Debug, PartialEq, Serialize)]
pub struct Window {
    pub window_minutes: u32,
    pub used_percent: Value,
    pub resets_at: Value,
    pub last_reset_at: Value,
}

#[must_use]
pub fn claude_window(
    window: Option<&Value>,
    minutes: u32,
    now: f64,
    zone: &TimeZone,
) -> Option<Window> {
    let w = window.filter(|w| truthy(Some(w)))?;
    let used = coerced(either(
        w,
        &["used_percentage", "utilization", "used_percent"],
    ))
    .filter(|used| used.is_finite())?;
    let reset = reset_seconds(window, zone);
    let passed = reset.is_some_and(|reset| reset * 1000.0 <= now);
    let rounded = rounded(used);
    let shown = reset.map_or(Value::Null, json_number);
    Some(Window {
        window_minutes: minutes,
        used_percent: json_number(if passed { 0.0 } else { rounded }),
        resets_at: if passed { Value::Null } else { shown.clone() },
        last_reset_at: if passed { shown } else { Value::Null },
    })
}

pub(crate) fn spread(value: Option<&Value>) -> Map<String, Value> {
    match value {
        Some(Value::Object(map)) => map.clone(),
        Some(Value::Array(list)) => list
            .iter()
            .enumerate()
            .map(|(index, value)| (index.to_string(), value.clone()))
            .collect(),
        _ => Map::new(),
    }
}

pub fn save_limits(file: &Path, updates: &Value, now: f64, zone: &TimeZone) -> io::Result<()> {
    let stored = read_json(file).ok().flatten();
    let prior = stored.as_ref().and_then(|s| s.get("rate_limits"));
    let mut saved = spread(prior);
    saved.extend(spread(Some(updates)));
    for name in WINDOWS {
        let Some(update) = updates
            .get(name)
            .filter(|update| update.is_object() || update.is_array())
        else {
            continue;
        };
        let before = prior.and_then(|p| p.get(name));
        let previous = reset_seconds(before, zone);
        let reset = reset_seconds(Some(update), zone);
        if reset.is_none()
            && let Some(previous) = previous
            && previous * 1000.0 > now
        {
            let mut kept = spread(Some(update));
            kept.insert("resets_at".into(), json_number(previous));
            saved.insert(name.into(), kept.into());
        }
        let silent = ["used_percentage", "used_percent", "utilization"]
            .iter()
            .all(|key| update.get(key).is_none_or(Value::is_null));
        if reset.is_some()
            && silent
            && let Some(last) = claude_window(before, 0, now, zone)
        {
            let mut kept = spread(Some(update));
            kept.insert("used_percentage".into(), last.used_percent);
            saved.insert(name.into(), kept.into());
        }
    }
    let mut out = json!({ "at": now, "rate_limits": saved });
    plain(&mut out);
    write_atomic(file, &out.to_string())
}

pub fn statusline(
    out: Option<&Path>,
    input: &str,
    chained: Option<&str>,
    now: f64,
    zone: &TimeZone,
    run: impl FnOnce(&str, &str) -> Option<Vec<u8>>,
) -> Option<Vec<u8>> {
    if let Some(out) = out.filter(|out| !out.as_os_str().is_empty())
        && let Ok(parsed) = serde_json::from_str::<Value>(input)
        && let Some(limits) = parsed
            .get("rate_limits")
            .filter(|limits| limits.is_object() || limits.is_array())
    {
        save_limits(out, limits, now, zone).ok();
    }
    let chained = chained.filter(|chained| !chained.is_empty())?;
    run(chained, input)
}

pub fn run_statusline(out: Option<&Path>, chained: Option<&str>) {
    let mut input = Vec::new();
    if io::Read::read_to_end(&mut io::stdin().lock(), &mut input).is_err() {
        return;
    }
    let input = String::from_utf8_lossy(&input);
    let millis = jiff::Timestamp::now().as_millisecond();
    let now = SignedDuration::from_millis(millis).as_millis_f64();
    let shell = |command: &str, input: &str| {
        #[cfg(unix)]
        let mut shell = {
            let mut cmd = std::process::Command::new("/bin/sh");
            cmd.args(["-c", command]);
            cmd
        };
        #[cfg(windows)]
        let mut shell = {
            let mut cmd = std::process::Command::new("cmd.exe");
            cmd.args(["/C", command]);
            cmd
        };
        let limit = Some(std::time::Duration::from_secs(5));
        let output = crate::worktree::feed(&mut shell, Some(input.into()), limit).ok()?;
        output.status.success().then_some(output.stdout)
    };
    if let Some(printed) = statusline(out, &input, chained, now, &TimeZone::system(), shell) {
        let _ = io::Write::write_all(&mut io::stdout().lock(), &printed);
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;
    use crate::testing::{Folder, Outcome};

    #[test]
    fn a_known_reset_survives_partial_reports() -> Outcome {
        let temp = Folder::new()?;
        let file = temp.file("limits.json");
        let zone = TimeZone::UTC;
        let first = json!({ "five_hour": { "utilization": 0.25, "resetsAt": "2000" } });
        save_limits(&file, &first, 1000.0, &zone)?;
        let report = r#"{"rate_limits":{"five_hour":{"used_percentage":37.0}}}"#;
        let printed = statusline(
            Some(&file),
            report,
            Some("mine"),
            1000.0,
            &zone,
            |command, input| {
                assert_eq!(input, report);
                Some(command.into())
            },
        );
        assert_eq!(printed.as_deref(), Some(&b"mine"[..]));
        assert_eq!(
            fs::read_to_string(&file)?,
            r#"{"at":1000,"rate_limits":{"five_hour":{"used_percentage":37,"resets_at":2000}}}"#
        );
        save_limits(
            &file,
            &json!({ "five_hour": { "resetsAt": 2060 } }),
            1000.0,
            &zone,
        )?;
        assert_eq!(
            fs::read_to_string(&file)?,
            r#"{"at":1000,"rate_limits":{"five_hour":{"resetsAt":2060,"used_percentage":37}}}"#
        );
        assert_eq!(temp.names()?, ["limits.json"]);
        Ok(())
    }

    #[test]
    fn an_expired_window_reports_its_last_reset() {
        let zone = TimeZone::UTC;
        let report = json!({ "used_percentage": 99, "resets_at": "1970-01-01T01:00:00.000Z" });
        let window = |now| claude_window(Some(&report), 300, now, &zone);
        let shown = |now| serde_json::to_string(&window(now)).unwrap_or_default();
        assert_eq!(
            shown(3_599_999.0),
            r#"{"window_minutes":300,"used_percent":99,"resets_at":3600,"last_reset_at":null}"#
        );
        assert_eq!(
            shown(3_600_000.0),
            r#"{"window_minutes":300,"used_percent":0,"resets_at":null,"last_reset_at":3600}"#
        );
        assert_eq!(
            claude_window(Some(&json!({ "resets_at": 1 })), 300, 0.0, &zone),
            None
        );
    }
}
