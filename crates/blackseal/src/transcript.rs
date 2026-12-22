use std::collections::{HashMap, HashSet};

use serde::Serialize;
use serde_json::{Map, Value, json};

use crate::{limits::json_number, store::truthy, text};

const OUTPUT_CHARS: usize = 12_000;
const STREAMED: [&str; 3] = ["text", "think", "tool"];

type Item = Map<String, Value>;

#[derive(Debug, Default, Serialize)]
pub struct Transcript {
    pub items: Vec<Item>,
    pub asks: Vec<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub todos: Option<Value>,
    pub usage: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<Value>,
    pub busy: bool,
    #[serde(rename = "startedAt")]
    pub started_at: Value,
    pub count: u64,
    #[serde(skip)]
    open: HashMap<String, usize>,
}

pub(crate) fn string(value: Option<&Value>) -> String {
    match value {
        None => "undefined".to_owned(),
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(list)) => list
            .iter()
            .map(|one| match one {
                Value::Null => String::new(),
                other => string(Some(other)),
            })
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".to_owned(),
        Some(other) => other.to_string(),
    }
}

fn kind_of(item: &Item) -> &str {
    item.get("kind").and_then(Value::as_str).unwrap_or_default()
}

fn key_of(item: &Item) -> String {
    format!("{}:{}", kind_of(item), string(item.get("id")))
}

fn put(item: &mut Item, key: &str, value: Option<&Value>) {
    match value {
        Some(value) => {
            item.insert(key.into(), value.clone());
        }
        None => {
            item.shift_remove(key);
        }
    }
}

fn append(item: &Item, key: &str, more: Option<&Value>) -> String {
    let more = more
        .filter(|more| truthy(Some(more)))
        .map_or_default(|more| string(Some(more)));
    string(item.get(key)) + &more
}

fn tail(text: &str) -> &str {
    let total = text::units(text);
    text::slice(text, total.saturating_sub(OUTPUT_CHARS), total)
}

fn shape(kind: &str, pairs: &[(&str, Option<&Value>)]) -> Item {
    let mut item = Map::new();
    item.insert("kind".into(), kind.into());
    for (key, value) in pairs {
        if let Some(value) = value {
            item.insert((*key).into(), (*value).clone());
        }
    }
    item
}

fn spread(value: Option<&Value>) -> Item {
    value
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default()
}

impl Transcript {
    #[must_use]
    pub fn create(saved: &Value) -> Self {
        let kept = |name: &str| saved.get(name).filter(|v| truthy(Some(v))).cloned();
        let list = |name: &str| saved.get(name).and_then(Value::as_array).cloned();
        let items: Vec<Item> = list("items")
            .unwrap_or_default()
            .into_iter()
            .filter_map(|item| match item {
                Value::Object(item) => Some(item),
                _ => None,
            })
            .collect();
        let open = items
            .iter()
            .enumerate()
            .filter(|(_, item)| STREAMED.contains(&kind_of(item)))
            .map(|(index, item)| (key_of(item), index))
            .collect();
        Self {
            items,
            asks: list("asks").unwrap_or_default(),
            todos: Some(kept("todos").unwrap_or_default()),
            usage: kept("usage").unwrap_or_default(),
            model: Some(kept("model").unwrap_or_default()),
            status: Some(kept("status").unwrap_or_else(|| "".into())),
            busy: truthy(saved.get("busy")),
            started_at: kept("startedAt").unwrap_or_default(),
            count: saved.get("count").and_then(Value::as_u64).unwrap_or(0),
            open,
        }
    }

    fn add(&mut self, mut item: Item, at: &Value) -> usize {
        if !truthy(item.get("key")) {
            self.count += 1;
            item.insert("key".into(), format!("n{}", self.count).into());
        }
        if item.get("at").is_none_or(Value::is_null) {
            item.insert("at".into(), at.clone());
        }
        let index = self.items.len();
        if STREAMED.contains(&kind_of(&item)) {
            self.open.insert(key_of(&item), index);
        }
        self.items.push(item);
        index
    }

    fn streamed(&self, kind: &str, id: Option<&Value>) -> Option<usize> {
        self.open.get(&format!("{kind}:{}", string(id))).copied()
    }

