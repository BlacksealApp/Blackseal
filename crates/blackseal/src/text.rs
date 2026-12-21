use std::borrow::Cow;

const RULE: usize = 60;

#[must_use]
pub fn space(c: char) -> bool {
    c == '\u{feff}' || (c != '\u{85}' && c.is_whitespace())
}

#[must_use]
pub fn trim(text: &str) -> &str {
    text.trim_matches(space)
}

#[must_use]
pub fn collapse(text: &str) -> String {
    let mut flat = String::with_capacity(text.len());
    let mut spaced = false;
    for c in text.chars() {
        let gap = space(c);
        if !gap {
            flat.push(c);
        } else if !spaced {
            flat.push(' ');
        }
        spaced = gap;
    }
    flat
}

#[must_use]
pub fn units(text: &str) -> usize {
    text.chars().map(char::len_utf16).sum()
}

#[must_use]
pub fn slice(text: &str, from: usize, to: usize) -> &str {
    let (mut at, mut start, mut end) = (0, text.len(), text.len());
    for (index, c) in text.char_indices() {
        if at >= from && start == text.len() {
            start = index;
        }
        at += c.len_utf16();
        if at > to {
            end = index;
            break;
        }
    }
    text.get(start..end).unwrap_or_default()
}

#[must_use]
pub fn cut(text: &str, to: usize) -> &str {
    slice(text, 0, to)
}

pub struct Ruler<'a> {
    text: &'a str,
    marks: Vec<(usize, usize)>,
    units: usize,
}

impl<'a> Ruler<'a> {
    #[must_use]
    pub fn words(
        text: &'a str,
        mut word: impl FnMut(char) -> bool,
        mut token: impl FnMut(usize, usize),
    ) -> Self {
        let bytes = text.as_bytes();
        let mut marks = Vec::with_capacity(text.len() / RULE + 1);
        let (mut index, mut at, mut from) = (0, 0, None);
        let mut edge = |from: &mut Option<usize>, index: usize, inside: bool| match (*from, inside)
        {
            (None, true) => *from = Some(index),
            (Some(start), false) => {
                token(start, index);
                *from = None;
            }
            _ => {}
        };
        while let Some(block) = bytes
            .get(index..)
            .map(|rest| rest.get(..64).unwrap_or(rest))
            && !block.is_empty()
        {
            let (mut alnum, mut high) = (0_u64, 0_u64);
            for (bit, byte) in block.iter().enumerate() {
                alnum |= u64::from(byte.is_ascii_alphanumeric()) << bit;
                high |= u64::from(!byte.is_ascii()) << bit;
            }
            let shifts = alnum ^ alnum << 1;
            let mut offset = 0;
            while offset < block.len() {
                let ascii = high
                    .checked_shr(u32::try_from(offset).unwrap_or(u32::MAX))
                    .map_or(64, u64::trailing_zeros);
                let run = usize::try_from(ascii)
                    .unwrap_or(usize::MAX)
                    .min(block.len() - offset);
                let (begin, end) = (index + offset, index + offset + run);
                let mut mark = begin + (RULE - at % RULE) % RULE;
                while mark < end {
                    marks.push((mark, mark));
                    mark += RULE;
                }
                at += run;
                if run > 0 {
                    let span = u64::MAX
                        .checked_shr(u32::try_from(64 - run).unwrap_or(u32::MAX))
                        .unwrap_or(0)
                        .checked_shl(u32::try_from(offset).unwrap_or(u32::MAX))
                        .unwrap_or(0);
                    let first = 1_u64 << offset;
                    let opens = alnum & first != 0;
                    let mut flips = shifts & span & !first;
                    if opens != from.is_some() {
                        flips |= first;
                    }
                    while flips != 0 {
                        let bit = usize::try_from(flips.trailing_zeros()).unwrap_or_default();
                        let inside = from.is_none();
                        edge(&mut from, index + bit, inside);
                        flips &= flips - 1;
                    }
                }
                offset += run;
                let Some(c) = text
                    .get(index + offset..)
                    .filter(|_| offset < block.len())
                    .and_then(|rest| rest.chars().next())
                else {
                    break;
                };
                let place = index + offset;
                let next = at + c.len_utf16();
                if at % RULE == 0 {
                    marks.push((place, place));
                } else if next - at == 2 && next % RULE == 1 {
                    marks.push((place, place + c.len_utf8()));
                }
                edge(&mut from, place, word(c));
                at = next;
                offset += c.len_utf8();
            }
            index += offset;
        }
        edge(&mut from, text.len(), false);
        Self {
            text,
            marks,
            units: at,
        }
    }

