use std::{cmp::Ordering, io};

use serde_json::{Map, Value, json};

use crate::{store::truthy, text};

const STATES: [&str; 3] = ["open", "doing", "done"];
const MAX_TEXT: usize = 300;
const MAX_LEFT: usize = 200;
const DONE_KEPT: usize = 50;
const DONE_LISTED: usize = 10;

fn refuse<T>(message: &str) -> io::Result<T> {
    Err(io::Error::other(message))
}

fn line(value: Option<&Value>) -> io::Result<String> {
    let flat = text::collapse(value.and_then(Value::as_str).unwrap_or_default());
    let flat = text::trim(&flat);
    if flat.is_empty() || text::units(flat) > MAX_TEXT {
        return refuse(&format!(
            "Write the docket item in 1 to {MAX_TEXT} characters."
        ));
    }
    Ok(flat.to_owned())
}

fn coerced(value: Option<&Value>) -> Option<f64> {
    match value? {
        Value::Null => Some(0.0),
        Value::Bool(on) => Some(f64::from(u8::from(*on))),
        Value::Number(number) => number.as_f64(),
        Value::String(text) => number(text),
        Value::Array(list) => match list.as_slice() {
            [] => Some(0.0),
            [one @ (Value::Number(_) | Value::String(_))] => coerced(Some(one)),
            _ => None,
        },
        Value::Object(_) => None,
    }
}

pub(crate) fn number(raw: &str) -> Option<f64> {
    let trimmed = text::trim(raw);
    if trimmed.is_empty() {
        return Some(0.0);
    }
    for (prefix, radix) in [("0x", 16), ("0o", 8), ("0b", 2)] {
        if let Some((head, digits)) = trimmed.split_at_checked(2)
            && head.eq_ignore_ascii_case(prefix)
        {
            return digits
                .chars()
                .try_fold(None, |total: Option<f64>, c| {
                    let digit = c.to_digit(radix)?;
                    Some(Some(
                        total.unwrap_or(0.0) * f64::from(radix) + f64::from(digit),
                    ))
                })
                .flatten();
        }
    }
    let decimal = trimmed
        .chars()
        .all(|c| c.is_ascii_digit() || "+-.eE".contains(c));
    let infinite = matches!(trimmed, "Infinity" | "+Infinity" | "-Infinity");
    if decimal || infinite {
        trimmed.parse().ok()
    } else {
        None
    }
}

fn items(state: &mut Map<String, Value>) -> Option<&mut Vec<Value>> {
    let docket = state.entry("docket").or_insert(Value::Null);
    if !docket.is_array() {
        *docket = Value::Array(Vec::new());
    }
    docket.as_array_mut()
}

fn entry(state: &mut Map<String, Value>, index: usize) -> Option<&mut Map<String, Value>> {
    items(state)?.get_mut(index)?.as_object_mut()
}

