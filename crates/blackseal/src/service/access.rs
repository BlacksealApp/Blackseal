use serde_json::{Value, json};

use super::{Desk, Outcome, fail, text, uuid};
use crate::{
    text::{cut, trim},
    workspace,
};

const MAX_TARGET: usize = 120;
const MAX_WHY: usize = 500;
const MAX_HOW: usize = 300;
const MAX_PATH: usize = 512;

#[must_use]
pub(super) fn is_broad_path(raw: &str) -> bool {
    let cleaned = trim(raw)
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_ascii_lowercase();
    if cleaned.is_empty() || cleaned == "~" || cleaned == "/" {
        return true;
    }
    if cleaned.len() == 2 && cleaned.ends_with(':') {
        return true;
    }
    if matches!(
        cleaned.as_str(),
        "/users"
            | "/home"
            | "/applications"
            | "/library"
            | "/system"
            | "/var"
            | "/etc"
            | "/opt"
            | "c:/users"
            | "c:/windows"
            | "c:/program files"
            | "c:/program files (x86)"
    ) {
        return true;
    }
    let parts: Vec<&str> = cleaned
        .split('/')
        .filter(|part| !part.is_empty())
        .collect();
    if parts.len() == 2 && matches!(parts.first().copied(), Some("users" | "home")) {
        return true;
    }
    if parts.len() == 3
        && matches!(parts.first().copied(), Some("users" | "home"))
        && matches!(
            parts.get(2).copied(),
            Some("desktop" | "documents" | "downloads" | "pictures" | "movies" | "music")
        )
    {
        return true;
    }
    if parts.len() == 3
        && parts.first().is_some_and(|p| p.ends_with(':'))
        && parts.get(1).copied() == Some("users")
    {
        return true;
    }
    if parts.len() == 4
        && parts.first().is_some_and(|p| p.ends_with(':'))
        && parts.get(1).copied() == Some("users")
        && matches!(
            parts.get(3).copied(),
            Some("desktop" | "documents" | "downloads" | "pictures" | "videos" | "music")
        )
    {
        return true;
    }
    false
}

impl Desk {
    pub(super) fn request_access(&mut self, sender: &str, args: &Value) -> Outcome {
        let pane = self.agent(sender)?;
        let from_name = text(pane, "name").to_owned();
        let target = trim(text(args, "target"));
        let target = if target.is_empty() {
            trim(text(args, "message"))
        } else {
            target
        };
        if target.is_empty() {
            return fail("Name the folder, app, or resource you need access to.");
        }
        let target = cut(target, MAX_TARGET);
        let why = cut(trim(text(args, "why")), MAX_WHY);
        let why = if why.is_empty() {
            cut(trim(text(args, "message")), MAX_WHY)
        } else {
            why
        };
        let how = cut(trim(text(args, "how")), MAX_HOW);
        let suggested = match text(args, "suggested_mode") {
            "write" => "write",
            _ => "read",
        };
        let path_hint = cut(trim(text(args, "path")), MAX_PATH);
        let id = uuid();
        let title = format!("{from_name} needs access to {target}");
        let body = if why.is_empty() {
            "Choose a folder path and pick Read-only (recommended) or Read & Write."
        } else {
            why
        };
        let letter = json!({
            "id": id,
            "kind": "access",
            "from": from_name,
            "fromId": sender,
            "title": title,
            "body": body,
            "target": target,
            "why": why,
            "how": how,
            "pathHint": path_hint,
            "suggestedMode": suggested,
            "blocking": true,
            "at": self.now,
            "read": false,
        });
        let event = json!({
            "id": id,
            "kind": "access",
            "agent": sender,
            "from": from_name,
            "title": title,
        });
        self.store.mail.insert(0, letter);
        self.emit("arrived", &event);
        self.save();
        self.sync();
        Ok(json!({
            "id": id,
            "status": "pending",
            "note": "Access request sent to the user's Inbox and Home screen.",
        }))
    }

