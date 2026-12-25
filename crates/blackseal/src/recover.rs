use std::sync::LazyLock;

use jiff::{Timestamp, ToSpan, civil::Date, tz::TimeZone};
use regex::Regex;
use serde_json::{Value, json};

use crate::{limits::json_number, text};

pub const TRIES: u32 = 3;
pub const BACKOFF: [f64; 3] = [30e3, 120e3, 600e3];
pub const QUOTA_TRIES: u32 = 3;
pub const QUOTA_DEFAULT: f64 = 1800e3;
pub const QUOTA_SLACK: f64 = 60e3;
const HALF_YEAR: f64 = 182.0 * 24.0 * 3600e3;
const MONTHS: [&str; 12] = [
    "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
];
const SPACE: &str = r"[\t\n\x0B\x0C\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}]";

fn pattern(source: &str) -> Option<Regex> {
    let not_space = SPACE.replacen('[', "[^", 1);
    let source = source
        .replace(r"\s", SPACE)
        .replace(r"\S", &not_space)
        .replace(r"\b", r"(?-u:\b)")
        .replace(r"\d", "[0-9]");
    Regex::new(&source).ok()
}

static QUOTA: LazyLock<Option<Regex>> = LazyLock::new(|| {
    pattern(
        r"quota|\bresets?\s+(in|at|\d)|rate[^\n\r\x{2028}\x{2029}]?limit|\b429\b|resource[^\n\r\x{2028}\x{2029}]?exhausted|usage limit|limit reached|hit your\b[^\n\r\x{2028}\x{2029}]{0,40}\blimit",
    )
});
static FATAL: LazyLock<Option<Regex>> = LazyLock::new(|| {
    pattern(
        r"not (logged|signed) in(to)?\b|unauthori[sz]ed|\b401\b|\b403\b|invalid (api )?key|unknown model|model \S+ (is )?not (found|available)|install \S+ first|requires [a-z0-9_]+ capability|\binvalid params\b|\bunknown field\b",
    )
});
static RELATIVE: LazyLock<Option<Regex>> = LazyLock::new(|| pattern(r"resets? in\s+"));
static UNIT: LazyLock<Option<Regex>> =
    LazyLock::new(|| pattern(r"^(\d+)\s*([a-z]+)([\s,]*(and\s+)?)"));
static RESET_AT: LazyLock<Option<Regex>> = LazyLock::new(|| {
    let months = MONTHS.join("|");
    pattern(&format!(
        r"(?:resets?|try again)(?: (?:at|on))?\s+(?:({months})[a-z]*\.?\s+(\d{{1,2}})(?:st|nd|rd|th)?(?:,?\s+(\d{{4}}))?,?(?:\s+at)?\s+)?(\d{{1,2}})(?::(\d{{2}}))?\s*(am|pm)\b(?:\s*\(([a-z0-9_./+\-]+)\))?"
    ))
});

fn found(pattern: &LazyLock<Option<Regex>>, text: &str) -> bool {
    pattern.as_ref().is_some_and(|p| p.is_match(text))
}

fn narrow(text: &str) -> String {
    text.chars()
        .flat_map(|c| {
            let wide = c.len_utf16() == 2;
            let c = if wide {
                '\u{1}'
            } else {
                c.to_ascii_lowercase()
            };
            std::iter::repeat_n(c, if wide { 2 } else { 1 })
        })
        .collect()
}

fn duration(mut rest: &str) -> Option<f64> {
    let unit = UNIT.as_ref()?;
    let mut seconds = None;
    for _ in 0..3 {
        let Some(part) = unit.captures(rest) else {
            break;
        };
        let size = match part.get(2)?.as_str() {
            "h" | "hour" | "hours" | "hr" | "hrs" => 3600.0,
            "m" | "min" | "mins" | "minute" | "minutes" => 60.0,
            "s" | "sec" | "secs" | "second" | "seconds" => 1.0,
            _ => break,
        };
        let count: f64 = part.get(1)?.as_str().parse().ok()?;
        seconds = Some(seconds.unwrap_or(0.0) + count * size);
        rest = rest.get(part.get(0)?.end()..)?;
    }
    seconds
}

fn millis(at: Timestamp) -> Option<f64> {
    at.as_millisecond().to_string().parse().ok()
}

static NAMED_ZONE: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r"(?:[AaPp][Mm])(?-u:\b)[ \t]*\(([A-Za-z0-9_./+-]+)\)").ok()
});

fn named_zone(text: &str) -> Option<TimeZone> {
    let raw = NAMED_ZONE.as_ref()?.captures(text)?.get(1)?.as_str();
    TimeZone::get(raw).ok()
}

