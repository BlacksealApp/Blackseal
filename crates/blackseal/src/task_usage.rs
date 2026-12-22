use std::collections::{HashMap, VecDeque};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::{
    limits::{json_number, shown},
    store::truthy,
};

const KEPT: usize = 200;
const REMEMBERED: usize = 1024;

fn present<'de, D, T>(given: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(given).map(Some)
}

#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Row {
    pub id: String,
    pub agent: String,
    pub background: bool,
    pub at: i64,
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub docket: Option<Value>,
    pub requests: u64,
    pub calls: u64,
    pub measured: u64,
    #[serde(serialize_with = "shown")]
    pub bytes: f64,
    #[serde(serialize_with = "shown")]
    pub lines: f64,
    #[serde(rename = "rootId", skip_serializing_if = "Option::is_none")]
    pub root_id: Option<String>,
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub uncached: Option<Value>,
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub cached: Option<Value>,
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub output: Option<Value>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Task {
    pub id: String,
    pub agent: String,
}

fn find<'a>(rows: &'a mut [Row], task: &Task) -> Option<&'a mut Row> {
    rows.iter_mut()
        .find(|row| row.id == task.id && row.agent == task.agent)
}

pub struct Begin<'a> {
    pub agent: &'a str,
    pub id: &'a str,
    pub background: bool,
    pub parent: Option<&'a str>,
}

pub fn begin(rows: &mut Vec<Row>, docket: &[Value], new: &Begin, now: i64) -> Task {
    let task = Task {
        id: new.id.into(),
        agent: new.agent.into(),
    };
    if find(rows, &task).is_some() {
        return task;
    }
    let doing: Vec<&Value> = docket
        .iter()
        .filter(|item| {
            item.get("state").and_then(Value::as_str) == Some("doing")
                && item.get("who").and_then(Value::as_str) == Some(new.agent)
        })
        .collect();
    let mut row = Row {
        id: task.id.clone(),
        agent: task.agent.clone(),
        background: new.background,
        at: now,
        docket: match doing.as_slice() {
            [only] => only.get("id").cloned(),
            _ => Some(Value::Null),
        },
        ..Row::default()
    };
    if let Some(parent_id) = new
        .parent
        .filter(|parent| !parent.is_empty() && *parent != new.id)
    {
        let parent = rows.iter().find(|row| row.id == parent_id);
        let root = parent
            .and_then(|parent| parent.root_id.as_deref())
            .filter(|root| !root.is_empty());
        row.root_id = Some(root.unwrap_or(parent_id).into());
        if let Some(parent) = parent {
            row.docket.clone_from(&parent.docket);
        }
    }
    rows.insert(0, row);
    rows.truncate(KEPT);
    task
}

#[derive(Clone)]
struct Request {
    task: Task,
    counts: [Option<f64>; 3],
}

#[derive(Default)]
struct Turn {
    task: Option<Task>,
    tools: HashMap<String, (Task, bool)>,
}

#[derive(Default)]
pub struct Session {
    turn: Turn,
    requests: HashMap<String, Request>,
    order: VecDeque<String>,
}

fn key(value: &Value, name: &str) -> Option<String> {
    value
        .get(name)
        .filter(|id| !id.is_null())
        .map(Value::to_string)
}

impl Session {
    pub fn start(&mut self, task: Option<Task>) {
        self.turn = Turn {
            task,
            tools: HashMap::new(),
        };
    }

    pub fn change(&mut self, task: Task) {
        self.turn.task = Some(task);
    }

    pub fn usage(&mut self, rows: &mut [Row], request: &Value) {
        let Some(current) = self.turn.task.clone() else {
            return;
        };
        if !truthy(Some(request)) {
            return;
        }
        let id = key(request, "id");
        let previous = id.as_ref().and_then(|id| self.requests.get(id));
        let fresh = previous.is_none();
        let mut state = previous.cloned().unwrap_or(Request {
            task: current,
            counts: [None; 3],
        });
        let mut missing = Row::default();
        let row = match find(rows, &state.task) {
            Some(row) => row,
            None => &mut missing,
        };
        if fresh {
            row.requests += 1;
        }
        let targets = [&mut row.uncached, &mut row.cached, &mut row.output];
        let fields = ["uncached", "cached", "output"];
        for ((field, target), count) in fields.into_iter().zip(targets).zip(&mut state.counts) {
            let Some(n) = request
                .get(field)
                .and_then(Value::as_f64)
                .filter(|n| *n >= 0.0)
            else {
                if count.is_none() {
                    *target = Some(Value::Null);
                }
                continue;
            };
            let old = count.unwrap_or(0.0);
            if *target != Some(Value::Null) {
                let sum = target.as_ref().and_then(Value::as_f64).unwrap_or(0.0);
                *target = Some(json_number(sum + (n - old).max(0.0)));
            }
            *count = Some(n.max(old));
        }
        if let Some(id) = id
            && self.requests.insert(id.clone(), state).is_none()
        {
            self.order.push_back(id);
        }
        if self.requests.len() > REMEMBERED
            && let Some(oldest) = self.order.pop_front()
        {
            self.requests.remove(&oldest);
        }
    }

    pub fn tool(&mut self, rows: &mut [Row], report: &Value) {
        let Some(current) = self.turn.task.clone() else {
            return;
        };
        let Some(id) = key(report, "id") else {
            return;
        };
        let (task, measured) = self.turn.tools.entry(id).or_insert_with(|| {
            if let Some(row) = find(rows, &current) {
                row.calls += 1;
            }
            (current, false)
        });
        let size = |name| report.get(name).and_then(Value::as_f64);
        if !*measured && let (Some(bytes), Some(lines)) = (size("bytes"), size("lines")) {
            *measured = true;
            if let Some(row) = find(rows, task) {
                row.measured += 1;
                row.bytes += bytes;
                row.lines += lines;
            }
        }
    }
}
