use blackseal::code_index::{CodeIndex, Page, Turn};
use serde_json::{Value, json};
use std::{env, error::Error, fs};

fn main() -> Result<(), Box<dyn Error>> {
    let root = env::current_dir()?;
    let cwd = root.to_str().ok_or("Non-UTF-8 project path")?;
    let mut index = CodeIndex::new()?;
    let mut turn = Turn::default();
    let mut results = Vec::new();
    for (file, query, evidence) in [
        ("ui/js/graph.ts", "function connect(", "index.get(link)"),
        ("ui/js/views/home.ts", "function homeTarget(", "ui.used"),
        (
            "crates/blackseal/src/task_usage.rs",
            "pub fn begin(",
            "only.get(",
        ),
    ] {
        let source = fs::read_to_string(file)?.replace("\r\n", "\n");
        let mut inspect = |reread: bool| {
            index.lookup(
                cwd,
                &mut turn,
                &json!({"action":"inspect","file":file,"query":query,"count":32,"reread":reread}),
                None,
                &mut Page::default(),
                usize::MAX,
            )
        };
        let first = inspect(false)?;
        let repeat = inspect(false)?;
        let forced = inspect(true)?;
        let excerpt = first
            .get("text")
            .and_then(Value::as_str)
            .ok_or("Missing excerpt")?;
        if !excerpt.contains(evidence)
            || !source.contains(excerpt)
            || first != forced
            || repeat.get("unchanged") != Some(&Value::Bool(true))
        {
            return Err(format!("Evidence or repeat check failed for {file}").into());
        }
        results.push(json!({
            "file": file,
            "whole_file_bytes": source.len(),
            "plain_excerpt_bytes": excerpt.len(),
            "inspect_bytes": first.to_string().len(),
            "repeat_bytes": repeat.to_string().len(),
            "forced_reread_bytes": forced.to_string().len()
        }));
    }
    println!("{}", serde_json::to_string_pretty(&results)?);
    Ok(())
}
