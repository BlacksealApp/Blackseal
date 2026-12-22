use std::{
    fs,
    path::Path,
    time::{Duration, SystemTime},
};

use blackseal::{
    history,
    testing::{Folder, Outcome, unpacked},
    usage,
};
use serde_json::Value;

fn bytes(step: &Value, name: &str) -> Option<Vec<u8>> {
    let text = step.get(name)?.as_str()?;
    text.chars()
        .map(|c| u8::try_from(u32::from(c)).ok())
        .collect()
}

fn change(root: &Folder, step: &Value) -> Outcome {
    if let Some(gone) = step.get("gone").and_then(Value::as_str) {
        return Ok(fs::remove_file(root.file(gone))?);
    }
    let file = root.file(step.get("file").and_then(Value::as_str).ok_or("file")?);
    if let Some(folder) = file.parent() {
        fs::create_dir_all(folder)?;
    }
    if step.get("fresh").is_some() {
        fs::remove_file(&file).ok();
    }
    if let Some(more) = bytes(step, "add") {
        let mut whole = fs::read(&file)?;
        whole.extend(more);
        fs::write(&file, whole)?;
    } else {
        fs::write(&file, bytes(step, "text").ok_or("text")?)?;
    }
    if let Some(at) = step.get("at").and_then(Value::as_f64) {
        let at = SystemTime::UNIX_EPOCH + Duration::from_secs_f64(at / 1000.0);
        fs::File::options()
            .append(true)
            .open(&file)?
            .set_modified(at)?;
    }
    Ok(())
}

fn whole(value: &mut Value) {
    match value {
        Value::Array(list) => list.iter_mut().for_each(whole),
        Value::Object(map) => map.values_mut().for_each(whole),
        Value::Number(number) => {
            if let Some(whole) = number.as_f64() {
                *value = whole.into();
            }
        }
        _ => {}
    }
}

fn follow(name: &str, answer: impl Fn(Value) -> serde_json::Result<Value>) -> Outcome {
    let file = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/recorded")
        .join(format!("{name}.json.gz"));
    let worlds: Vec<Vec<Value>> = serde_json::from_str(&unpacked(&file)?)?;
    let mut asked = 0;
    for (world, steps) in worlds.iter().enumerate() {
        let root = Folder::new()?;
        for (at, step) in steps.iter().enumerate() {
            if step.get("ask").is_none() {
                change(&root, step)?;
                continue;
            }
            let step: Value = serde_json::from_str(
                &step
                    .to_string()
                    .replace("{root}", &root.0.to_string_lossy()),
            )?;
            let ask = step.get("ask").cloned().unwrap_or_default();
            let mut ours = answer(ask.clone())?;
            let mut expected = step.get("answer").cloned().ok_or("answer")?;
            whole(&mut ours);
            whole(&mut expected);
            assert_eq!(ours, expected, "folder {world}, step {at}: {ask}");
            asked += 1;
        }
    }
    assert!(asked > 500);
    Ok(())
}

#[test]
fn history_answers_are_right_after_any_change_to_the_logs() -> Outcome {
    follow("history_logs", history::answer)
}

#[test]
fn usage_totals_are_right_after_any_change_to_the_logs() -> Outcome {
    follow("usage_logs", |ask| {
        serde_json::to_value(usage::scan(&serde_json::from_value(ask)?))
    })
}
