use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, RecvTimeoutError, Sender},
    },
    thread,
    time::{Duration, Instant},
};

use serde::Deserialize;

pub const PACE: Duration = Duration::from_millis(200);
const UNSEEN: Duration = Duration::from_secs(1);
const STREAMED: [&str; 4] = ["text", "think", "tool", "usage"];

struct Said {
    line: String,
    waits: bool,
}

pub struct Relay {
    inbox: Sender<Said>,
    unseen: Arc<AtomicBool>,
}

impl Relay {
    pub fn start(pace: Duration, deliver: impl FnMut(&str) + Send + 'static) -> Self {
        let (inbox, said) = mpsc::channel();
        let unseen = Arc::new(AtomicBool::new(false));
        let away = Arc::clone(&unseen);
        let wait = move || {
            if away.load(Ordering::Relaxed) {
                pace.max(UNSEEN)
            } else {
                pace
            }
        };
        thread::spawn(move || run(wait, &said, deliver));
        Self { inbox, unseen }
    }

    pub fn say(&self, kind: &str, value: &str) {
        let line = format!("[{},{value}]", crate::client::quoted(kind));
        let waits = streamed(kind, value);
        self.inbox.send(Said { line, waits }).ok();
    }

    pub fn seen(&self, seen: bool) {
        self.unseen.store(!seen, Ordering::Relaxed);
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

fn run(pace: impl Fn() -> Duration, said: &Receiver<Said>, mut deliver: impl FnMut(&str)) {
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
        due = Instant::now() + pace();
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

    #[test]
    fn an_unseen_window_hears_streamed_events_later_and_others_at_once()
    -> Result<(), Box<dyn Error>> {
        let (out, seen) = mpsc::channel();
        let relay = Relay::start(Duration::from_millis(1), move |batch| {
            out.send(batch.to_owned()).ok();
        });
        relay.seen(false);
        relay.say("done", "0");
        seen.recv_timeout(LONG)?;
        relay.say("live", "1");
        assert!(seen.recv_timeout(Duration::from_millis(200)).is_err());
        relay.say("finished", "2");
        assert_eq!(
            seen.recv_timeout(Duration::from_millis(500))?,
            r#"[["live",1],["finished",2]]"#
        );
        Ok(())
    }
}
