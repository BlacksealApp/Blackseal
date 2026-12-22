use std::{
    sync::mpsc::{self, Receiver, RecvTimeoutError, Sender},
    thread,
    time::{Duration, Instant},
};

use serde::Deserialize;

pub const PACE: Duration = Duration::from_millis(200);
const STREAMED: [&str; 4] = ["text", "think", "tool", "usage"];

struct Said {
    line: String,
    waits: bool,
}

pub struct Relay(Sender<Said>);

impl Relay {
    pub fn start(pace: Duration, deliver: impl FnMut(&str) + Send + 'static) -> Self {
        let (inbox, said) = mpsc::channel();
        thread::spawn(move || run(pace, &said, deliver));
        Self(inbox)
    }

    pub fn say(&self, kind: &str, value: &str) {
        let line = format!("[{},{value}]", crate::client::quoted(kind));
        let waits = streamed(kind, value);
        self.0.send(Said { line, waits }).ok();
    }
}

fn streamed(kind: &str, value: &str) -> bool {
    #[derive(Deserialize)]
    struct Row<'a> {
        kind: &'a str,
    }
    match kind {
        "live" => true,
        "chat" => {
            serde_json::from_str::<Row<'_>>(value).is_ok_and(|row| STREAMED.contains(&row.kind))
        }
        _ => false,
    }
}

fn run(pace: Duration, said: &Receiver<Said>, mut deliver: impl FnMut(&str)) {
    let mut due = Instant::now();
    while let Ok(first) = said.recv() {
        let mut waits = first.waits;
        let mut batch = format!("[{}", first.line);
        while waits {
            let left = due.saturating_duration_since(Instant::now());
            match said.recv_timeout(left) {
                Ok(next) => {
                    batch.push(',');
                    batch.push_str(&next.line);
                    waits = next.waits;
                }
                Err(RecvTimeoutError::Timeout | RecvTimeoutError::Disconnected) => break,
            }
        }
        batch.push(']');
        deliver(&batch);
        due = Instant::now() + pace;
    }
}

#[cfg(test)]
mod tests {
    use std::{error::Error, sync::mpsc, time::Duration};

    use super::Relay;

    const LONG: Duration = Duration::from_secs(30);

    #[test]
    fn streamed_events_wait_together_and_others_push_them_out_in_order()
    -> Result<(), Box<dyn Error>> {
        let (out, seen) = mpsc::channel();
        let relay = Relay::start(LONG, move |batch| {
            out.send(batch.to_owned()).ok();
        });
        relay.say("chat", r#"{"kind":"text","seq":1}"#);
        assert_eq!(
            seen.recv_timeout(LONG)?,
            r#"[["chat",{"kind":"text","seq":1}]]"#
        );
        relay.say("chat", r#"{"kind":"text","seq":2}"#);
        relay.say("live", "{}");
        assert!(seen.recv_timeout(Duration::from_millis(50)).is_err());
        relay.say("chat", r#"{"kind":"done","seq":3}"#);
        assert_eq!(
            seen.recv_timeout(LONG)?,
            r#"[["chat",{"kind":"text","seq":2}],["live",{}],["chat",{"kind":"done","seq":3}]]"#
        );
        Ok(())
    }

    #[test]
    fn a_waiting_event_is_sent_when_its_time_comes() -> Result<(), Box<dyn Error>> {
        let (out, seen) = mpsc::channel();
        let relay = Relay::start(Duration::from_millis(20), move |batch| {
            out.send(batch.to_owned()).ok();
        });
        relay.say("live", "1");
        relay.say("live", "2");
        let mut all = String::new();
        while !all.contains('2') {
            all.push_str(&seen.recv_timeout(LONG)?);
        }
        assert!(all.starts_with(r#"[["live",1]"#));
        Ok(())
    }
}
