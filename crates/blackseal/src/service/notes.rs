use std::{
    fs,
    io::{ErrorKind, Write as _},
    path::{Path, PathBuf},
};

use serde_json::{Value, json};

use super::{Desk, Outcome, fail, folder_at, text, uuid};
use crate::{
    brain::{Note, write},
    store::{create_dir, private},
    text::trim,
    workspace,
};

fn put_back(root: &str, undo: &str, name: &str) -> Outcome<()> {
    let root = fs::canonicalize(root)?;
    let trash = root.join(".trash");
    let kept = workspace::normalize(Path::new(undo));
    let target = root.join(format!("{name}.md"));
    let hidden = |part: &str| part.is_empty() || part.starts_with('.');
    let parent = target.parent().unwrap_or(&root);
    let sound = kept.parent() == Some(&trash)
        && kept.extension().is_some_and(|end| end == "md")
        && !name.split('/').any(hidden)
        && fs::canonicalize(&trash)? == trash
        && fs::canonicalize(parent)? == parent
        && fs::symlink_metadata(&kept)?.is_file();
    if !sound {
        return fail("That note can't be restored.");
    }
    let content = fs::read(&kept)?;
    let mut options = fs::OpenOptions::new();
    let made = private(options.write(true).create_new(true)).open(&target);
    let mut file = match made {
        Err(error) if error.kind() == ErrorKind::AlreadyExists => {
            return fail("A note with this name exists again.");
        }
        made => made?,
    };
    if let Err(error) = file.write_all(&content) {
        fs::remove_file(&target).ok();
        return Err(error.into());
    }
    fs::remove_file(&kept)?;
    Ok(())
}

impl Desk {
    fn note_path(&self, name: &str) -> PathBuf {
        Path::new(self.setting("brainRoot")).join(format!("{name}.md"))
    }

    fn note(&mut self, name: &str) -> Option<Note> {
        let root = self.setting("brainRoot").to_owned();
        let notes = self.brain.load(&root);
        notes.into_iter().find(|note| note.name == name)
    }

    pub(super) fn notes(&mut self) -> Value {
        let root = self.setting("brainRoot").to_owned();
        serde_json::to_value(self.brain.load(&root)).unwrap_or_default()
    }

    pub(super) fn note_file(&mut self, name: &str) -> Outcome {
        if self.note(name).is_none() {
            return fail("That note is gone.");
        }
        Ok(self.note_path(name).to_string_lossy().into())
    }

    pub(super) fn save_note(&mut self, args: &Value) -> Outcome {
        let root = self.setting("brainRoot").to_owned();
        let from = text(args, "root");
        if !from.is_empty() && from != root {
            return fail("The notes folder changed. Copy your edits before continuing.");
        }
        let name = text(args, "name");
        let end = name.len().saturating_sub(3);
        let name = match name.get(end..) {
            Some(ending) if ending.eq_ignore_ascii_case(".md") => name.get(..end).unwrap_or(name),
            _ => name,
        };
        let rev = Some(text(args, "rev")).filter(|rev| !rev.is_empty());
        let fresh = rev.is_none() && !name.is_empty() && !name.contains('/');
        let folder = Path::new(&root).join("Notes");
        let name = if fresh && workspace::is_folder(&folder.to_string_lossy()) {
            format!("Notes/{name}")
        } else {
            name.to_owned()
        };
        write(&root, &name, text(args, "text"), rev)?;
        Ok(self.notes())
    }

    pub(super) fn rename_note(&mut self, args: &Value) -> Outcome {
        let name = text(args, "name");
        let Some(note) = self.note(name) else {
            return fail("That note is gone.");
        };
        if note.rev != text(args, "rev") {
            return fail("This note changed on disk. Reopen it before renaming.");
        }
        let title = trim(text(args, "to"));
        if title.is_empty() || title.contains('/') {
            return fail("Choose a title without folder separators.");
        }
        let next = Path::new(name).with_file_name(title);
        let next = next.to_string_lossy();
        write(self.setting("brainRoot"), &next, &note.text, None)?;
        fs::remove_file(self.note_path(name))?;
        Ok(json!({ "name": next, "notes": self.notes() }))
    }

    pub(super) fn remove_note(&mut self, args: &Value) -> Outcome {
        let name = text(args, "name");
        let Some(note) = self.note(name) else {
            return fail("That note is already gone.");
        };
        if note.rev != text(args, "rev") {
            return fail("This note changed on disk. Refresh before deleting it.");
        }
        let trash = Path::new(self.setting("brainRoot")).join(".trash");
        create_dir(&trash)?;
        if fs::symlink_metadata(&trash)?.is_symlink() {
            return fail("Use a trash folder inside the vault.");
        }
        let kept = trash.join(format!("{}.md", uuid()));
        fs::rename(self.note_path(name), &kept)?;
        Ok(json!({ "undo": kept.to_string_lossy(), "name": name }))
    }

    pub(super) fn restore_note(&mut self, args: &Value) -> Outcome {
        put_back(
            self.setting("brainRoot"),
            text(args, "undo"),
            text(args, "name"),
        )?;
        Ok(self.notes())
    }

    pub(super) fn set_brain(&mut self, dir: &str) -> Outcome<()> {
        let chosen = folder_at(dir)?;
        let organization = self.setting("organization").to_owned();
        let root = if chosen == organization {
            Path::new(&chosen).join("Brain").to_string_lossy().into()
        } else {
            chosen
        };
        let mut next = self.store.state.clone();
        next.insert("brainRoot".into(), root.into());
        workspace::initialize(&mut next, &organization)?;
        self.store.state = next;
        for agent in self.idle_sessions() {
            self.close_chat(&agent);
        }
        Ok(())
    }
}
