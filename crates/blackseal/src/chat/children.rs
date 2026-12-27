use serde::Serialize;

use super::Status;
use crate::chat::rows::one_line;

const MAX_CHILDREN: usize = 64;
const MAX_LOG: usize = 20;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeChild {
    pub id: String,
    pub source: &'static str,
    pub name: String,
    pub task: String,
    pub step: String,
    pub status: Status,
    pub started_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub log: Vec<String>,
}

#[derive(Clone, Debug, Default)]
pub(super) struct Children {
    items: Vec<NativeChild>,
    dirty: bool,
}

impl Children {
    pub(super) fn start(
        &mut self,
        id: &str,
        source: &'static str,
        name: &str,
        task: &str,
        model: Option<String>,
        now: i64,
    ) {
        if id.is_empty() {
            return;
        }
        let name = one_line(name, 60);
        let name = if name.is_empty() {
            "Subagent".to_owned()
        } else {
            name
        };
        let task = one_line(task, 120);
        let model = model
            .map(|value| one_line(&value, 60))
            .filter(|value| !value.is_empty());
        if let Some(child) = self.items.iter_mut().find(|child| child.id == id) {
            let mut changed = false;
            if child.name == "Subagent" && name != "Subagent" {
                child.name = name;
                changed = true;
            }
            if child.task.is_empty() && !task.is_empty() {
                child.task = task;
                changed = true;
            }
            if child.model.is_none() && model.is_some() {
                child.model = model;
                changed = true;
            }
            if child.status != Status::Running {
                child.status = Status::Running;
                changed = true;
            }
            if changed {
                self.dirty = true;
            }
            return;
        }
        if self.items.len() >= MAX_CHILDREN
            && let Some(pos) = self
                .items
                .iter()
                .position(|child| child.status != Status::Running)
        {
            self.items.remove(pos);
        }
        if self.items.len() >= MAX_CHILDREN {
            self.items.remove(0);
        }
        self.items.push(NativeChild {
            id: id.to_owned(),
            source,
            name,
            task,
            step: String::new(),
            status: Status::Running,
            started_at: now,
            model,
            output: None,
            log: Vec::new(),
        });
        self.dirty = true;
    }

    pub(super) fn step(&mut self, id: &str, source: &'static str, text: &str, now: i64) {
        if id.is_empty() {
            return;
        }
        let text = one_line(text, 140);
        if text.is_empty() {
            return;
        }
        if !self.items.iter().any(|child| child.id == id) {
            self.start(id, source, "Subagent", "", None, now);
        }
        let Some(child) = self.items.iter_mut().find(|child| child.id == id) else {
            return;
        };
        let mut changed = false;
        if child.step != text {
            child.step.clone_from(&text);
            changed = true;
        }
        if child.log.last().map(String::as_str) != Some(text.as_str()) {
            if child.log.len() >= MAX_LOG {
                child.log.remove(0);
            }
            child.log.push(text);
            changed = true;
        }
        if changed {
            self.dirty = true;
        }
    }

    pub(super) fn alias(&mut self, old_id: &str, new_id: &str) {
        if old_id.is_empty() || new_id.is_empty() || old_id == new_id {
            return;
        }
        if self.items.iter().any(|child| child.id == new_id) {
            let Some(old_pos) = self.items.iter().position(|child| child.id == old_id) else {
                return;
            };
            let old = self.items.remove(old_pos);
            if let Some(target) = self.items.iter_mut().find(|child| child.id == new_id) {
                if target.name == "Subagent" && old.name != "Subagent" {
                    target.name = old.name;
                }
                if target.task.is_empty() && !old.task.is_empty() {
                    target.task = old.task;
                }
                if target.model.is_none() {
                    target.model = old.model;
                }
                target.started_at = target.started_at.min(old.started_at);
            }
            self.dirty = true;
            return;
        }
        if let Some(child) = self.items.iter_mut().find(|child| child.id == old_id) {
            new_id.clone_into(&mut child.id);
            self.dirty = true;
        }
    }

    pub(super) fn set_output(&mut self, id: &str, text: &str) {
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return;
        }
        let clipped: String = trimmed.chars().take(4000).collect();
        if let Some(child) = self.items.iter_mut().find(|child| child.id == id)
            && child.output.as_deref() != Some(clipped.as_str())
        {
            child.output = Some(clipped);
            self.dirty = true;
        }
    }

    pub(super) fn finish(&mut self, id: &str, status: Status, note: Option<&str>) {
        let Some(child) = self.items.iter_mut().find(|child| child.id == id) else {
            return;
        };
        let mut changed = false;
        if child.status != status {
            child.status = status;
            changed = true;
        }
        if let Some(note) = note.map(|text| one_line(text, 140)).filter(|t| !t.is_empty()) {
            if child.step != note {
                child.step.clone_from(&note);
                changed = true;
            }
            if child.log.last().map(String::as_str) != Some(note.as_str()) {
                if child.log.len() >= MAX_LOG {
                    child.log.remove(0);
                }
                child.log.push(note);
                changed = true;
            }
        }
        if changed {
            self.dirty = true;
        }
    }

    pub(super) fn finish_all(&mut self) {
        let mut changed = false;
        for child in &mut self.items {
            if child.status == Status::Running {
                child.status = Status::Done;
                changed = true;
            }
        }
        if changed {
            self.dirty = true;
        }
    }

    pub(super) fn clear(&mut self) {
        if !self.items.is_empty() {
            self.items.clear();
            self.dirty = true;
        }
    }

    pub(super) fn take_dirty(&mut self) -> Option<Vec<NativeChild>> {
        if !self.dirty {
            return None;
        }
        self.dirty = false;
        Some(self.items.clone())
    }

    pub(super) fn slice(&self) -> &[NativeChild] {
        &self.items
    }
}
