use vstd::prelude::*;

verus! {

pub struct Bucket {
    pub input: nat,
    pub cached: nat,
    pub output: nat,
    pub calls: nat,
}

pub struct Entry {
    pub input: nat,
    pub reads: nat,
    pub writes: nat,
    pub output: nat,
}

pub struct Ids {
    pub known: Set<int>,
    pub order: Seq<int>,
}

pub struct Meter {
    pub codex: Bucket,
    pub claude: Bucket,
    pub gemini: Bucket,
    pub ids: Ids,
    pub codex_entries: Seq<Entry>,
    pub claude_entries: Seq<Entry>,
    pub gemini_entries: Seq<Entry>,
}

pub open spec fn zero() -> Bucket {
    Bucket { input: 0, cached: 0, output: 0, calls: 0 }
}

pub open spec fn start() -> Meter {
    Meter {
        codex: zero(),
        claude: zero(),
        gemini: zero(),
        ids: Ids { known: Set::empty(), order: Seq::empty() },
        codex_entries: Seq::empty(),
        claude_entries: Seq::empty(),
        gemini_entries: Seq::empty(),
    }
}

pub open spec fn remember(ids: Ids, key: int) -> Ids {
    let added = if ids.known.contains(key) {
        ids
    } else {
        Ids { known: ids.known.insert(key), order: ids.order.push(key) }
    };
    if added.known.len() > 5000 && added.order.len() > 0 {
        Ids { known: added.known.remove(added.order.first()), order: added.order.drop_first() }
    } else {
        added
    }
}

pub open spec fn codex(m: Meter, usage: Entry, total: Option<int>, last: Option<int>) -> Meter {
    if total is Some && total == last {
        m
    } else {
        Meter {
            codex: Bucket {
                input: m.codex.input + usage.input,
                cached: m.codex.cached + usage.reads,
                output: m.codex.output + usage.output,
                calls: m.codex.calls + 1,
            },
            codex_entries: m.codex_entries.push(usage),
            ..m
        }
    }
}

pub open spec fn claude(m: Meter, key: int, usage: Entry) -> Meter {
    if m.ids.known.contains(key) {
        m
    } else {
        Meter {
            ids: remember(m.ids, key),
            claude: Bucket {
                input: m.claude.input + usage.input + usage.reads + usage.writes,
                cached: m.claude.cached + usage.reads,
                output: m.claude.output + usage.output,
                calls: m.claude.calls + 1,
            },
            claude_entries: m.claude_entries.push(usage),
            ..m
        }
    }
}

pub open spec fn least(a: nat, b: nat) -> nat {
    if a <= b { a } else { b }
}

pub open spec fn gemini(m: Meter, key: Option<int>, usage: Entry) -> Meter {
    if (key matches Some(k) && m.ids.known.contains(k)) || (usage.input == 0 && usage.output == 0) {
        m
    } else {
        Meter {
            ids: match key {
                Some(k) => remember(m.ids, k),
                None => m.ids,
            },
            gemini: Bucket {
                input: m.gemini.input + usage.input,
                cached: m.gemini.cached + least(usage.reads, usage.input),
                output: m.gemini.output + usage.output,
                calls: m.gemini.calls + 1,
            },
            gemini_entries: m.gemini_entries.push(usage),
            ..m
        }
    }
}

pub open spec fn sum(entries: Seq<Entry>, part: spec_fn(Entry) -> nat) -> nat
    decreases entries.len(),
{
    if entries.len() == 0 { 0 } else { sum(entries.drop_last(), part) + part(entries.last()) }
}

pub open spec fn totals(bucket: Bucket, entries: Seq<Entry>, input: spec_fn(Entry) -> nat, cached: spec_fn(Entry) -> nat) -> bool {
    &&& bucket.input == sum(entries, input)
    &&& bucket.cached == sum(entries, cached)
    &&& bucket.output == sum(entries, |e: Entry| e.output)
    &&& bucket.calls == entries.len()
}

pub open spec fn inv(m: Meter) -> bool {
    &&& totals(m.codex, m.codex_entries, |e: Entry| e.input, |e: Entry| e.reads)
    &&& totals(m.claude, m.claude_entries, |e: Entry| e.input + e.reads + e.writes, |e: Entry| e.reads)
    &&& totals(m.gemini, m.gemini_entries, |e: Entry| e.input, |e: Entry| least(e.reads, e.input))
}

pub enum Line {
    Codex { usage: Entry, total: Option<int>, last: Option<int> },
    Claude { id: int, usage: Entry },
    Gemini { key: Option<int>, usage: Entry },
}

pub open spec fn ingest(m: Meter, line: Line) -> Meter {
    match line {
        Line::Codex { usage, total, last } => codex(m, usage, total, last),
        Line::Claude { id, usage } => claude(m, id, usage),
        Line::Gemini { key, usage } => gemini(m, key, usage),
    }
}

pub proof fn pushed(entries: Seq<Entry>, e: Entry, part: spec_fn(Entry) -> nat)
    ensures sum(entries.push(e), part) == sum(entries, part) + part(e),
{
    assert(entries.push(e).drop_last() =~= entries);
}

pub proof fn ingest_keeps(m: Meter, line: Line)
    requires inv(m),
    ensures inv(ingest(m, line)),
{
    match line {
        Line::Codex { usage, .. } => {
            pushed(m.codex_entries, usage, |e: Entry| e.input);
            pushed(m.codex_entries, usage, |e: Entry| e.reads);
            pushed(m.codex_entries, usage, |e: Entry| e.output);
        },
        Line::Claude { usage, .. } => {
            pushed(m.claude_entries, usage, |e: Entry| e.input + e.reads + e.writes);
            pushed(m.claude_entries, usage, |e: Entry| e.reads);
            pushed(m.claude_entries, usage, |e: Entry| e.output);
        },
        Line::Gemini { usage, .. } => {
            pushed(m.gemini_entries, usage, |e: Entry| e.input);
            pushed(m.gemini_entries, usage, |e: Entry| least(e.reads, e.input));
            pushed(m.gemini_entries, usage, |e: Entry| e.output);
        },
    }
}

pub open spec fn run(lines: Seq<Line>) -> Meter
    decreases lines.len(),
{
    if lines.len() == 0 { start() } else { ingest(run(lines.drop_last()), lines.last()) }
}

pub proof fn i11_meter_totals_equal_entries(lines: Seq<Line>)
    ensures inv(run(lines)),
    decreases lines.len(),
{
    if lines.len() > 0 {
        i11_meter_totals_equal_entries(lines.drop_last());
        ingest_keeps(run(lines.drop_last()), lines.last());
    }
}

pub struct Row {
    pub key: nat,
    pub time: nat,
    pub parts: Seq<nat>,
}

pub struct Totals {
    pub seen: Set<nat>,
    pub buckets: Map<nat, Seq<nat>>,
}

pub open spec fn saturating_add(a: nat, b: nat) -> nat {
    least(a + b, u64::MAX as nat)
}

pub open spec fn bucket(buckets: Map<nat, Seq<nat>>, quarter: nat) -> Seq<nat> {
    if buckets.dom().contains(quarter) { buckets[quarter] } else { Seq::new(6, |i: int| 0nat) }
}

pub open spec fn first(seen: Set<nat>, row: Row) -> bool {
    row.key == 0 || !seen.contains(row.key)
}

pub open spec fn within(row: Row, begin: nat, end: nat) -> bool {
    begin <= row.time <= end
}

pub open spec fn add(t: Totals, row: Row, begin: nat, end: nat) -> Totals {
    let seen = if row.key == 0 { t.seen } else { t.seen.insert(row.key) };
    if !first(t.seen, row) || !within(row, begin, end) {
        Totals { seen: seen, ..t }
    } else {
        let quarter = row.time / 900000;
        let old = bucket(t.buckets, quarter);
        Totals {
            seen: seen,
            buckets: t.buckets.insert(quarter, Seq::new(6, |i: int| saturating_add(old[i], row.parts[i]))),
        }
    }
}

pub open spec fn scan(rows: Seq<Row>, begin: nat, end: nat) -> Totals
    decreases rows.len(),
{
    if rows.len() == 0 {
        Totals { seen: Set::empty(), buckets: Map::empty() }
    } else {
        add(scan(rows.drop_last(), begin, end), rows.last(), begin, end)
    }
}

pub open spec fn entries(rows: Seq<Row>, begin: nat, end: nat, quarter: nat, i: int) -> nat
    decreases rows.len(),
{
    if rows.len() == 0 {
        0
    } else {
        let row = rows.last();
        let counted = first(scan(rows.drop_last(), begin, end).seen, row) && within(row, begin, end)
            && row.time / 900000 == quarter;
        entries(rows.drop_last(), begin, end, quarter, i) + if counted { row.parts[i] } else { 0 }
    }
}

pub proof fn i11_scan_totals_equal_entries(rows: Seq<Row>, begin: nat, end: nat, quarter: nat, i: int)
    requires 0 <= i < 6,
    ensures bucket(scan(rows, begin, end).buckets, quarter)[i]
        == least(entries(rows, begin, end, quarter, i), u64::MAX as nat),
    decreases rows.len(),
{
    if rows.len() > 0 {
        i11_scan_totals_equal_entries(rows.drop_last(), begin, end, quarter, i);
    }
}

}

fn main() {}
