use std::{collections::HashMap, io};

use serde_json::{Map, Value};

#[derive(Default)]
pub struct Secrets {
    opened: HashMap<String, String>,
}

impl Secrets {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    pub fn learn(&mut self, pairs: &Value) {
        for (sealed, plain) in pairs.as_object().into_iter().flatten() {
            if let Some(plain) = plain.as_str() {
                self.opened.insert(sealed.clone(), plain.to_owned());
            }
        }
    }

    pub fn open(&self, sealed: &str, what: &str) -> io::Result<&str> {
        self.opened.get(sealed).map(String::as_str).ok_or_else(|| {
            let how = if cfg!(windows) {
                "Open Blackseal to use "
            } else {
                "Open Blackseal and unlock your Mac Keychain to use "
            };
            io::Error::other(format!("{how}{what}, or save it again."))
        })
    }

    #[must_use]
    pub fn missing(&self, state: &Map<String, Value>) -> Vec<String> {
        let keys = state
            .get("keys")
            .and_then(Value::as_object)
            .into_iter()
            .flat_map(Map::values);
        let servers = state
            .get("servers")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|server| server.get("sealed"));
        keys.chain(servers)
            .filter_map(Value::as_str)
            .filter(|sealed| !sealed.is_empty() && !self.opened.contains_key(*sealed))
            .map(str::to_owned)
            .collect()
    }
}