    #[must_use]
    pub fn units(&self) -> usize {
        self.units
    }

    #[must_use]
    pub fn slice(&self, from: usize, to: usize) -> &'a str {
        let all = (self.text.len(), self.text.len());
        let mark = |at: usize| *self.marks.get(at / RULE).unwrap_or(&all);
        self.text.get(mark(from).1..mark(to).0).unwrap_or_default()
    }
}

pub fn mend(line: &[u8]) -> Cow<'_, str> {
    let text = String::from_utf8_lossy(line);
    let surrogate = |text: &str| {
        let code = text.strip_prefix("\\u")?.get(..4)?;
        u16::from_str_radix(code, 16)
            .ok()
            .filter(|code| (0xd800..0xe000).contains(code))
    };
    if !text.contains("\\ud") && !text.contains("\\uD") {
        return text;
    }
    let (mut mended, mut rest) = (String::with_capacity(text.len()), &*text);
    while let Some(at) = rest.find('\\') {
        let (before, escape) = rest.split_at(at);
        mended.push_str(before);
        let low = escape.get(6..).and_then(surrogate);
        let (taken, size) = match surrogate(escape) {
            Some(0xd800..0xdc00) if low.is_some_and(|low| low >= 0xdc00) => {
                (escape.get(..12).unwrap_or(escape), 12)
            }
            Some(_) => ("\u{fffd}", 6),
            None => {
                let size = escape.chars().take(2).map(char::len_utf8).sum();
                (escape.get(..size).unwrap_or(escape), size)
            }
        };
        mended.push_str(taken);
        rest = escape.get(size..).unwrap_or_default();
    }
    mended.push_str(rest);
    Cow::Owned(mended)
}

#[cfg(test)]
pub mod tests {
    use super::{RULE, Ruler, slice, units};

    pub struct Random(pub u64);

    impl Random {
        pub fn below(&mut self, limit: usize) -> usize {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            usize::try_from(self.0 % u64::try_from(limit.max(1)).unwrap_or(1)).unwrap_or(0)
        }

        pub fn pick<'a>(&mut self, from: &[&'a str]) -> &'a str {
            from.get(self.below(from.len()))
                .copied()
                .unwrap_or_default()
        }

        pub fn text(&mut self) -> String {
            const PIECES: &[&str] = &[
                "a", "Z", "7", " ", "  ", ".", "-", "_", "\n", "é", "Σ", "ς", "İ", "“", "’", "😀",
                "漢", "\u{301}", "٣", "\u{85}", "\u{feff}", "ß", "ǅ", "ﬃ", "word", "Words", "x9",
            ];
            let mut text = String::new();
            for _ in 0..self.below(400) {
                if self.below(20) == 0 {
                    let run = "abcdefghij0123456789".repeat(self.below(12));
                    text.push_str(&run);
                } else {
                    text.push_str(self.pick(PIECES));
                }
            }
            text
        }
    }

    fn tokens(text: &str) -> Vec<(usize, usize)> {
        let (mut found, mut from) = (Vec::new(), None);
        for (index, c) in text.char_indices() {
            match (from, c.is_alphanumeric()) {
                (None, true) => from = Some(index),
                (Some(start), false) => {
                    found.push((start, index));
                    from = None;
                }
                _ => {}
            }
        }
        found.extend(from.map(|start| (start, text.len())));
        found
    }

    #[test]
    fn ruler_matches_plain_slicing_and_words() {
        let mut random = Random(0x9e37_79b9_7f4a_7c15);
        for _ in 0..3000 {
            let text = random.text();
            let mut words = Vec::new();
            let ruler = Ruler::words(&text, char::is_alphanumeric, |start, end| {
                words.push((start, end));
            });
            assert_eq!(words, tokens(&text), "{text:?}");
            assert_eq!(ruler.units(), units(&text), "{text:?}");
            for from in (0..=ruler.units() + RULE).step_by(RULE) {
                for to in (from..=ruler.units() + 2 * RULE).step_by(RULE) {
                    assert_eq!(
                        ruler.slice(from, to),
                        slice(&text, from, to),
                        "{text:?} {from} {to}"
                    );
                }
            }
        }
    }
}
