use std::{collections::BTreeMap, sync::LazyLock};

use regex::Regex;
use serde::Serialize;
use serde_json::{Map, Value};

use crate::{store::truthy, text, transcript::string};

const DIFF_CHARS: usize = 12_000;

#[derive(Clone, Debug, Default)]
pub struct Place {
    pub cwd: String,
    pub home: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Diff {
    pub plus: usize,
    pub minus: usize,
    pub text: String,
}

static COLOR: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"\x1b\[[0-9;]*m").ok());
static COUNTS: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r"(?m)^(?:ℹ|#) (tests|pass|fail|skipped|cancelled) ([0-9]+)[\t-\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{202f}\x{205f}\x{3000}\x{feff}]*$").ok()
});
static FAILURE: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r"(?m)^(?:not ok(?-u:\b)|✖|×|Error:|AssertionError|[\t-\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{202f}\x{205f}\x{3000}\x{feff}]*error:)[^\n]*").ok()
});

pub(super) fn field<'a>(value: &'a Value, name: &str) -> &'a str {
    value.get(name).and_then(Value::as_str).unwrap_or_default()
}

pub(super) fn list<'a>(value: &'a Value, name: &str) -> &'a [Value] {
    value
        .get(name)
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

pub(super) fn set<'a>(value: &'a Value, name: &str) -> Option<&'a Value> {
    value.get(name).filter(|value| truthy(Some(value)))
}

pub(super) fn plain(value: Option<&Value>) -> String {
    value
        .filter(|value| !value.is_null())
        .map_or_default(|value| string(Some(value)))
}

pub(super) fn count(value: Option<&Value>) -> Option<i64> {
    match value? {
        Value::Number(number) => number.as_i64(),
        Value::String(text) => text::trim(text).parse().ok(),
        _ => None,
    }
}

pub(super) fn clip(output: &str, keep: usize) -> String {
    let total = text::units(output);
    if total <= keep {
        return output.to_owned();
    }
    let kept = text::cut(output, keep);
    let left = total - text::units(kept);
    format!("{kept}\n… {left} more characters")
}

pub(super) fn one_line(raw: &str, keep: usize) -> String {
    let flat = text::collapse(raw);
    let flat = text::trim(&flat);
    if text::units(flat) > keep {
        format!("{}…", text::cut(flat, keep.saturating_sub(1)))
    } else {
        flat.to_owned()
    }
}

pub(super) fn count_lines(output: &str) -> usize {
    if output.is_empty() {
        return 0;
    }
    let output = output.strip_suffix('\n').unwrap_or(output);
    output.split('\n').count()
}

impl Place {
    pub(super) fn rel(&self, path: &str) -> String {
        let inside = path
            .strip_prefix(&self.cwd)
            .and_then(|rest| rest.strip_prefix(['/', std::path::MAIN_SEPARATOR]))
            .filter(|_| !self.cwd.is_empty());
        match inside {
            Some(inside) => inside.to_owned(),
            None => path.replacen(&self.home, "~", 1),
        }
    }

    #[must_use]
    pub fn describe(&self, tool: &str, input: &Value) -> String {
        let line = |name| one_line(&plain(input.get(name)), 140);
        let within = || {
            set(input, "path").map_or_default(|_| format!(" in {}", self.rel(field(input, "path"))))
        };
        match tool {
            "Bash" => line("command"),
            "Read" => {
                let offset =
                    set(input, "offset").map_or_default(|at| format!(":{}", string(Some(at))));
                self.rel(field(input, "file_path")) + &offset
            }
            "Edit" | "MultiEdit" | "Write" => self.rel(field(input, "file_path")),
            "NotebookEdit" => self.rel(field(input, "notebook_path")),
            "Grep" => {
                let pattern = one_line(&plain(input.get("pattern")), 60);
                format!("\"{pattern}\"{}", within())
            }
            "Glob" => line("pattern") + &within(),
            "WebFetch" => line("url"),
            "WebSearch" => line("query"),
            "Task" | "Agent" => {
                let about = set(input, "description").or_else(|| input.get("prompt"));
                one_line(&plain(about), 140)
            }
            "TodoWrite" => format!("{} items", list(input, "todos").len()),
            _ => first_words(input),
        }
    }
}

fn first_words(input: &Value) -> String {
    let worded = |value: &Value| {
        let words = value.as_str().filter(|text| !text::trim(text).is_empty())?;
        Some(one_line(words, 100))
    };
    match input {
        Value::Object(map) => map.values().find_map(worded),
        Value::Array(all) => all.iter().find_map(worded),
        _ => None,
    }
    .unwrap_or_default()
}

#[must_use]
pub fn tool_name(name: &str) -> String {
    let split = name.strip_prefix("mcp__").and_then(|rest| {
        rest.char_indices().skip(1).find_map(|(at, _)| {
            let (server, tool) = rest.split_at_checked(at)?;
            let tool = tool.strip_prefix("__").filter(|tool| !tool.is_empty())?;
            Some(format!("{server}.{tool}"))
        })
    });
    split.unwrap_or_else(|| if name.is_empty() { "tool" } else { name }.to_owned())
}

fn summarize(lines: &[String]) -> Diff {
    let starting = |mark| lines.iter().filter(|line| line.starts_with(mark)).count();
    Diff {
        plus: starting('+'),
        minus: starting('-'),
        text: clip(&lines.join("\n"), DIFF_CHARS),
    }
}