fn until(raw_text: &str, text: &str, now: f64, zone: &TimeZone) -> Option<f64> {
    let at = RESET_AT.as_ref()?.captures(text)?;
    let named = named_zone(raw_text);
    let zone = named.as_ref().unwrap_or(zone);
    let number = |index| {
        at.get(index)
            .map_or("0", |part| part.as_str())
            .parse::<i16>()
    };
    let (hour, minute) = (number(4).ok()?, number(5).ok()?);
    if !(1..=12).contains(&hour) || minute > 59 {
        return None;
    }
    let hour = hour % 12 + if at.get(6)?.as_str() == "pm" { 12 } else { 0 };
    let start = Timestamp::from_millisecond(format!("{:.0}", now.trunc()).parse().ok()?).ok()?;
    let local = |date: Date, time: jiff::civil::Time| zone.to_zoned(date.to_datetime(time)).ok();
    let time = jiff::civil::Time::new(hour.try_into().ok()?, minute.try_into().ok()?, 0, 0).ok()?;
    let today = start.to_zoned(zone.clone()).date();
    let mut d = local(today, time)?;
    let Some(month) = at.get(1) else {
        if millis(d.timestamp())? <= now {
            d = local(d.date().checked_add(1.day()).ok()?, d.time())?;
        }
        return Some(millis(d.timestamp())? - now);
    };
    let month = i8::try_from(MONTHS.iter().position(|m| *m == month.as_str())? + 1).ok()?;
    let day = i8::try_from(number(2).ok()?).ok()?;
    let year = number(3).ok()?;
    let year = if year == 0 { d.year() } else { year };
    let on = |year| {
        let first = Date::new(year, month, 1).ok()?;
        local(first.checked_add((day - 1).days()).ok()?, time)
    };
    d = on(year)?;
    if at.get(3).is_none() && now - millis(d.timestamp())? > HALF_YEAR {
        d = on(year.checked_add(1)?)?;
    }
    (d.month() == month && d.day() == day).then_some((millis(d.timestamp())? - now).max(0.0))
}

#[must_use]
pub fn reset_wait(text: &str, now: f64, zone: &TimeZone) -> f64 {
    let narrowed = narrow(text);
    let relative = RELATIVE
        .as_ref()
        .into_iter()
        .flat_map(|p| p.find_iter(&narrowed))
        .find_map(|start| duration(narrowed.get(start.end()..)?));
    match relative {
        Some(seconds) => seconds * 1000.0,
        None => until(text, &narrowed, now, zone).unwrap_or(0.0),
    }
}

#[derive(Debug, PartialEq)]
pub enum Class {
    Quota { wait: f64 },
    Fatal,
    Transient,
}

#[must_use]
pub fn classify(error: &str, now: f64, zone: &TimeZone) -> Class {
    let narrowed = narrow(error);
    if found(&QUOTA, &narrowed) {
        let wait = reset_wait(error, now, zone);
        let wait = if wait == 0.0 { QUOTA_DEFAULT } else { wait };
        return Class::Quota {
            wait: wait + QUOTA_SLACK,
        };
    }
    if found(&FATAL, &narrowed) {
        Class::Fatal
    } else {
        Class::Transient
    }
}

fn one_line(error: &str) -> String {
    let flat = text::collapse(error);
    text::cut(text::trim(&flat), 240).to_owned()
}

#[derive(Clone, Copy, Debug, Default)]
pub struct Turn<'a> {
    pub error: Option<&'a str>,
    pub stopped: bool,
    pub user_stopped: bool,
}

