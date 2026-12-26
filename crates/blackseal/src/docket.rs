use std::{cmp::Ordering, io};

use serde_json::{Map, Value, json};

use crate::{store::truthy, text};

const STATES: [&str; 3] = ["open", "doing", "done"];
const MAX_TEXT: usize = 300;
const MAX_FOLDER: usize = 60;
const MAX_FOLDERS: usize = 50;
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

fn folders(state: &mut Map<String, Value>) -> Option<&mut Vec<Value>> {
    let list = state.entry("docketFolders").or_insert(Value::Null);
    if !list.is_array() {
        *list = Value::Array(Vec::new());
    }
    list.as_array_mut()
}

fn listed_folders(state: &Map<String, Value>) -> &[Value] {
    state
        .get("docketFolders")
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

fn folder_name(value: Option<&Value>) -> io::Result<String> {
    let flat = text::collapse(value.and_then(Value::as_str).unwrap_or_default());
    let flat = text::trim(&flat);
    if flat.is_empty() || text::units(flat) > MAX_FOLDER {
        return refuse(&format!(
            "Write the folder name in 1 to {MAX_FOLDER} characters."
        ));
    }
    Ok(flat.to_owned())
}

fn folder_index(state: &Map<String, Value>, raw: &str) -> Option<usize> {
    let trimmed = text::trim(raw);
    if trimmed.is_empty() {
        return None;
    }
    let lowered = trimmed.to_lowercase();
    listed_folders(state).iter().position(|folder| {
        folder.get("id").and_then(Value::as_str) == Some(trimmed)
            || folder
                .get("name")
                .and_then(Value::as_str)
                .is_some_and(|name| name.to_lowercase() == lowered)
    })
}

fn folder_label<'a>(state: &'a Map<String, Value>, id: &str) -> Option<&'a str> {
    listed_folders(state)
        .iter()
        .find(|folder| folder.get("id").and_then(Value::as_str) == Some(id))
        .and_then(|folder| folder.get("name"))
        .and_then(Value::as_str)
}

pub fn add_folder(state: &mut Map<String, Value>, value: Option<&Value>) -> io::Result<Value> {
    let name = folder_name(value)?;
    let lowered = name.to_lowercase();
    if let Some(existing) = listed_folders(state).iter().find(|folder| {
        folder
            .get("name")
            .and_then(Value::as_str)
            .is_some_and(|other| other.to_lowercase() == lowered)
    }) {
        return Ok(existing.clone());
    }
    if listed_folders(state).len() >= MAX_FOLDERS {
        return refuse("Too many docket folders. Remove one first.");
    }
    let count = state
        .get("docketFolderCount")
        .and_then(Value::as_u64)
        .unwrap_or(0)
        + 1;
    state.insert("docketFolderCount".into(), count.into());
    let folder = json!({
        "id": format!("df-{count}"),
        "name": name,
        "open": true,
    });
    if let Some(list) = folders(state) {
        list.push(folder.clone());
    }
    Ok(folder)
}

pub fn rename_folder(
    state: &mut Map<String, Value>,
    which: Option<&Value>,
    value: Option<&Value>,
) -> io::Result<Value> {
    let raw = which.and_then(Value::as_str).unwrap_or_default();
    let Some(index) = folder_index(state, raw) else {
        return refuse("That folder doesn't exist.");
    };
    let name = folder_name(value)?;
    let lowered = name.to_lowercase();
    let taken = listed_folders(state)
        .iter()
        .enumerate()
        .any(|(at, folder)| {
            at != index
                && folder
                    .get("name")
                    .and_then(Value::as_str)
                    .is_some_and(|other| other.to_lowercase() == lowered)
        });
    if taken {
        return refuse("A folder with that name already exists.");
    }
    let Some(folder) = folders(state)
        .and_then(|list| list.get_mut(index))
        .and_then(Value::as_object_mut)
    else {
        return refuse("That folder doesn't exist.");
    };
    folder.insert("name".into(), name.into());
    Ok(Value::Object(folder.clone()))
}

pub fn remove_folder(state: &mut Map<String, Value>, which: Option<&Value>) -> io::Result<Value> {
    let raw = which.and_then(Value::as_str).unwrap_or_default();
    let Some(index) = folder_index(state, raw) else {
        return refuse("That folder doesn't exist.");
    };
    let Some(removed) = folders(state).map(|list| list.remove(index)) else {
        return refuse("That folder doesn't exist.");
    };
    let removed_id = removed
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let mut moved = 0_u64;
    if let Some(list) = items(state) {
        for item in list.iter_mut().filter_map(Value::as_object_mut) {
            if item.get("folder").and_then(Value::as_str) == Some(removed_id) {
                item.shift_remove("folder");
                moved += 1;
            }
        }
    }
    Ok(json!({
        "removed": removed.get("name").cloned().unwrap_or(Value::Null),
        "moved_to_root": moved,
    }))
}

