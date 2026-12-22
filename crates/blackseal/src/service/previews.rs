use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher as _, recommended_watcher};
use serde_json::{Value, json};

use super::{Desk, Outcome, Step, text};
use crate::{clock::Timer, files::SETTLE, limits::float, workspace};

pub(super) struct Watching {
    agent: String,
    serial: u64,
    watcher: Option<RecommendedWatcher>,
    timer: Option<Timer>,
}

impl Desk {
    pub(super) fn close_preview(&mut self, agent: &str) {
        self.previews.close(agent);
        let place = self
            .watching
            .iter()
            .position(|watching| watching.agent == agent);
        if let Some(place) = place {
            let mut gone = self.watching.swap_remove(place);
            self.cancel(gone.timer.take());
            drop(gone.watcher);
        }
    }

    pub(super) fn close_previews(&mut self) {
        while let Some(watching) = self.watching.last() {
            let agent = watching.agent.clone();
            self.close_preview(&agent);
        }
    }

    pub(super) fn preview(&mut self, args: &Value, on: bool) -> Outcome {
        let agent = text(args, "id").to_owned();
        self.close_preview(&agent);
        if !on {
            return Ok(Value::Null);
        }
        let pane = self.agent(&agent)?;
        let cwd = match self.job(&agent) {
            Some(job) if !job.cwd.is_empty() => job.cwd.clone(),
            _ => workspace::working_directory(&self.store.state, pane)?,
        };
        let cwd = self.previews.watch(&agent, &cwd)?;
        let serial = self.next();
        let (inbox, root) = (self.inbox.clone(), cwd.clone());
        let watcher = recommended_watcher(move |event: notify::Result<Event>| {
            for path in event.map_or_default(|event| event.paths) {
                if let Ok(name) = path.strip_prefix(&root) {
                    let name = name.to_string_lossy().into_owned();
                    let step: Step = Box::new(move |desk| desk.file_changed(serial, &name));
                    inbox.send(step).ok();
                }
            }
        });
        let watcher = watcher.ok().and_then(|mut eyes| {
            eyes.watch(cwd.as_ref(), RecursiveMode::Recursive).ok()?;
            Some(eyes)
        });
        self.watching.push(Watching {
            agent,
            serial,
            watcher,
            timer: None,
        });
        self.soon(move |desk| desk.show_preview(serial));
        Ok(json!({ "cwd": cwd }))
    }

    fn file_changed(&mut self, serial: u64, name: &str) {
        let at = float(self.now);
        let place = |watching: &&mut Watching| watching.serial == serial;
        let Some(watching) = self.watching.iter_mut().find(place) else {
            return;
        };
        if self.previews.changed(&watching.agent, name, at) {
            let old = watching.timer.take();
            self.cancel(old);
            let timer = self.after(SETTLE, move |desk| desk.show_preview(serial));
            if let Some(watching) = self.watching.iter_mut().find(place) {
                watching.timer = Some(timer);
            }
        }
    }

    fn show_preview(&mut self, serial: u64) {
        let place = self.watching.iter_mut();
        let Some(watching) = place.into_iter().find(|one| one.serial == serial) else {
            return;
        };
        watching.timer = None;
        if let Some(listing) = self.previews.publish(&watching.agent) {
            let listing = serde_json::to_value(listing).unwrap_or_default();
            self.emit("preview", &listing);
        }
    }
}