#[must_use]
pub fn plan(turn: Turn, attempt: u32, now: f64, zone: &TimeZone) -> Value {
    let error = turn.error.unwrap_or_default();
    if turn.user_stopped || (error.is_empty() && !turn.stopped) {
        return json!({ "action": "none" });
    }
    let reason = one_line(if error.is_empty() {
        "The turn stopped before finishing."
    } else {
        error
    });
    let (kind, limit, quota) = match classify(error, now, zone) {
        Class::Fatal => {
            return json!({ "action": "note", "text": format!("Not resumed automatically: {reason}") });
        }
        Class::Quota { wait } => ("quota", QUOTA_TRIES, Some(wait)),
        Class::Transient => ("transient", TRIES, None),
    };
    let next = attempt.saturating_add(1);
    if next > limit {
        return json!({
            "action": "note",
            "text": format!("Stopped retrying after {limit} tries: {reason}. Reply here to continue."),
            "giveUp": true,
        });
    }
    let backoff = usize::try_from(next - 1)
        .ok()
        .and_then(|at| BACKOFF.get(at))
        .or(BACKOFF.last());
    let wait = quota.or(backoff.copied()).unwrap_or_default();
    json!({ "action": "retry", "wait": json_number(wait), "attempt": next, "kind": kind, "reason": reason })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::Outcome;

    const NETWORK: &str = "There was a network issue connecting to the server, please try again.";

    fn at(
        year: i16,
        month: i8,
        day: i8,
        hour: i8,
        minute: i8,
    ) -> Result<f64, Box<dyn std::error::Error>> {
        let zoned =
            jiff::civil::datetime(year, month, day, hour, minute, 0, 0).to_zoned(TimeZone::UTC)?;
        Ok(millis(zoned.timestamp()).ok_or("time")?)
    }

    fn same(a: f64, b: f64) {
        assert!((a - b).abs() < 0.5, "{a} {b}");
    }

    #[test]
    fn plans_back_off_give_up_and_leave_the_user_alone() {
        let zone = TimeZone::UTC;
        let turn = |error| Turn {
            error: Some(error),
            ..Turn::default()
        };
        assert_eq!(
            plan(Turn::default(), 0, 0.0, &zone),
            json!({ "action": "none" })
        );
        assert_eq!(
            plan(turn(NETWORK), 1, 0.0, &zone).to_string(),
            format!(
                r#"{{"action":"retry","wait":120000,"attempt":2,"kind":"transient","reason":"{NETWORK}"}}"#
            )
        );
        assert_eq!(
            plan(turn(NETWORK), 3, 0.0, &zone).get("giveUp"),
            Some(&json!(true))
        );
        for error in [
            "You are not logged into Antigravity.",
            "401 Unauthorized",
            "Invalid API key",
            "model gemini-9 not found",
            "turn/start.collaborationMode requires experimentalApi capability",
            "method requires streaming capability",
            "Invalid params: missing field",
            "unknown field `foo`",
        ] {
            assert_eq!(classify(error, 0.0, &zone), Class::Fatal, "{error}");
        }
        let stopped = Turn {
            stopped: true,
            ..Turn::default()
        };
        assert_eq!(
            plan(stopped, 0, 0.0, &zone).get("reason"),
            Some(&json!("The turn stopped before finishing."))
        );
    }

    #[test]
    fn spelled_durations_add_every_unit() {
        for (text, seconds) in [
            ("Resets in 2 hours 15 minutes 30 seconds", 8130.0),
            ("reset in 1 hour, 1 minute and 1 second", 3661.0),
            ("Resets in 45 minutes 10 seconds", 2710.0),
            ("resets in 1h28m53s", 5333.0),
            ("resets in 2 months", 0.0),
        ] {
            same(reset_wait(text, 0.0, &TimeZone::UTC), seconds * 1000.0);
        }
    }

    #[test]
    fn clock_times_and_dates_wait_until_then() -> Outcome {
        let zone = TimeZone::UTC;
        let now = at(2026, 12, 17, 13, 0)?;
        same(
            reset_wait("You've hit your limit · resets 3pm", now, &zone),
            2.0 * 3600e3,
        );
        same(
            reset_wait("usage limit reached, resets at 12:30 PM", now, &zone),
            23.5 * 3600e3,
        );
        same(
            reset_wait("usage limit reached, try again at 19:90 PM", now, &zone),
            0.0,
        );
        let now = at(2026, 12, 13, 1, 54)?;
        let said = |when: &str| format!("You’ve hit your usage limit, try again at {when}.");
        same(
            now + reset_wait(&said("Dec 19th, 2026 1:04 AM"), now, &zone),
            at(2026, 12, 19, 1, 4)?,
        );
        same(
            now + reset_wait("resets Jan 2 at 3:07pm", now, &zone),
            at(2027, 1, 2, 15, 7)?,
        );
        let late = at(2027, 12, 1, 0, 0)?;
        same(
            late + reset_wait("resets Feb 29 at 3pm", late, &zone),
            at(2028, 2, 29, 15, 0)?,
        );
        for bad in [
            "Dec 12th, 2026 1:04 AM",
            "Dec 12 at 1am",
            "Feb 31st, 2027 1:04 AM",
        ] {
            same(reset_wait(&said(bad), now, &zone), 0.0);
        }
        let eastern = TimeZone::posix("EST5EDT,M3.2.0,M11.1.0")?;
        let spring = at(2027, 3, 14, 5, 0)?;
        same(reset_wait("resets 2:30am", spring, &eastern), 2.5 * 3600e3);
        #[cfg(unix)]
        {
            let chicago_now = at(2026, 12, 24, 10, 9)?;
            let planned = plan(
                Turn {
                    error: Some("You've hit your 5-hour limit · resets 6:40am (America/Chicago)"),
                    ..Turn::default()
                },
                0,
                chicago_now,
                &TimeZone::UTC,
            );
            let wake = chicago_now + planned.get("wait").and_then(Value::as_f64).unwrap_or_default();
            same(wake, at(2026, 12, 24, 12, 41)?);
            let upper = plan(
                Turn {
                    error: Some("Usage limit reached · resets 6:40AM (America/Chicago)"),
                    ..Turn::default()
                },
                0,
                chicago_now,
                &TimeZone::UTC,
            );
            same(
                chicago_now + upper.get("wait").and_then(Value::as_f64).unwrap_or_default(),
                at(2026, 12, 24, 12, 41)?,
            );
            assert!(
                TimeZone::system().iana_name().is_some(),
                "jiff must enable tz-system/tzdb so TimeZone::system() reads the OS timezone"
            );
        }
        Ok(())
    }
}