pub fn toggle_folder(
    state: &mut Map<String, Value>,
    which: Option<&Value>,
    open: Option<&Value>,
) -> io::Result<Value> {
    let raw = which.and_then(Value::as_str).unwrap_or_default();
    let Some(index) = folder_index(state, raw) else {
        return refuse("That folder doesn't exist.");
    };
    let Some(folder) = folders(state)
        .and_then(|list| list.get_mut(index))
        .and_then(Value::as_object_mut)
    else {
        return refuse("That folder doesn't exist.");
    };
    let next = open.and_then(Value::as_bool).unwrap_or_else(|| {
        folder
            .get("open")
            .and_then(Value::as_bool)
            .is_some_and(|was| !was)
    });
    folder.insert("open".into(), next.into());
    Ok(Value::Object(folder.clone()))
}

pub fn order_folder(
    state: &mut Map<String, Value>,
    which: Option<&Value>,
    before: Option<&Value>,
) -> io::Result<()> {
    let from_raw = which.and_then(Value::as_str).unwrap_or_default();
    let Some(from) = folder_index(state, from_raw) else {
        return refuse("That folder doesn't exist.");
    };
    let before_id = before
        .and_then(Value::as_str)
        .filter(|raw| !raw.is_empty())
        .and_then(|raw| folder_index(state, raw))
        .and_then(|index| listed_folders(state).get(index))
        .and_then(|folder| folder.get("id"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    if let Some(list) = folders(state) {
        let moved = list.remove(from);
        let target = before_id
            .as_deref()
            .and_then(|id| {
                list.iter()
                    .position(|folder| folder.get("id").and_then(Value::as_str) == Some(id))
            })
            .unwrap_or(list.len());
        list.insert(target, moved);
    }
    Ok(())
}

fn resolve_or_create_folder(
    state: &mut Map<String, Value>,
    value: Option<&Value>,
) -> io::Result<Option<String>> {
    let Some(raw) = value.and_then(Value::as_str) else {
        return Ok(None);
    };
    if text::trim(raw).is_empty() {
        return Ok(None);
    }
    if let Some(index) = folder_index(state, raw)
        && let Some(id) = listed_folders(state)
            .get(index)
            .and_then(|folder| folder.get("id"))
            .and_then(Value::as_str)
    {
        return Ok(Some(id.to_owned()));
    }
    let created = add_folder(state, value)?;
    Ok(created.get("id").and_then(Value::as_str).map(str::to_owned))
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
    add_in(state, value, by, who, None, now)
}

pub fn add_in(
    state: &mut Map<String, Value>,
    value: Option<&Value>,
    by: Option<&str>,
    who: Option<&str>,
    folder: Option<&Value>,
    now: f64,
) -> io::Result<Value> {
    let text = line(value)?;
    let folder_id = resolve_or_create_folder(state, folder)?;
    let lowered = text.to_lowercase();
    let same = listed(state).iter().position(|item| {
        !is_done(item)
            && item
                .get("text")
                .and_then(Value::as_str)
                .is_some_and(|other| other.to_lowercase() == lowered)
    });
    if let Some(index) = same {
        if let Some(folder_id) = folder_id.as_deref()
            && let Some(item) = entry(state, index)
        {
            item.insert("folder".into(), folder_id.into());
            return Ok(Value::Object(item.clone()));
        }
        if let Some(existing) = listed(state).get(index) {
            return Ok(existing.clone());
        }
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
    let mut item = json!({
        "id": count,
        "text": text,
        "state": "open",
        "by": by,
        "who": who,
        "at": crate::limits::json_number(now),
    });
    if let (Some(folder_id), Some(map)) = (folder_id, item.as_object_mut()) {
        map.insert("folder".into(), folder_id.into());
    }
    if let Some(items) = items(state) {
        items.push(item.clone());
    }
    Ok(item)
}

pub fn move_item(
    state: &mut Map<String, Value>,
    id: Option<&Value>,
    folder: Option<&Value>,
) -> io::Result<Value> {
    let index = position(state, id)?;
    let folder_id = resolve_or_create_folder(state, folder)?;
    let Some(item) = entry(state, index) else {
        return refuse("That item isn't on the docket.");
    };
    if let Some(folder_id) = folder_id {
        item.insert("folder".into(), folder_id.into());
    } else {
        item.shift_remove("folder");
    }
    Ok(Value::Object(item.clone()))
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
    if let Some(folder_id) = item.get("folder").and_then(Value::as_str)
        && let Some(label) = folder_label(state, folder_id)
    {
        out.insert("folder".into(), label.into());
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
        let filter = args.get("folder").and_then(Value::as_str).map(text::trim);
        let filter_id = match filter {
            None => None,
            Some("" | "none" | "root") => Some(String::new()),
            Some(raw) => Some(
                folder_index(state, raw)
                    .and_then(|index| listed_folders(state).get(index))
                    .and_then(|folder| folder.get("id"))
                    .and_then(Value::as_str)
                    .unwrap_or(raw)
                    .to_owned(),
            ),
        };
        let matches = |item: &Value| match filter_id.as_deref() {
            None => true,
            Some("") => item
                .get("folder")
                .and_then(Value::as_str)
                .is_none_or(str::is_empty),
            Some(wanted) => item.get("folder").and_then(Value::as_str) == Some(wanted),
        };
        let left: Vec<_> = listed(state)
            .iter()
            .filter(|item| !is_done(item) && matches(item))
            .map(|item| shown(state, item))
            .collect();
        let done: Vec<_> = newest_done(state)
            .iter()
            .filter(|(_, item)| matches(item))
            .take(DONE_LISTED)
            .map(|(_, item)| shown(state, item))
            .collect();
        return Ok(json!({
            "items": left,
            "recently_done": done,
            "folders": listed_folders(state),
        }));
    }
    match action {
        Some("folder_add") => {
            let folder = add_folder(state, args.get("folder").or_else(|| args.get("text")))?;
            changed(state);
            return Ok(folder);
        }
        Some("folder_rename") => {
            let folder = rename_folder(state, args.get("folder"), args.get("text"))?;
            changed(state);
            return Ok(folder);
        }
        Some("folder_remove") => {
            let reply = remove_folder(state, args.get("folder"))?;
            changed(state);
            return Ok(reply);
        }
        _ => {}
    }
    let item = if action == Some("add") {
        let item = add_in(
            state,
            args.get("text"),
            Some(caller),
            None,
            args.get("folder"),
            now,
        )?;
        if args.get("start") == Some(&Value::Bool(true)) {
            mark(state, item.get("id"), "doing", Some(caller), task, now)?
        } else {
            item
        }
    } else if action == Some("move") {
        move_item(state, args.get("id"), args.get("folder"))?
    } else {
        let to = match action {
            Some("start") => "doing",
            Some("done") => "done",
            Some("reopen") => "open",
            _ => {
                return refuse(
                    "Use action list, add, start, done, reopen, move, folder_add, folder_rename or folder_remove.",
                );
            }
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
            r#"{"items":[],"recently_done":[{"id":2,"text":"Write the parser","state":"done","agent":"Vega","done_by":"the user"},{"id":1,"text":"Fix the toolbar","state":"done","done_by":"Vega"}],"folders":[]}"#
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

    #[test]
    fn folders_organize_items_and_preserve_them_when_removed() -> Outcome {
        let mut state = state();
        let created = use_tool(
            &mut state,
            &json!({ "action": "folder_add", "folder": "  Bugs  " }),
        )?;
        assert_eq!(created.get("name"), Some(&json!("Bugs")));
        let added = use_tool(
            &mut state,
            &json!({ "action": "add", "text": "Fix crash", "folder": "bugs" }),
        )?;
        assert_eq!(added.get("folder"), Some(&json!("Bugs")));
        let moved = use_tool(
            &mut state,
            &json!({ "action": "add", "text": "Polish UI" }),
        )?;
        let moved_id = moved.get("id").cloned().unwrap_or(Value::Null);
        let into = use_tool(
            &mut state,
            &json!({ "action": "move", "id": moved_id, "folder": "Design" }),
        )?;
        assert_eq!(into.get("folder"), Some(&json!("Design")));
        let filtered = use_tool(&mut state, &json!({ "action": "list", "folder": "design" }))?;
        assert_eq!(
            filtered
                .get("items")
                .and_then(Value::as_array)
                .map(Vec::len),
            Some(1)
        );
        rename_folder(&mut state, Some(&json!("Design")), Some(&json!("UI")))?;
        let renamed = use_tool(&mut state, &json!({ "action": "list", "folder": "UI" }))?;
        assert_eq!(
            renamed
                .get("items")
                .and_then(Value::as_array)
                .and_then(|list| list.first())
                .and_then(|item| item.get("folder")),
            Some(&json!("UI"))
        );
        let removed = use_tool(&mut state, &json!({ "action": "folder_remove", "folder": "UI" }))?;
        assert_eq!(removed.get("moved_to_root"), Some(&json!(1)));
        let root = use_tool(&mut state, &json!({ "action": "list", "folder": "root" }))?;
        assert_eq!(
            root.get("items").and_then(Value::as_array).map(Vec::len),
            Some(1)
        );
        let out = use_tool(
            &mut state,
            &json!({ "action": "move", "id": 1, "folder": "" }),
        )?;
        assert_eq!(out.get("folder"), None);
        Ok(())
    }
}
