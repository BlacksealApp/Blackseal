use std::{
    collections::BTreeMap,
    time::{Duration, Instant},
};

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub struct Timer {
    at: Instant,
    order: u64,
}

pub struct Timers<T> {
    waiting: BTreeMap<Timer, T>,
    order: u64,
}

impl<T> Default for Timers<T> {
    fn default() -> Self {
        Self {
            waiting: BTreeMap::new(),
            order: 0,
        }
    }
}

impl<T> Timers<T> {
    pub fn set(&mut self, at: Instant, event: T) -> Timer {
        self.order += 1;
        let timer = Timer {
            at,
            order: self.order,
        };
        self.waiting.insert(timer, event);
        timer
    }

    pub fn cancel(&mut self, timer: Timer) -> Option<T> {
        self.waiting.remove(&timer)
    }

    pub fn due(&mut self, now: Instant) -> Option<T> {
        let entry = self.waiting.first_entry()?;
        (entry.key().at <= now).then(|| entry.remove())
    }

    #[must_use]
    pub fn wait(&self, now: Instant) -> Option<Duration> {
        self.waiting
            .first_key_value()
            .map(|(timer, _)| timer.at.saturating_duration_since(now))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn timers_fire_once_in_time_order_and_not_after_being_cancelled() {
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);
        let mut timers = Timers::default();
        assert_eq!(timers.wait(start), None);
        timers.set(at(20), "late");
        timers.set(at(10), "first");
        timers.set(at(10), "second");
        let gone = timers.set(at(5), "cancelled");
        assert_eq!(timers.cancel(gone), Some("cancelled"));
        assert_eq!(timers.cancel(gone), None);
        assert_eq!(timers.wait(start), Some(Duration::from_millis(10)));
        assert_eq!(timers.due(at(9)), None);
        assert_eq!(timers.due(at(10)), Some("first"));
        assert_eq!(timers.due(at(10)), Some("second"));
        assert_eq!(timers.due(at(10)), None);
        assert_eq!(timers.wait(at(30)), Some(Duration::ZERO));
        assert_eq!(timers.due(at(30)), Some("late"));
        assert_eq!(timers.wait(at(30)), None);
    }
}