fn listed(state: &Map<String, Value>) -> &[Value] {
    state
        .get("docket")
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

fn is_done(item: &Value) -> bool {
    item.get("state").and_then(Value::as_str) == Some("done")
}

fn newest_done(state: &Map<String, Value>) -> Vec<(usize, &Value)> {
    let at = |item: &Value| item.get("doneAt").and_then(Value::as_f64);
    let mut done: Vec<_> = listed(state)
        .iter()
        .enumerate()
        .filter(|(_, item)| is_done(item))
        .collect();
    done.sort_by(|(_, a), (_, b)| at(b).partial_cmp(&at(a)).unwrap_or(Ordering::Equal));
    done
}

fn position(state: &Map<String, Value>, id: Option<&Value>) -> io::Result<usize> {
    let wanted = coerced(id);
    listed(state)
        .iter()
        .position(|item| wanted.is_some() && item.get("id").and_then(Value::as_f64) == wanted)
        .map_or_else(|| refuse("That item isn't on the docket."), Ok)
}

fn trim(state: &mut Map<String, Value>) {
    let mut extra: Vec<_> = newest_done(state)
        .iter()
        .skip(DONE_KEPT)
        .map(|(index, _)| *index)
        .collect();
    extra.sort_unstable();
    for index in extra.into_iter().rev() {
        if let Some(items) = items(state) {
            items.remove(index);
        }
    }
}

pub fn add(
    state: &mut Map<String, Value>,
    value: Option<&Value>,
    by: Option<&str>,
    who: Option<&str>,
    now: f64,
) -> io::Result<Value> {
    let text = line(value)?;
    let lowered = text.to_lowercase();
    let same = listed(state).iter().find(|item| {
        !is_done(item)
            && item
                .get("text")
                .and_then(Value::as_str)
                .is_some_and(|other| other.to_lowercase() == lowered)
    });
    if let Some(same) = same {
        return Ok(same.clone());
    }
    if listed(state).iter().filter(|item| !is_done(item)).count() >= MAX_LEFT {
        return refuse("The docket is full. Finish or remove some items first.");
    }
    let count = state
        .get("docketCount")
        .and_then(Value::as_u64)
        .unwrap_or(0)
        + 1;
    state.insert("docketCount".into(), count.into());
    let item = json!({
        "id": count,
        "text": text,
        "state": "open",
        "by": by,
        "who": who,
        "at": crate::limits::json_number(now),
    });
    if let Some(items) = items(state) {
        items.push(item.clone());
    }
    Ok(item)
}

fn link(task: &mut Map<String, Value>, id: Value) {
    if let Some(previous) = task.get("docket").filter(|old| truthy(Some(old)))
        && *previous != id
    {
        let mut links: Vec<Value> = Vec::new();
        let old = task.get("links").and_then(Value::as_array);
        for one in old.into_iter().flatten().chain([previous]) {
            if !links.contains(one) {
                links.push(one.clone());
            }
        }
        task.insert("links".into(), links.into());
    }
    task.insert("docket".into(), id);
}

pub fn mark(
    state: &mut Map<String, Value>,
    id: Option<&Value>,
    to: &str,
    by: Option<&str>,
    task: Option<&mut Map<String, Value>>,
    now: f64,
) -> io::Result<Value> {
    let index = position(state, id)?;
    if !STATES.contains(&to) {
        return refuse("Choose open, doing or done.");
    }
    let Some(item) = entry(state, index) else {
        return refuse("That item isn't on the docket.");
    };
    if to == "doing"
        && let Some(by) = by.filter(|by| !by.is_empty())
    {
        item.insert("who".into(), by.into());
        if let Some(task) = task {
            link(task, item.get("id").cloned().unwrap_or_default());
        }
    }
    if item.get("state").and_then(Value::as_str) == Some(to) {
        return Ok(Value::Object(item.clone()));
    }
    item.insert("state".into(), to.into());
    item.shift_remove("doneAt");
    item.shift_remove("doneBy");
    if to == "done" {
        item.insert("doneAt".into(), crate::limits::json_number(now));
        item.insert("doneBy".into(), by.into());
    }
    let marked = Value::Object(item.clone());
    trim(state);
    Ok(marked)
}

pub fn edit(
    state: &mut Map<String, Value>,
    id: Option<&Value>,
    value: Option<&Value>,
) -> io::Result<()> {
    let index = position(state, id)?;
    let text = line(value)?;
    if let Some(item) = entry(state, index) {
        item.insert("text".into(), text.into());
    }
    Ok(())
}

pub fn remove(state: &mut Map<String, Value>, id: Option<&Value>) -> io::Result<()> {
    let index = position(state, id)?;
    if let Some(items) = items(state) {
        items.remove(index);
    }
    Ok(())
}

pub fn clear(state: &mut Map<String, Value>) {
    if let Some(items) = items(state) {
        items.retain(|item| !is_done(item));
    }
}

pub fn forget(state: &mut Map<String, Value>, agent: &str) {
    for item in items(state)
        .into_iter()
        .flatten()
        .filter_map(Value::as_object_mut)
    {
        if item.get("who").and_then(Value::as_str) != Some(agent) {
            continue;
        }
        item.insert("who".into(), Value::Null);
        if item.get("state").and_then(Value::as_str) == Some("doing") {
            item.insert("state".into(), "open".into());
        }
    }
}

fn name_of<'a>(state: &'a Map<String, Value>, id: Option<&Value>) -> Option<&'a Value> {
    let id = id?;
    state
        .get("panes")?
        .as_array()?
        .iter()
        .find(|pane| pane.get("id") == Some(id))?
        .get("name")
}

fn shown(state: &Map<String, Value>, item: &Value) -> Value {
    let mut out = Map::new();
    for key in ["id", "text", "state"] {
        if let Some(value) = item.get(key) {
            out.insert(key.into(), value.clone());
        }
    }
    if let Some(name) = name_of(state, item.get("who")).filter(|name| truthy(Some(name))) {
        out.insert("agent".into(), name.clone());
    }
    if is_done(item) {
        let by = item.get("doneBy");
        let done_by = if truthy(by) {
            name_of(state, by)
                .filter(|name| truthy(Some(name)))
                .cloned()
                .unwrap_or_else(|| "a deleted agent".into())
        } else {
            "the user".into()
        };
        out.insert("done_by".into(), done_by);
    }
    out.into()
}

