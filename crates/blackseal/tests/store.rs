use std::{
    env,
    error::Error,
    fs,
    io::{self, BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{self, Command, Stdio},
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use blackseal::store::Store;
use serde_json::{Value, json};

type Outcome = Result<(), Box<dyn Error>>;

const CHILD: &str = "BLACKSEAL_STORE_CRASH";

struct Folder(PathBuf);

impl Folder {
    fn new(label: &str) -> Result<Self, Box<dyn Error>> {
        let time = SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos();
        let path = env::temp_dir().join(format!("bsh-{label}-{}-{time}", process::id()));
        fs::create_dir_all(&path)?;
        Ok(Self(path))
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).ok();
    }
}

#[test]
fn child_saves_numbered_changes() -> Outcome {
    let Some(data) = env::var_os(CHILD) else {
        return Ok(());
    };
    let mut store = Store::open(Path::new(&data))?;
    store
        .state
        .insert("padding".into(), "x".repeat(200_000).into());
    let mut out = io::stdout();
    for n in 1..20_000_u64 {
        store.state.insert("count".into(), n.into());
        store.mail.insert(0, json!({ "id": n.to_string() }));
        store.save();
        store.settle()?;
        writeln!(out, "saved {n}")?;
        out.flush()?;
    }
    Ok(())
}

fn saved(line: &str) -> Option<u64> {
    line.split_once("saved ")?.1.parse().ok()
}

#[test]
fn a_killed_process_keeps_every_change_it_reported_saved() -> Outcome {
    for round in 0..40_u64 {
        let data = Folder::new("crash")?;
        let mut child = Command::new(env::current_exe()?)
            .args(["--exact", "child_saves_numbered_changes", "--nocapture"])
            .env(CHILD, &data.0)
            .stdout(Stdio::piped())
            .spawn()?;
        let stdout = child.stdout.take().ok_or("no output")?;
        let mut lines = BufReader::new(stdout).lines();
        let mut last = 0;
        while last < 1 + round % 7 {
            let line = lines.next().ok_or("the child stopped early")??;
            last = saved(&line).unwrap_or(last);
        }
        thread::sleep(Duration::from_micros(round * 137 % 4000));
        child.kill()?;
        child.wait()?;
        for line in lines {
            last = saved(&line?).unwrap_or(last);
        }
        let workspace: Value = serde_json::from_slice(&fs::read(data.0.join("workspace.json"))?)?;
        let count = workspace.get("count").and_then(Value::as_u64);
        assert!(
            count.is_some_and(|count| count >= last),
            "{count:?} < {last}"
        );
        let store = Store::open(&data.0)?;
        assert!(store.recovered.is_none() && store.mail_damage.is_none());
        let newest = store
            .mail
            .first()
            .and_then(|letter| letter.get("id")?.as_str()?.parse::<u64>().ok());
        assert!(
            newest.is_some_and(|newest| newest >= last),
            "{newest:?} < {last}"
        );
    }
    Ok(())
}

fn javascript(data: &Path, script: &str) -> Outcome {
    let module = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../core/store.cjs");
    let script = format!(
        "const assert = require('node:assert/strict'); const store = require(process.argv[1]).openStore(process.argv[2]); {script}"
    );
    let status = Command::new("node")
        .args(["-e", &script])
        .arg(module)
        .arg(data)
        .status()?;
    assert!(status.success());
    Ok(())
}

#[test]
fn files_written_by_either_side_load_in_the_other() -> Outcome {
    let data = Folder::new("round")?;
    let mut store = Store::open(&data.0)?;
    let later =
        json!({ "big": 9_007_199_254_740_991_u64, "half": 0.1, "text": "é\u{2028}\u{1}😀" });
    store.state.insert("later".into(), later.clone());
    store
        .mail
        .push(json!({ "id": "r", "extra": [1.5e300, null] }));
    store.flush()?;
    javascript(
        &data.0,
        "assert.equal(store.fresh, false); assert.equal(store.state.later.text, 'é\\u2028\\u0001😀'); assert.deepEqual(store.state.mail, [{ id: 'r', extra: [1.5e300, null] }]); store.state.js = { n: 1e21, small: 5e-7, ratio: 0.30000000000000004, cut: '😀'.slice(0, 1) }; store.state.mail.unshift({ id: 'j' }); store.flush();",
    )?;
    let mut store = Store::open(&data.0)?;
    assert_eq!(store.state.get("later"), Some(&later));
    assert_eq!(
        store.state.get("js"),
        Some(
            &json!({ "n": 1e21, "small": 5e-7, "ratio": 0.300_000_000_000_000_04, "cut": "\u{fffd}" })
        )
    );
    assert_eq!(store.mail.len(), 2);
    store.state.insert("cwd".into(), "/tmp".into());
    store.flush()?;
    javascript(
        &data.0,
        "assert.equal(store.state.cwd, '/tmp'); assert.equal(store.state.js.n, 1e21); assert.equal(store.state.js.ratio, 0.1 + 0.2); assert.equal(store.state.later.big, Number.MAX_SAFE_INTEGER); assert.deepEqual(store.state.mail.map(m => m.id), ['j', 'r']);",
    )
}