    pub(super) fn respond_access(&mut self, args: &Value) -> Outcome {
        let mail_id = text(args, "id");
        let mode = match text(args, "mode") {
            "read" => "read",
            "write" => "write",
            "deny" => "deny",
            _ => return fail("Choose Read-only, Read & Write, or Deny."),
        };
        let chosen_path = cut(trim(text(args, "path")), MAX_PATH);
        let Some(index) = self
            .store
            .mail
            .iter()
            .position(|letter| text(letter, "id") == mail_id && text(letter, "kind") == "access")
        else {
            return fail("Access request not found.");
        };
        let Some(letter) = self.store.mail.get(index) else {
            return fail("Access request not found.");
        };
        let from_id = text(letter, "fromId").to_owned();
        let target = text(letter, "target").to_owned();
        if mode != "deny" && chosen_path.is_empty() {
            return fail("Paste or choose a folder path first.");
        }
        let broad = mode != "deny" && is_broad_path(chosen_path);
        let answer_text = match mode {
            "read" => format!("Allowed (read-only): {chosen_path}"),
            "write" => format!("Allowed (read & write): {chosen_path}"),
            _ => "Denied".to_owned(),
        };
        if let Some(map) = self.store.mail.get_mut(index).and_then(Value::as_object_mut) {
            map.insert("read".into(), true.into());
            map.insert("answer".into(), answer_text.clone().into());
            map.insert("answeredAt".into(), json!(self.now));
            map.insert("accessMode".into(), mode.into());
            if !chosen_path.is_empty() {
                map.insert("accessPath".into(), chosen_path.into());
            }
        }
        if mode != "deny" {
            let grant_id = uuid();
            let grant = json!({
                "id": grant_id,
                "target": target,
                "path": chosen_path,
                "mode": mode,
                "broad": broad,
                "at": self.now,
            });
            self.edit_pane(&from_id, |pane| {
                let list = pane
                    .entry("accessGrants".to_owned())
                    .or_insert_with(|| json!([]));
                if let Some(items) = list.as_array_mut() {
                    items.push(grant);
                }
            });
        }
        let reply_id = uuid();
        let reply_body = match mode {
            "read" => format!(
                "Access granted for **{target}** (read-only): `{chosen_path}`. Do not modify or delete files here."
            ),
            "write" => format!(
                "Access granted for **{target}** (read & write): `{chosen_path}`. Stay strictly inside this folder."
            ),
            _ => format!("Access request for **{target}** was denied."),
        };
        if let Some(pane) = self.found(&from_id) {
            let cwd = workspace::folder(&self.store.state, pane).path;
            let to_name = text(pane, "name").to_owned();
            let reply = json!({
                "id": reply_id,
                "kind": "message",
                "from": "You",
                "to": to_name,
                "toId": from_id,
                "user": true,
                "title": format!("Access: {target}"),
                "body": reply_body,
                "cwd": cwd,
                "at": self.now,
                "read": true,
                "agentRead": false,
            });
            self.store.mail.insert(0, reply);
        }
        self.save();
        self.sync();
        Ok(json!({
            "id": mail_id,
            "mode": mode,
            "path": chosen_path,
            "broad": broad,
            "answer": answer_text,
        }))
    }

    pub(super) fn revoke_access(&mut self, agent_id: &str, grant_id: &str) -> Outcome<()> {
        self.agent(agent_id)?;
        let mut removed = false;
        self.edit_pane(agent_id, |pane| {
            if let Some(items) = pane.get_mut("accessGrants").and_then(Value::as_array_mut) {
                let before = items.len();
                items.retain(|item| text(item, "id") != grant_id);
                removed = items.len() != before;
            }
        });
        if !removed {
            return fail("Access grant not found.");
        }
        self.save();
        self.sync();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::is_broad_path;

    #[test]
    fn flags_broad_and_risky_paths() {
        assert!(is_broad_path("/"));
        assert!(is_broad_path("C:\\"));
        assert!(is_broad_path("C:/"));
        assert!(is_broad_path("~"));
        assert!(is_broad_path("/Users/alice"));
        assert!(is_broad_path("/Users/alice/Documents"));
        assert!(is_broad_path("C:\\Users\\alice"));
        assert!(is_broad_path("C:\\Users\\alice\\Desktop"));
        assert!(!is_broad_path("C:\\WolfWorld"));
        assert!(!is_broad_path("/Users/alice/Projects/WolfFilm"));
    }
}
