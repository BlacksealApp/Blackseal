use serde_json::{Map, Value, json};

use super::{Desk, Outcome, text, uuid};
use crate::text::cut;

pub(super) struct Delivered {
    pub id: String,
    pub delivery: Option<String>,
}

impl Desk {
    pub(super) fn user_wake(
        &mut self,
        to: &str,
        (kind, title, body): (&str, &str, &str),
        extra: Map<String, Value>,
    ) -> Outcome<Delivered> {
        let name = text(self.agent(to)?, "name");
        let id = uuid();
        let mut letter = json!({
            "id": id,
            "kind": kind,
            "user": true,
            "from": "You",
            "toId": to,
            "toName": name,
            "title": title,
            "body": cut(body, 12_000),
            "depth": 0,
            "at": self.now,
            "read": true,
            "agentRead": false,
            "wake": true,
            "files": [],
        });
        if let Some(letter) = letter.as_object_mut() {
            letter.extend(extra);
        }
        self.store.mail.insert(0, letter.clone());
        let delivery = self.wake(&letter);
        if let Some(letter) = self.letter_mut(&id) {
            letter.insert("delivery".into(), delivery.clone().into());
        }
        self.save();
        self.sync();
        Ok(Delivered { id, delivery })
    }

    pub(super) fn letter(&self, id: &str) -> Option<&Value> {
        self.store
            .mail
            .iter()
            .find(|letter| text(letter, "id") == id)
    }

    pub(super) fn letter_mut(&mut self, id: &str) -> Option<&mut Map<String, Value>> {
        self.store
            .mail
            .iter_mut()
            .find(|letter| text(letter, "id") == id)?
            .as_object_mut()
    }
}