pub(super) fn diff_from_hunks(hunks: &[Value]) -> Diff {
    let mut lines = Vec::new();
    for hunk in hunks {
        let start = |name| string(hunk.get(name));
        lines.push(format!(
            "@@ -{} +{} @@",
            start("oldStart"),
            start("newStart")
        ));
        lines.extend(list(hunk, "lines").iter().map(|line| plain(Some(line))));
    }
    summarize(&lines)
}

#[must_use]
pub fn diff_from_edit(tool: &str, input: &Value) -> Option<Diff> {
    let mut lines = Vec::new();
    let mut mark = |sign: char, value: Option<&Value>| {
        if let Some(value) = value.filter(|value| truthy(Some(value))) {
            let value = string(Some(value));
            lines.extend(value.split('\n').map(|line| format!("{sign}{line}")));
        }
    };
    match tool {
        "MultiEdit" if !list(input, "edits").is_empty() => {
            for edit in list(input, "edits") {
                mark('-', edit.get("old_string"));
                mark('+', edit.get("new_string"));
            }
        }
        "Edit" => {
            mark('-', input.get("old_string"));
            mark('+', input.get("new_string"));
        }
        "Write" => mark('+', input.get("content")),
        _ => return None,
    }
    Some(summarize(&lines))
}

pub(super) fn diff_from_text(patch: &str) -> Diff {
    let header = |line: &&str| {
        ["diff --git", "index ", "--- ", "+++ "]
            .iter()
            .any(|head| line.starts_with(head))
    };
    let lines: Vec<_> = patch
        .split('\n')
        .filter(|line| !line.is_empty() && !header(line))
        .map(str::to_owned)
        .collect();
    summarize(&lines)
}

pub(super) fn result_text(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(blocks)) => blocks
            .iter()
            .map(|block| match field(block, "type") {
                "text" => field(block, "text"),
                "image" => "[image]",
                _ => "",
            })
            .filter(|text| !text.is_empty())
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

pub(super) fn receipt(output: &Value) -> Option<String> {
    let mut reply = output.clone();
    for _ in 0..3 {
        if let Value::String(raw) = &reply {
            reply = serde_json::from_str(raw).ok()?;
        }
        if set(&reply, "isError").or(set(&reply, "is_error")).is_some() {
            return None;
        }
        if let Some(receipt) = reply.get("receipt").and_then(Value::as_str) {
            return Some(receipt.to_owned());
        }
        let content = reply.get("content").filter(|content| content.is_array());
        reply = result_text(Some(content.or(reply.is_array().then_some(&reply))?)).into();
    }
    None
}

#[must_use]
pub fn test_summary(output: &str, exit: Option<i64>, failed: bool) -> Option<String> {
    let clean = COLOR.as_ref()?.replace_all(output, "");
    let clean = clean.replace(['\r', '\u{2028}', '\u{2029}'], "\n");
    let counts: Vec<_> = COUNTS
        .as_ref()?
        .captures_iter(&clean)
        .filter_map(|found| Some((found.get(1)?.as_str(), found.get(2)?.as_str())))
        .collect();
    if counts.is_empty() {
        return None;
    }
    let bad = failed
        || exit.is_some_and(|code| code > 0)
        || counts.iter().any(|(name, number)| {
            ["fail", "cancelled"].contains(name) && number.contains(|digit| digit != '0')
        });
    let named: Vec<_> = counts
        .iter()
        .map(|(name, number)| format!("{name} {number}"))
        .collect();
    let code = match exit {
        Some(code) => code.to_string(),
        None if bad => "failed".to_owned(),
        None => "unknown".to_owned(),
    };
    let mut summary = format!("{} · exit {code}", named.join(" · "));
    if bad {
        let failure = FAILURE.as_ref()?.find(&clean);
        let failure = failure.map_or("", |found| text::cut(text::trim(found.as_str()), 320));
        summary += " · ";
        summary += if failure.is_empty() {
            "Failure reported. Expand output for details."
        } else {
            failure
        };
    }
    Some(summary)
}

#[must_use]
pub fn test_report(items: &[Map<String, Value>]) -> Option<String> {
    let of = |item: &Map<String, Value>, name: &str| {
        let value = item.get(name).and_then(Value::as_str);
        value.unwrap_or_default().to_owned()
    };
    let recent = items.iter().rev();
    let tool = recent
        .take_while(|item| of(item, "kind") != "user")
        .find(|item| of(item, "kind") == "tool")?;
    let summary = of(tool, "testSummary");
    if of(tool, "status") != "done" || summary.is_empty() {
        return None;
    }
    let mut fields = BTreeMap::new();
    for part in summary.split(" · ") {
        let (name, count) = part.split_once(' ')?;
        let valid = match name {
            "tests" | "pass" | "fail" | "skipped" | "cancelled" => {
                (1..=9).contains(&count.len()) && count.bytes().all(|byte| byte.is_ascii_digit())
            }
            "exit" => matches!(count, "0" | "unknown"),
            _ => false,
        };
        if !valid || fields.insert(name, count).is_some() {
            return None;
        }
    }
    let number = |name| fields.get(name).and_then(|count| count.parse::<u32>().ok());
    let (tests, pass, exit) = (
        fields.get("tests")?,
        fields.get("pass")?,
        fields.get("exit")?,
    );
    let passed = number("tests")? > 0
        && fields.get("fail") == Some(&"0")
        && pass == tests
        && number("cancelled").unwrap_or_default() == 0
        && number("skipped").unwrap_or_default() == 0;
    passed.then(|| format!("Last tool reported {pass}/{tests} tests passed (exit {exit})."))
}
