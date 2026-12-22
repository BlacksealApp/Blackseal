use std::{
    collections::{HashMap, HashSet},
    io,
};

use serde_json::Value;

const REASONS: [&str; 4] = [
    "related test",
    "dependency",
    "missing context",
    "unexpected failure",
];

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Mode {
    Quick,
    Standard,
    Deep,
}

const MODES: [Mode; 3] = [Mode::Quick, Mode::Standard, Mode::Deep];

impl Mode {
    #[must_use]
    pub fn named(name: Option<&str>) -> Option<Self> {
        MODES.into_iter().find(|mode| Some(mode.name()) == name)
    }

    #[must_use]
    pub fn name(self) -> &'static str {
        match self {
            Self::Quick => "quick",
            Self::Standard => "standard",
            Self::Deep => "deep",
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Quick => "Quick Fix",
            Self::Standard => "Standard",
            Self::Deep => "Deep Work",
        }
    }

    fn target(self) -> Option<(usize, u64)> {
        match self {
            Self::Quick => Some((3, 150)),
            Self::Standard => Some((8, 500)),
            Self::Deep => None,
        }
    }

    #[must_use]
    pub fn prompt(self) -> String {
        let limit = match self.target() {
            Some((files, lines)) => format!(
                "Aim for {files} files or {lines} lines. If you need more, explain why with reason on the next code read."
            ),
            None => "No preset read target.".to_owned(),
        };
        format!(
            "[Blackseal · {} for this request] {limit} Use code search and read for project sources. Give a short reason in chat if expanding native reads. Verify with the narrowest relevant test.\n\n",
            self.label()
        )
    }
}

#[must_use]
pub fn strip(text: &str) -> &str {
    if !text.starts_with("[Blackseal · ") {
        return text;
    }
    MODES
        .into_iter()
        .find_map(|mode| text.strip_prefix(&mode.prompt()))
        .unwrap_or(text)
}

#[derive(Default)]
struct Read {
    files: HashSet<String>,
    lines: u64,
}

#[derive(Default)]
pub struct Scope(HashMap<String, Read>);

pub struct Request<'a> {
    pub file: &'a str,
    pub lines: u64,
    pub reason: Option<&'a str>,
}

impl Scope {
    pub fn charge(&mut self, task: &mut Value, new: &Request, now: i64) -> io::Result<()> {
        let mode = Mode::named(task.get("mode").and_then(Value::as_str));
        let Some((files, lines)) = mode.and_then(Mode::target).filter(|_| new.lines > 0) else {
            return Ok(());
        };
        let id = task.get("id").and_then(Value::as_str).unwrap_or_default();
        let read = self.0.entry(id.to_owned()).or_default();
        let fresh = !read.files.contains(new.file);
        let expanded = task.get("reason").and_then(Value::as_str).is_some();
        let Some(task) = task.as_object_mut() else {
            return Ok(());
        };
        if !expanded
            && (read.files.len() + usize::from(fresh) > files || read.lines + new.lines > lines)
        {
            let Some(reason) = new.reason.filter(|reason| REASONS.contains(reason)) else {
                return Err(io::Error::other(format!(
                    "Read target reached. Retry with reason: {}.",
                    REASONS.join(", ")
                )));
            };
            task.insert("reason".into(), reason.into());
            task.insert("expandedAt".into(), now.into());
        }
        if fresh {
            read.files.insert(new.file.to_owned());
        }
        read.lines += new.lines;
        task.insert("readFiles".into(), read.files.len().into());
        task.insert("readLines".into(), read.lines.into());
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::testing::{Outcome, Random, recorded};

    #[test]
    fn read_targets_match_the_javascript() -> Outcome {
        let mut random = Random(5);
        let reads: Vec<Value> = (0..400)
            .map(|_| {
                json!([
                    random.below(12),
                    format!("f{}", random.below(9)),
                    random.below(90),
                    random.pick(&["", "", "", "dependency", "because"])
                ])
            })
            .collect();
        let tasks = || -> Vec<Value> {
            (0..12)
                .map(|n| {
                    let mode = ["quick", "standard", "deep", "other"].get(n % 4).copied();
                    json!({ "id": format!("t{n}"), "mode": mode })
                })
                .collect()
        };
        let expected = recorded("read_targets_match_the_javascript", 
            "scope.cjs",
            "const turn = {};
             const said = input.reads.map(([n, file, lines, reason]) => {
               turn.task = input.tasks[n];
               try { lib.charge(turn, file, lines, reason); return null; } catch (e) { return e.message; }
             });
             for (const t of input.tasks) delete t.expandedAt;
             const prompts = ['quick', 'standard', 'deep'].map(m => lib.prompt(m));
             return [said, input.tasks, prompts, prompts.map(p => lib.strip(p + 'hi')), lib.strip('[Blackseal · x')];",
            &json!({ "reads": reads, "tasks": tasks() }),
        )?;
        let mut scope = Scope::default();
        let mut mine = tasks();
        let said: Vec<Option<String>> = reads
            .iter()
            .map(|read| {
                let text = |at: usize| read.get(at).and_then(Value::as_str);
                let number = |at: usize| read.get(at).and_then(Value::as_u64).unwrap_or(0);
                let task = usize::try_from(number(0))
                    .ok()
                    .and_then(|n| mine.get_mut(n))?;
                let request = Request {
                    file: text(1).unwrap_or_default(),
                    lines: number(2),
                    reason: text(3),
                };
                scope
                    .charge(task, &request, 1)
                    .err()
                    .map(|error| error.to_string())
            })
            .collect();
        for task in &mut mine {
            if let Some(task) = task.as_object_mut() {
                task.shift_remove("expandedAt");
            }
        }
        let prompts = MODES.map(Mode::prompt);
        let stripped = prompts
            .clone()
            .map(|prompt| strip(&(prompt + "hi")).to_owned());
        assert_eq!(
            json!([said, mine, prompts, stripped, strip("[Blackseal · x")]),
            expected
        );
        Ok(())
    }
}