    fn returned(&mut self, keys: Option<&Value>) {
        let keys: HashSet<String> = keys
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .map(Value::to_string)
            .collect();
        let mut moved = Vec::with_capacity(self.items.len());
        let mut next = 0;
        self.items.retain(|item| {
            let gone = kind_of(item) == "user"
                && item
                    .get("key")
                    .is_some_and(|key| keys.contains(&key.to_string()));
            moved.push((!gone).then_some(next));
            next += usize::from(!gone);
            !gone
        });
        self.open.retain(|_, index| {
            let to = moved.get(*index).copied().flatten();
            *index = to.unwrap_or(*index);
            to.is_some()
        });
    }

    fn text(&mut self, v: &Value, at: &Value) -> usize {
        let id = v.get("id");
        let index = self.streamed("text", id).unwrap_or_else(|| {
            let empty = json!("");
            self.add(shape("text", &[("id", id), ("text", Some(&empty))]), at)
        });
        let full = v.get("text").filter(|full| !full.is_null());
        if let Some(item) = self.items.get_mut(index) {
            let text = full
                .cloned()
                .unwrap_or_else(|| append(item, "text", v.get("delta")).into());
            item.insert("text".into(), text);
            item.insert("streaming".into(), full.is_none().into());
        }
        index
    }

    fn think(&mut self, v: &Value, at: &Value) -> usize {
        let id = v.get("id");
        let index = self.streamed("think", id).unwrap_or_else(|| {
            let empty = json!("");
            self.add(shape("think", &[("id", id), ("text", Some(&empty))]), at)
        });
        if let Some(item) = self.items.get_mut(index) {
            let text = v
                .get("text")
                .filter(|text| truthy(Some(text)))
                .cloned()
                .unwrap_or_else(|| append(item, "text", v.get("delta")).into());
            item.insert("text".into(), text);
            if truthy(v.get("sealed")) {
                item.insert("sealed".into(), true.into());
            }
            if let Some(ms) = v.get("ms").filter(|ms| !ms.is_null()) {
                item.insert("ms".into(), ms.clone());
            }
            if truthy(v.get("done")) {
                item.insert("done".into(), true.into());
            }
        }
        index
    }

    fn tool(&mut self, v: &Value, at: &Value) -> Option<usize> {
        let id = v.get("id");
        let known = self.streamed("tool", id);
        let index = if let Some(index) = known {
            index
        } else {
            let name = v.get("name").filter(|name| truthy(Some(name)))?;
            let (label, running) = (json!(""), json!("running"));
            let pairs = [
                ("id", id),
                ("name", Some(name)),
                ("label", Some(&label)),
                ("status", Some(&running)),
            ];
            self.add(shape("tool", &pairs), at)
        };
        let item = self.items.get_mut(index)?;
        for (key, value) in spread(Some(v)) {
            if key == "append" || key == "id" || (key == "label" && !truthy(Some(&value))) {
                continue;
            }
            item.insert(key, value);
        }
        if let Some(more) = v.get("append").filter(|more| truthy(Some(more))) {
            let before = item
                .get("output")
                .filter(|output| truthy(Some(output)))
                .map_or_default(|output| string(Some(output)));
            let output = before + &string(Some(more));
            item.insert("output".into(), tail(&output).into());
        }
        Some(index)
    }

    fn done(&mut self, v: Option<&Value>, at: &Value) -> Vec<usize> {
        let field = |name: &str| v.and_then(|v| v.get(name)).filter(|v| truthy(Some(v)));
        let mut changed = Vec::new();
        for (index, item) in self.items.iter_mut().enumerate() {
            let think = kind_of(item) == "think" && !truthy(item.get("done"));
            if think {
                item.insert("done".into(), true.into());
                if item.get("ms").is_none_or(Value::is_null) {
                    let number = |value: Option<&Value>| match value {
                        Some(Value::Null) => Some(0.0),
                        other => other.and_then(Value::as_f64),
                    };
                    let spent = number(Some(at))
                        .zip(number(item.get("at")))
                        .map(|(to, from)| (to - from).max(0.0));
                    item.insert("ms".into(), spent.map_or(Value::Null, json_number));
                }
            } else if kind_of(item) == "text" && truthy(item.get("streaming")) {
                item.insert("streaming".into(), false.into());
            } else {
                continue;
            }
            changed.push(index);
        }
        let status = if field("stopped").is_some() {
            "stopped"
        } else {
            "done"
        };
        for (index, item) in self.items.iter_mut().enumerate() {
            if kind_of(item) == "tool"
                && item.get("status").and_then(Value::as_str) == Some("running")
            {
                item.insert("status".into(), status.into());
                changed.push(index);
            }
        }
        if let Some(error) = field("error") {
            changed.push(self.add(shape("error", &[("text", Some(error))]), at));
        }
        if field("stopped").is_some() {
            let stopped = json!("Stopped");
            changed.push(self.add(shape("note", &[("text", Some(&stopped))]), at));
        }
        if truthy(Some(&self.started_at)) {
            let spent = at
                .as_f64()
                .or(at.is_null().then_some(0.0))
                .zip(self.started_at.as_f64())
                .map_or(Value::Null, |(to, from)| json_number(to - from));
            changed.push(self.add(shape("turn", &[("ms", Some(&spent))]), at));
        }
        self.busy = false;
        self.started_at = Value::Null;
        self.asks.clear();
        self.status = Some("".into());
        changed
    }

