use std::{io::Write, mem, str};

use serde_json::{Value, value::RawValue};

pub const MAX_FRAME: usize = 120 * 1024 * 1024;

#[derive(Default)]
pub struct Splitter {
    pending: Vec<u8>,
    counted: usize,
    units: usize,
}

impl Splitter {
    pub fn push(&mut self, chunk: &[u8], mut on_line: impl FnMut(&str) -> bool) -> Option<usize> {
        let mut rest = chunk;
        while let Some((head, tail)) =
            memchr::memchr(b'\n', rest).and_then(|end| rest.split_at_checked(end))
        {
            self.pending.extend_from_slice(head);
            if !self.flush(&mut on_line) {
                return None;
            }
            rest = tail.get(1..).unwrap_or_default();
        }
        self.pending.extend_from_slice(rest);
        self.count();
        Some(self.units)
    }

    pub fn end(&mut self, mut on_line: impl FnMut(&str) -> bool) {
        if !self.pending.is_empty() {
            self.flush(&mut on_line);
        }
    }

    fn flush(&mut self, on_line: &mut impl FnMut(&str) -> bool) -> bool {
        let line = mem::take(&mut self.pending);
        self.counted = 0;
        self.units = 0;
        on_line(&String::from_utf8_lossy(&line))
    }

    fn count(&mut self) {
        while let Some(bytes) = self.pending.get(self.counted..).filter(|b| !b.is_empty()) {
            let error = match str::from_utf8(bytes) {
                Ok(text) => {
                    self.units += text.encode_utf16().count();
                    self.counted += bytes.len();
                    return;
                }
                Err(error) => error,
            };
            let valid = error.valid_up_to();
            if let Some(text) = bytes.get(..valid).and_then(|b| str::from_utf8(b).ok()) {
                self.units += text.encode_utf16().count();
            }
            self.counted += valid;
            let Some(invalid) = error.error_len() else {
                return;
            };
            self.units += 1;
            self.counted += invalid;
        }
    }
}

#[must_use]
pub fn object(line: &str) -> Option<&str> {
    serde_json::from_str::<&RawValue>(line)
        .ok()
        .map(RawValue::get)
        .filter(|json| json.starts_with(['{', '[']))
}

pub struct Frames {
    splitter: Splitter,
    limit: usize,
    closed: bool,
}

impl Frames {
    #[must_use]
    pub fn new(limit: usize) -> Self {
        Self {
            splitter: Splitter::default(),
            limit,
            closed: false,
        }
    }

    pub fn push(&mut self, chunk: &[u8], mut on_message: impl FnMut(&str) -> bool) -> bool {
        if self.closed {
            return false;
        }
        let size = self.splitter.push(chunk, |line| {
            if line.is_empty() {
                return true;
            }
            object(line).is_some_and(&mut on_message)
        });
        self.closed = size.is_none_or(|size| size > self.limit);
        !self.closed
    }
}

pub fn send(out: &mut impl Write, message: &Value) -> bool {
    let mut line = message.to_string();
    line.push('\n');
    out.write_all(line.as_bytes())
        .and_then(|()| out.flush())
        .is_ok()
}

#[cfg(test)]
mod tests {
    use std::io;

    use serde_json::json;

    use super::*;

    fn feed(frames: &mut Frames, got: &mut Vec<String>, chunk: &[u8]) -> bool {
        frames.push(chunk, |message| {
            got.push(message.to_owned());
            true
        })
    }