pub fn tool(
    state: &mut Map<String, Value>,
    caller: &str,
    args: &Value,
    task: Option<&mut Map<String, Value>>,
    now: f64,
    changed: impl FnOnce(&Map<String, Value>),
) -> io::Result<Value> {
    let action = args.get("action").and_then(Value::as_str);
    if action == Some("list") {
        let left: Vec<_> = listed(state)
            .iter()
            .filter(|item| !is_done(item))
            .map(|item| shown(state, item))
            .collect();
        let done: Vec<_> = newest_done(state)
            .iter()
            .take(DONE_LISTED)
            .map(|(_, item)| shown(state, item))
            .collect();
        return Ok(json!({ "items": left, "recently_done": done }));
    }
    let item = if action == Some("add") {
        let item = add(state, args.get("text"), Some(caller), None, now)?;
        if args.get("start") == Some(&Value::Bool(true)) {
            mark(state, item.get("id"), "doing", Some(caller), task, now)?
        } else {
            item
        }
    } else {
        let to = match action {
            Some("start") => "doing",
            Some("done") => "done",
            Some("reopen") => "open",
            _ => return refuse("Use action list, add, start, done or reopen."),
        };
        mark(state, args.get("id"), to, Some(caller), task, now)?
    };
    changed(state);
    Ok(shown(state, &item))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::Outcome;

    fn state() -> Map<String, Value> {
        let mut state = Map::new();
        state.insert("panes".into(), json!([{ "id": "a", "name": "Vega" }]));
        state
    }

    fn use_tool(state: &mut Map<String, Value>, args: &Value) -> io::Result<Value> {
        tool(state, "a", args, None, 5.0, |_| {})
    }

    fn failure(result: io::Result<Value>) -> String {
        result.err().map_or_default(|error| error.to_string())
    }

    #[test]
    fn one_docket_is_shared_and_either_side_checks_off() -> Outcome {
        let mut state = state();
        let raw = json!("  Fix   the toolbar ");
        add(&mut state, Some(&raw), None, None, 1.0)?;
        let mine = use_tool(
            &mut state,
            &json!({ "action": "add", "text": "Write the parser", "start": true }),
        )?;
        assert_eq!(
            mine.to_string(),
            r#"{"id":2,"text":"Write the parser","state":"doing","agent":"Vega"}"#
        );
        let again = use_tool(
            &mut state,
            &json!({ "action": "add", "text": "fix the toolbar" }),
        )?;
        assert_eq!(again.get("id"), Some(&json!(1)));
        use_tool(&mut state, &json!({ "action": "done", "id": 1 }))?;
        mark(&mut state, Some(&json!("2")), "done", None, None, 6.0)?;
        let list = use_tool(&mut state, &json!({ "action": "list" }))?;
        assert_eq!(
            list.to_string(),
            r#"{"items":[],"recently_done":[{"id":2,"text":"Write the parser","state":"done","agent":"Vega","done_by":"the user"},{"id":1,"text":"Fix the toolbar","state":"done","done_by":"Vega"}]}"#
        );
        use_tool(&mut state, &json!({ "action": "reopen", "id": 1 }))?;
        clear(&mut state);
        assert_eq!(
            Value::from(listed(&state).to_vec()).to_string(),
            r#"[{"id":1,"text":"Fix the toolbar","state":"open","by":null,"who":null,"at":1}]"#
        );
        Ok(())
    }

    #[test]
    fn bad_input_is_refused_and_a_removed_agent_is_forgotten() -> Outcome {
        let mut state = state();
        let blank = json!({ "action": "add", "text": " " });
        assert!(failure(use_tool(&mut state, &blank)).contains("1 to 300"));
        let missing = json!({ "action": "done", "id": 9 });
        assert!(failure(use_tool(&mut state, &missing)).contains("isn't on the docket"));
        let remove = json!({ "action": "remove", "id": 1 });
        assert!(failure(use_tool(&mut state, &remove)).contains("Use action"));
        let ship = json!({ "action": "add", "text": "Ship it", "start": true });
        use_tool(&mut state, &ship)?;
        forget(&mut state, "a");
        assert_eq!(
            listed(&state).first().and_then(|item| item.get("state")),
            Some(&json!("open"))
        );
        assert_eq!(
            listed(&state).first().and_then(|item| item.get("who")),
            Some(&Value::Null)
        );
        let mut task = Map::new();
        task.insert("docket".into(), 7.into());
        mark(
            &mut state,
            Some(&json!(1)),
            "doing",
            Some("a"),
            Some(&mut task),
            1.0,
        )?;
        assert_eq!(
            Value::Object(task).to_string(),
            r#"{"docket":1,"links":[7]}"#
        );
        Ok(())
    }
}