    fn change(&mut self, kind: &str, v: Option<&Value>, at: &Value) -> Option<Vec<usize>> {
        let whole = v.unwrap_or(&Value::Null);
        let changed = match kind {
            "user" => {
                let mut item = shape("user", &[]);
                item.extend(spread(v));
                vec![self.add(item, at)]
            }
            "landed" => {
                let key = whole.get("key");
                let found = self
                    .items
                    .iter_mut()
                    .enumerate()
                    .find(|(_, x)| kind_of(x) == "user" && x.get("key") == key);
                found.map_or_else(Vec::new, |(index, item)| {
                    item.insert("pending".into(), false.into());
                    vec![index]
                })
            }
            "returned" => {
                self.returned(whole.get("keys"));
                return None;
            }
            "text" => vec![self.text(whole, at)],
            "think" => vec![self.think(whole, at)],
            "tool" => self.tool(whole, at).into_iter().collect(),
            "todos" => {
                self.todos = v.cloned();
                Vec::new()
            }
            "ask" => {
                if !self.asks.iter().any(|a| a.get("id") == whole.get("id")) {
                    self.asks.push(whole.clone());
                }
                Vec::new()
            }
            "asked" => {
                self.asks.retain(|a| a.get("id") != whole.get("id"));
                Vec::new()
            }
            "usage" => {
                let mut usage = spread(Some(&self.usage));
                usage.extend(spread(v).into_iter().filter(|(_, x)| !x.is_null()));
                self.usage = usage.into();
                Vec::new()
            }
            "model" => {
                self.model = v.cloned();
                Vec::new()
            }
            "status" => {
                self.status = v.cloned();
                Vec::new()
            }
            "mail" => {
                let mut item = spread(v);
                put(&mut item, "kind", Some(&json!("mail")));
                vec![self.add(item, at)]
            }
            "note" => vec![self.add(shape("note", &[("text", v)]), at)],
            "error" => {
                self.status = Some("".into());
                vec![self.add(shape("error", &[("text", v)]), at)]
            }
            "start" => {
                self.busy = true;
                self.started_at = at.clone();
                self.status = Some("".into());
                self.todos = Some(Value::Null);
                Vec::new()
            }
            "turn" => {
                let ms = whole.get("ms").cloned().unwrap_or_default();
                vec![self.add(shape("turn", &[("ms", Some(&ms))]), at)]
            }
            "done" => self.done(v, at),
            _ => Vec::new(),
        };
        Some(changed)
    }

    pub fn apply(&mut self, kind: &str, value: Option<&Value>, at: &Value) -> Option<Vec<Item>> {
        let changed = self.change(kind, value, at)?;
        Some(
            changed
                .into_iter()
                .filter_map(|index| self.items.get(index).cloned())
                .collect(),
        )
    }