    #[test]
    fn messages_split_across_chunks_arrive_whole_and_in_order() {
        let (mut frames, mut got) = (Frames::new(MAX_FRAME), Vec::new());
        for chunk in b"{\"a\":1}\n{\"b\":\"two\"}\n".chunks(3) {
            assert!(feed(&mut frames, &mut got, chunk));
        }
        assert_eq!(got, [r#"{"a":1}"#, r#"{"b":"two"}"#]);
    }

    #[test]
    fn several_messages_in_one_chunk_and_blank_lines() {
        let (mut frames, mut got) = (Frames::new(MAX_FRAME), Vec::new());
        assert!(feed(
            &mut frames,
            &mut got,
            b"{\"n\":1}\n\n{\"n\":2}\n{\"n\""
        ));
        assert_eq!(got, [r#"{"n":1}"#, r#"{"n":2}"#]);
        assert!(feed(&mut frames, &mut got, b":3}\n"));
        assert_eq!(got, [r#"{"n":1}"#, r#"{"n":2}"#, r#"{"n":3}"#]);
    }

    #[test]
    fn a_multi_byte_character_cut_between_chunks_is_not_corrupted() {
        let (mut frames, mut got) = (Frames::new(MAX_FRAME), Vec::new());
        let text = r#"{"text":"héllo 😀 日本"}"#;
        for chunk in format!("{text}\n").as_bytes().chunks(1) {
            assert!(feed(&mut frames, &mut got, chunk));
        }
        assert_eq!(got, [text]);
    }

    #[test]
    fn a_line_that_is_not_json_closes_the_connection() {
        for bad in [
            "not json",
            "null",
            "5",
            "\"s\"",
            " ",
            "\u{feff}{}",
            "{\"a\":\"\t\"}",
        ] {
            let (mut frames, mut got) = (Frames::new(MAX_FRAME), Vec::new());
            let chunk = format!("{{\"ok\":1}}\n{bad}\n{{\"after\":1}}\n");
            assert!(!feed(&mut frames, &mut got, chunk.as_bytes()), "{bad}");
            assert!(!feed(&mut frames, &mut got, b"{}\n"));
            assert_eq!(got, [r#"{"ok":1}"#], "{bad}");
        }
    }

    #[test]
    fn anything_json_parse_accepts_as_an_object_is_delivered() {
        let deep = "[".repeat(500) + &"]".repeat(500);
        for good in [r#"{"a":"\ud800"}"#, r#"{"a":1e999}"#, &deep] {
            assert_eq!(object(good), Some(good));
        }
    }

    #[test]
    fn a_frame_over_the_limit_closes_the_connection_one_under_it_does_not() {
        let (mut ok, mut big, mut got) = (Frames::new(100), Frames::new(100), Vec::new());
        let line = format!("{{\"x\":\"{}\"}}\n", "a".repeat(60));
        assert!(feed(&mut ok, &mut got, line.as_bytes()));
        assert_eq!(got.len(), 1);
        let start = format!("{{\"x\":\"{}", "a".repeat(60));
        assert!(feed(&mut big, &mut got, start.as_bytes()));
        assert!(!feed(&mut big, &mut got, "b".repeat(60).as_bytes()));
        assert_eq!(got.len(), 1);
    }

    #[test]
    fn the_limit_counts_utf16_units_of_whole_characters() {
        let (mut frames, mut got) = (Frames::new(3), Vec::new());
        assert!(feed(&mut frames, &mut got, "é😀".as_bytes()));
        assert!(feed(&mut frames, &mut got, b"\xe6\x97"));
        assert!(!feed(&mut frames, &mut got, b"\xa5"));
    }

    #[test]
    fn a_handler_can_close_the_connection() {
        let mut calls = 0;
        let open = Frames::new(MAX_FRAME).push(b"{}\n{}\n", |_| {
            calls += 1;
            false
        });
        assert!(!open);
        assert_eq!(calls, 1);
    }

    #[test]
    fn the_end_of_a_stream_delivers_the_last_line() {
        let (mut splitter, mut got) = (Splitter::default(), Vec::new());
        let mut keep = |line: &str| {
            got.push(line.to_owned());
            true
        };
        assert_eq!(splitter.push(b"one\ntwo\xc3", &mut keep), Some(3));
        splitter.end(&mut keep);
        splitter.end(&mut keep);
        assert_eq!(got, ["one", "two\u{fffd}"]);
    }

    struct Closed;

    impl Write for Closed {
        fn write(&mut self, _: &[u8]) -> io::Result<usize> {
            Err(io::ErrorKind::BrokenPipe.into())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn send_writes_one_line_per_message_and_ignores_closed_sockets() {
        let mut out = Vec::new();
        assert!(send(&mut out, &json!({ "a": 1 })));
        assert!(send(&mut out, &json!({ "b": 2 })));
        assert_eq!(out, b"{\"a\":1}\n{\"b\":2}\n");
        assert!(!send(&mut Closed, &json!({ "c": 3 })));
    }
}