    #[must_use]
    pub fn from_events(events: &[Value], extra: &Value) -> Self {
        let mut t = Self::create(extra);
        for event in events {
            let kind = event
                .get("kind")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let at = event.get("at").unwrap_or(&Value::Null);
            t.change(kind, event.get("value"), at);
        }
        for item in &mut t.items {
            if kind_of(item) == "text" {
                item.insert("streaming".into(), false.into());
            }
            if kind_of(item) == "think" {
                item.insert("done".into(), true.into());
            }
        }
        t
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::Outcome;

    fn replay(events: &str, rebuilt: &str, live: &str) -> Outcome {
        let events: Vec<Value> = serde_json::from_str(events)?;
        let built = Transcript::from_events(&events, &json!({}));
        assert_eq!(serde_json::to_string(&built)?, rebuilt);
        let mut t = Transcript::create(&json!({}));
        for event in &events {
            let kind = event.get("kind").and_then(Value::as_str).ok_or("kind")?;
            let at = event.get("at").unwrap_or(&Value::Null);
            t.apply(kind, event.get("value"), at);
        }
        assert_eq!(serde_json::to_string(&t)?, live);
        Ok(())
    }

    #[test]
    fn recorded_turn_matches_the_recording() -> Outcome {
        replay(
            r#"[{"kind":"start","value":{},"at":1000},{"kind":"user","value":{"key":"k1","text":"hi","pending":true},"at":1001},{"kind":"landed","value":{"key":"k1"},"at":1002},{"kind":"think","value":{"id":"k","delta":"hmm "},"at":1100},{"kind":"text","value":{"id":"a","delta":"partial 😀"},"at":1200},{"kind":"tool","value":{"id":"t1","name":"Bash","label":"ls","status":"running"},"at":1300},{"kind":"tool","value":{"id":"t1","append":"file1\n"},"at":1301},{"kind":"tool","value":{"id":"t1","label":""},"at":1302},{"kind":"tool","value":{"id":"ghost","status":"done"},"at":1303},{"kind":"status","value":"Compacting","at":1304},{"kind":"usage","value":{"used":100,"window":200000,"cost":null},"at":1305},{"kind":"usage","value":{"cost":0.5},"at":1306},{"kind":"done","value":{},"at":4000}]"#,
            r#"{"items":[{"kind":"user","key":"k1","text":"hi","pending":false,"at":1001},{"kind":"think","id":"k","text":"hmm ","key":"n1","at":1100,"done":true,"ms":2900},{"kind":"text","id":"a","text":"partial 😀","key":"n2","at":1200,"streaming":false},{"kind":"tool","id":"t1","name":"Bash","label":"ls","status":"done","key":"n3","at":1300,"output":"file1\n"},{"kind":"turn","ms":3000,"key":"n4","at":4000}],"asks":[],"todos":null,"usage":{"used":100,"window":200000,"cost":0.5},"model":null,"status":"","busy":false,"startedAt":null,"count":4}"#,
            r#"{"items":[{"kind":"user","key":"k1","text":"hi","pending":false,"at":1001},{"kind":"think","id":"k","text":"hmm ","key":"n1","at":1100,"done":true,"ms":2900},{"kind":"text","id":"a","text":"partial 😀","key":"n2","at":1200,"streaming":false},{"kind":"tool","id":"t1","name":"Bash","label":"ls","status":"done","key":"n3","at":1300,"output":"file1\n"},{"kind":"turn","ms":3000,"key":"n4","at":4000}],"asks":[],"todos":null,"usage":{"used":100,"window":200000,"cost":0.5},"model":null,"status":"","busy":false,"startedAt":null,"count":4}"#,
        )
    }

    #[test]
    fn recorded_stopped_matches_the_recording() -> Outcome {
        replay(
            r#"[{"kind":"user","value":{"key":"u1","text":"one","pending":true},"at":1},{"kind":"text","value":{"id":"a","delta":"x"},"at":2},{"kind":"user","value":{"key":"u2","text":"two"},"at":3},{"kind":"tool","value":{"id":7,"name":"Edit"},"at":4},{"kind":"returned","value":{"keys":["u1"]},"at":5},{"kind":"text","value":{"id":"a","text":"final"},"at":6},{"kind":"start","value":{},"at":7},{"kind":"ask","value":{"id":"q1","tool":"Bash"},"at":8},{"kind":"ask","value":{"id":"q1","tool":"Bash"},"at":9},{"kind":"ask","value":{"id":"q2"},"at":10},{"kind":"asked","value":{"id":"q1"},"at":11},{"kind":"todos","value":[{"text":"a","status":"pending"}],"at":12},{"kind":"done","value":{"stopped":true,"error":"Not logged in"},"at":20}]"#,
            r#"{"items":[{"kind":"text","id":"a","text":"final","key":"n1","at":2,"streaming":false},{"kind":"user","key":"u2","text":"two","at":3},{"kind":"tool","id":7,"name":"Edit","label":"","status":"stopped","key":"n2","at":4},{"kind":"error","text":"Not logged in","key":"n3","at":20},{"kind":"note","text":"Stopped","key":"n4","at":20},{"kind":"turn","ms":13,"key":"n5","at":20}],"asks":[],"todos":[{"text":"a","status":"pending"}],"usage":null,"model":null,"status":"","busy":false,"startedAt":null,"count":5}"#,
            r#"{"items":[{"kind":"text","id":"a","text":"final","key":"n1","at":2,"streaming":false},{"kind":"user","key":"u2","text":"two","at":3},{"kind":"tool","id":7,"name":"Edit","label":"","status":"stopped","key":"n2","at":4},{"kind":"error","text":"Not logged in","key":"n3","at":20},{"kind":"note","text":"Stopped","key":"n4","at":20},{"kind":"turn","ms":13,"key":"n5","at":20}],"asks":[],"todos":[{"text":"a","status":"pending"}],"usage":null,"model":null,"status":"","busy":false,"startedAt":null,"count":5}"#,
        )
    }

    #[test]
    fn recorded_cards_matches_the_recording() -> Outcome {
        replay(
            r#"[{"kind":"mail","value":{"from":"Vega","text":"note","kind":"x"},"at":5},{"kind":"note","value":"one","at":6},{"kind":"status","value":"Working","at":7},{"kind":"error","value":"Boom","at":8},{"kind":"bogus","value":{"x":1},"at":9},{"kind":"model","value":"claude-fake","at":10},{"kind":"turn","value":{"ms":12},"at":11},{"kind":"turn","at":12},{"kind":"think","value":{"id":"k","text":"all","sealed":true,"ms":0,"done":true},"at":13}]"#,
            r#"{"items":[{"from":"Vega","text":"note","kind":"mail","key":"n1","at":5},{"kind":"note","text":"one","key":"n2","at":6},{"kind":"error","text":"Boom","key":"n3","at":8},{"kind":"turn","ms":12,"key":"n4","at":11},{"kind":"turn","ms":null,"key":"n5","at":12},{"kind":"think","id":"k","text":"all","key":"n6","at":13,"sealed":true,"ms":0,"done":true}],"asks":[],"todos":null,"usage":null,"model":"claude-fake","status":"","busy":false,"startedAt":null,"count":6}"#,
            r#"{"items":[{"from":"Vega","text":"note","kind":"mail","key":"n1","at":5},{"kind":"note","text":"one","key":"n2","at":6},{"kind":"error","text":"Boom","key":"n3","at":8},{"kind":"turn","ms":12,"key":"n4","at":11},{"kind":"turn","ms":null,"key":"n5","at":12},{"kind":"think","id":"k","text":"all","key":"n6","at":13,"sealed":true,"ms":0,"done":true}],"asks":[],"todos":null,"usage":null,"model":"claude-fake","status":"","busy":false,"startedAt":null,"count":6}"#,
        )
    }

    #[test]
    fn recorded_open_matches_the_recording() -> Outcome {
        replay(
            r#"[{"kind":"user","value":{"text":"hi"},"at":1},{"kind":"think","value":{"id":"k","delta":"hm"},"at":null},{"kind":"text","value":{"id":"a","delta":"part"},"at":3}]"#,
            r#"{"items":[{"kind":"user","text":"hi","key":"n1","at":1},{"kind":"think","id":"k","text":"hm","key":"n2","at":null,"done":true},{"kind":"text","id":"a","text":"part","key":"n3","at":3,"streaming":false}],"asks":[],"todos":null,"usage":null,"model":null,"status":"","busy":false,"startedAt":null,"count":3}"#,
            r#"{"items":[{"kind":"user","text":"hi","key":"n1","at":1},{"kind":"think","id":"k","text":"hm","key":"n2","at":null},{"kind":"text","id":"a","text":"part","key":"n3","at":3,"streaming":true}],"asks":[],"todos":null,"usage":null,"model":null,"status":"","busy":false,"startedAt":null,"count":3}"#,
        )
    }

    #[test]
    fn tool_output_keeps_its_last_units_and_saved_items_stay_live() {
        let mut t = Transcript::create(&json!({}));
        let at = json!(1);
        t.apply("tool", Some(&json!({ "id": "t", "name": "Bash" })), &at);
        for letter in ["a", "b"] {
            let more = json!({ "id": "t", "append": letter.repeat(10_000) });
            t.apply("tool", Some(&more), &at);
        }
        let output = t.items.first().and_then(|item| item.get("output"));
        let output = output.and_then(Value::as_str).unwrap_or_default();
        assert_eq!(output.len(), OUTPUT_CHARS);
        assert!(output.ends_with(&"b".repeat(10_000)));
        let saved = json!({ "items": [{ "kind": "text", "id": "a", "text": "so far", "key": "n1" }], "count": 1 });
        let mut t = Transcript::create(&saved);
        t.apply(
            "text",
            Some(&json!({ "id": "a", "delta": " and more" })),
            &at,
        );
        assert_eq!(t.items.len(), 1);
        assert_eq!(
            t.items.first().and_then(|item| item.get("text")),
            Some(&json!("so far and more"))
        );
    }
}
