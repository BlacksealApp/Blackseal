use std::{
    fs, io,
    os::unix::fs::symlink,
    path::Path,
    process::Command,
    time::{Duration, SystemTime},
};

use blackseal::{
    brain::Brain,
    code_index::{CodeIndex, Page, Turn},
    files::{self, Previews},
    testing::{Folder, Outcome, recorded},
    workspace, worktree,
};
use serde_json::{Map, Value, json};

#[test]
fn workspace_gives_the_same_results_as_the_javascript() -> Outcome {
    let temp = Folder::new()?;
    fs::create_dir(temp.file("vault"))?;
    let vault = temp.text("vault");
    let states = [
        json!({}),
        json!({ "cwd": "/p", "vaults": { "/p": vault } }),
        json!({ "brainRoot": temp.text("gone/../gone") }),
        json!({ "brainRoot": "relative", "focusProject": true, "cwd": vault }),
        json!({ "brainRoot": temp.text("org/") }),
    ];
    let panes = [
        json!({ "name": "A" }),
        json!({ "name": "B", "cwd": "/no/such" }),
        json!({ "name": "C", "cwd": "/b", "worktree": { "path": vault } }),
    ];
    let grants = [
        Value::Null,
        json!({ "until": 10, "agent": "a" }),
        json!({ "until": 10, "scope": "organization" }),
        json!({ "until": 4, "agent": "a" }),
    ];
    let organization = temp.text("org");
    let script = "return { states: input.states.map(state => { const root = lib.initialize(state, input.organization); return { root, owns: lib.ownsBrain(state), folders: input.panes.map(pane => { let used; try { used = lib.workingDirectory(state, pane); } catch (e) { used = e.message; } return [lib.folder(state, pane), used]; }) }; }), grants: input.grants.map(access => lib.permits(access, 'a', 5)) };";
    let expected = recorded(
        "workspace_gives_the_same_results_as_the_javascript",
        "workspace.cjs",
        script,
        &json!({ "states": states, "panes": panes, "grants": grants, "organization": organization }),
    )?;
    let mut results = Vec::new();
    for state in states {
        let mut state: Map<String, Value> = serde_json::from_value(state)?;
        let root = workspace::initialize(&mut state, &organization)?;
        let folders: Vec<_> = panes
            .iter()
            .map(|pane| {
                let used = workspace::working_directory(&state, pane)
                    .unwrap_or_else(|error| error.to_string());
                json!([workspace::folder(&state, pane), used])
            })
            .collect();
        results.push(
            json!({ "root": root, "owns": workspace::owns_brain(&state), "folders": folders }),
        );
    }
    let grants: Vec<_> = grants
        .iter()
        .map(|access| workspace::permits(Some(access).filter(|access| !access.is_null()), "a", 5.0))
        .collect();
    assert_eq!(json!({ "states": results, "grants": grants }), expected);
    Ok(())
}

fn age(file: &std::path::Path, seconds: u64) -> io::Result<()> {
    let time = std::time::UNIX_EPOCH + Duration::from_secs(seconds);
    fs::File::options()
        .write(true)
        .open(file)?
        .set_modified(time)
}

#[test]
fn files_give_the_same_results_as_the_javascript() -> Outcome {
    let temp = Folder::new()?;
    let root = temp.text("work");
    for dir in ["work/a/b/c/d", "work/build", "work/.hide", "out"] {
        fs::create_dir_all(temp.file(dir))?;
    }
    let pictures = [
        "work/one.png",
        "work/a/two.JPG",
        "work/a/b/c/three.pdf",
        "work/a/b/c/d/deep.png",
        "work/build/no.png",
        "work/.hide/no.png",
        "work/.env.png",
        "work/code.js",
        "work/a/1.svg",
        "work/a/2.svg",
        "work/a/3.svg",
        "work/a/4.svg",
        "work/a/5.svg",
        "work/a/6.svg",
        "work/a/7.svg",
        "work/a/8.svg",
    ];
    for (name, second) in pictures.iter().zip(0..) {
        fs::write(temp.file(name), "x")?;
        age(&temp.file(name), 1_000_000 + second / 3)?;
    }
    fs::write(temp.file("out/123-in.txt"), "outside")?;
    symlink(temp.file("out/123-in.txt"), temp.file("work/link.png"))?;
    let home = temp.text("home");
    let secrets = [
        format!("{home}/.SSH/k"),
        format!("{home}/.ssh"),
        format!("{home}/.netrc"),
        format!("{home}/.netrc/x"),
        "/a/.env/key".into(),
        "/a/.ENV.local".into(),
        "/a/x.ticket".into(),
        "/a/.ssh/k".into(),
    ];
    let names = [
        "one.png",
        "a/../one.png",
        "../out/123-in.txt",
        "link.png",
        "build/no.png",
        ".env.png",
        "code.js",
        "a/b/c/d/deep.png",
    ];
    let paths = [temp.text("out/123-in.txt"), temp.text("work/a/1.svg")];
    let blobs = [
        json!({ "name": "é?? x/..", "data": "aG k\n=" }),
        json!({ "name": format!("{}.txt", "n".repeat(100)), "data": "a-_+/w" }),
        json!({ "name": "/", "data": "ab=cd=" }),
        json!({ "name": "s", "data": "!!aGk" }),
    ];
    let script = "const fs = require('fs'); const strip = list => list.map(f => [f.path.replace(/uploads-\\w{6}/, 'uploads'), f.name, f.size, [...fs.readFileSync(f.path)]]); const view = lib.previews((_, e) => { view.done(e); }); const listed = new Promise(done => view.done = done); view.watch('a', input.root); const listing = await listed; const resolved = input.names.map(n => view.resolve('a', n)); view.closeAll(); return { secrets: input.secrets.map(f => lib.isSecret(f, { home: input.home })), opens: input.secrets.map(lib.opensDirectly), listing, resolved, attached: strip(lib.adopt(input.root, input)) };";
    let expected = recorded(
        "files_give_the_same_results_as_the_javascript",
        "files.cjs",
        script,
        &json!({ "root": root, "home": home, "secrets": secrets, "names": names, "paths": paths, "blobs": blobs }),
    )?;
    let mut view = Previews::new(&home);
    view.watch("a", &root)?;
    let listing = view.publish("a").ok_or("no listing")?;
    let resolved: Vec<_> = names.iter().map(|name| view.resolve("a", name)).collect();
    let attached: Vec<_> = files::adopt(&root, &paths.map(Value::from), &blobs)?
        .into_iter()
        .map(|file| {
            let bytes = fs::read(&file.path)?;
            let path = match file.path.split_once("uploads-") {
                Some((before, after)) => {
                    format!("{before}uploads{}", after.get(6..).unwrap_or_default())
                }
                None => file.path,
            };
            Ok(json!([path, file.name, file.size, bytes]))
        })
        .collect::<io::Result<_>>()?;
    let actual = json!({
        "secrets": secrets.iter().map(|file| files::is_secret(file, &home, &[])).collect::<Vec<_>>(),
        "opens": secrets.iter().map(|file| files::opens_directly(file)).collect::<Vec<_>>(),
        "listing": listing,
        "resolved": resolved,
        "attached": attached,
    });
    assert_eq!(whole(actual), whole(expected));
    Ok(())
}

fn whole(mut value: Value) -> Value {
    if let Some(items) = value
        .pointer_mut("/listing/items")
        .and_then(Value::as_array_mut)
    {
        for item in items {
            if let Some(at) = item.get_mut("at")
                && let Some(number) = at.as_f64()
            {
                *at = format!("{number:.0}").into();
            }
        }
    }
    value
}

fn git(cwd: &str, args: &[&str]) -> Outcome {
    let status = Command::new("git").args(args).current_dir(cwd).status()?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("git {args:?} failed").into())
    }
}

fn repository(temp: &Folder) -> Result<String, Box<dyn std::error::Error>> {
    let repo = temp.text("repo");
    fs::create_dir(&repo)?;
    git(&repo, &["init", "-q", "-b", "main"])?;
    git(&repo, &["config", "user.email", "t@example.com"])?;
    git(&repo, &["config", "user.name", "T"])?;
    fs::write(temp.file("repo/a.txt"), "one\n")?;
    fs::write(temp.file("repo/é.txt"), "one\n")?;
    git(&repo, &["add", "."])?;
    git(&repo, &["commit", "-qm", "first"])?;
    Ok(repo)
}

fn advance(dir: &str, file: &str, text: &str) -> Outcome {
    fs::write(format!("{dir}/{file}"), text)?;
    git(dir, &["add", "."])?;
    git(dir, &["commit", "-qm", "more"])
}

#[test]
fn a_worktree_is_created_compared_and_merged() -> Outcome {
    let temp = Folder::new()?;
    let repo = repository(&temp)?;
    let data = temp.text("data");
    let create = || worktree::create(&data, &repo, " Vega İ — 2! ", "id:v/1");
    let made = create()?;
    assert_eq!(json!(made), json!(create()?));
    assert_eq!(made.repo, repo);
    assert_eq!(made.branch, "blackseal/vega-i-2-idv1");
    assert_eq!(made.base, "main");
    assert!(made.path.starts_with(&format!("{data}/worktrees/")));
    assert!(made.path.ends_with("/vega-i-2-idv1"));
    advance(&made.path, "é.txt", "agent\n")?;
    advance(&repo, "é.txt", "base\n")?;
    fs::write(format!("{}/loose", made.path), "x")?;
    let merged = |check: &str| {
        worktree::merge(&made, check)
            .map_or_else(|error| json!(error.to_string()), |done| json!(done))
    };
    assert_eq!(json!(worktree::root(&made.path)), json!(made.path));
    assert_eq!(json!(worktree::root(&data)), Value::Null);
    let quoted = r#""\303\251.txt""#;
    assert_eq!(
        json!(worktree::status(&made)?),
        json!({ "behind": 1, "ahead": 1, "dirty": 1, "overlap": [quoted] })
    );
    let patch = [
        r#"diff --git "a/\303\251.txt" "b/\303\251.txt""#,
        "index 5626abf..b6b0be9 100644",
        r#"--- "a/\303\251.txt""#,
        r#"+++ "b/\303\251.txt""#,
        "@@ -1 +1 @@",
        "-one",
        "+agent",
    ];
    assert_eq!(
        json!(worktree::diff(&made)?),
        json!({
            "files": [
                { "file": "é.txt", "added": 1, "removed": 1 },
                { "file": "loose", "added": 0, "removed": 0, "fresh": true },
            ],
            "patch": patch.join("\n"),
            "cut": false,
        })
    );
    assert_eq!(
        merged(""),
        "The agent has uncommitted changes. Ask it to commit on its branch first."
    );
    fs::remove_file(format!("{}/loose", made.path))?;
    assert_eq!(
        merged(""),
        json!({
            "conflict": true,
            "base": "main",
            "branch": "blackseal/vega-i-2-idv1",
            "files": [quoted],
        })
    );
    git(&made.path, &["reset", "-q", "--hard", "HEAD~1"])?;
    advance(&made.path, "b.txt", "agent\n")?;
    assert_eq!(
        merged("exit 3"),
        "Check failed: Command failed: /bin/zsh -lc exit 3\n"
    );
    assert_eq!(
        merged("seq 20; echo bad >&2; false"),
        "Check failed: 14\n15\n16\n17\n18\n19\n20\nbad"
    );
    let done = merged("true");
    assert_eq!(done.get("base"), Some(&json!("main")));
    assert!(done.get("commit").is_some_and(Value::is_string), "{done}");
    assert_eq!(fs::read_to_string(temp.file("repo/b.txt"))?, "agent\n");
    assert_eq!(merged("true"), done);
    Ok(())
}

fn settle(folder: &Path) -> io::Result<()> {
    let then = SystemTime::UNIX_EPOCH + Duration::from_secs(1_790_000_000);
    for entry in fs::read_dir(folder)? {
        let path = entry?.path();
        if path.is_dir() {
            settle(&path)?;
        } else {
            fs::File::options()
                .append(true)
                .open(path)?
                .set_modified(then)?;
        }
    }
    Ok(())
}

fn project(temp: &Folder) -> Result<(String, String), Box<dyn std::error::Error>> {
    for dir in [
        "code/src",
        "code/test",
        "code/build",
        "vault/Notes",
        "vault/Briefs",
    ] {
        fs::create_dir_all(temp.file(dir))?;
    }
    for index in 0..30 {
        let body = format!(
            "// {index}\r\nexport async function handle{index}() {{}}\r\nconst value_{index} = 'Needle {index} \u{3a3}\u{1f980}';\r\n"
        );
        fs::write(temp.file(&format!("code/src/handle{index:02}.js")), body)?;
        let next = index + 1;
        let note = format!(
            "[[Notes/n{next:02}]] Needle {index} \u{1f980}{}",
            "x".repeat(500)
        );
        fs::write(temp.file(&format!("vault/Notes/n{index:02}.md")), note)?;
    }
    for name in [
        "code/test/handle01.test.js",
        "code/build/handle.js",
        "code/key.pem",
    ] {
        fs::write(temp.file(name), "function handle() {} // Needle")?;
    }
    let wide = format!("pub struct Handle;\n{}Needle\n", "\u{e9}".repeat(400));
    fs::write(temp.file("code/src/wide.rs"), wide)?;
    let handoff = "[[Notes/n01]] [[Notes/n02]] start\n".repeat(600);
    fs::write(temp.file("vault/Handoff.md"), handoff)?;
    fs::write(temp.file("vault/AGENTS.md"), "rules")?;
    fs::write(temp.file("vault/Briefs/A.md"), "brief \"quoted\" \u{1}")?;
    settle(&temp.0)?;
    let code = temp.text("code");
    git(&code, &["init", "-q"])?;
    git(&code, &["add", "."])?;
    Ok((code, temp.text("vault")))
}

fn saved(dir: &Path) -> Result<Value, Box<dyn std::error::Error>> {
    let file = fs::read_dir(dir)?.next().ok_or("no index")??.path();
    let mut index: Value = serde_json::from_slice(&fs::read(file)?)?;
    for entry in index.as_array_mut().into_iter().flatten() {
        if let Some(entry) = entry.as_array_mut() {
            entry.truncate(3);
        }
        if let Some(stamp) = entry.get_mut(1) {
            let size = stamp.as_str().and_then(|stamp| stamp.split('/').nth(2));
            *stamp = size.ok_or("stamp")?.into();
        }
    }
    Ok(index)
}

fn timeless(mut value: Value) -> Value {
    if let Some(task) = value.pointer_mut("/task").and_then(Value::as_object_mut) {
        task.remove("expandedAt");
    }
    if let Some(out) = value.pointer_mut("/out").and_then(Value::as_array_mut) {
        for result in out {
            if let Some(at) = result.get_mut("at")
                && let Some(number) = at.as_f64()
            {
                *at = format!("{number:.0}").into();
            }
        }
    }
    value
}

#[test]
fn brain_and_code_search_give_the_same_results_as_the_javascript() -> Outcome {
    let temp = Folder::new()?;
    let (code, vault) = project(&temp)?;
    let notes = [
        json!({ "action": "list" }),
        json!({ "action": "list", "query": "NEEDLE 2" }),
        json!({ "action": "read", "name": "Handoff" }),
        json!({ "action": "read", "name": "Notes/n03.md" }),
        json!({ "action": "brief" }),
        json!({ "action": "brief", "name": "Briefs/A" }),
        json!({ "action": "read", "name": "none" }),
        json!({ "action": "other" }),
    ];
    let lookups = [
        json!({ "action": "search", "query": " Handle " }),
        json!({ "action": "search", "query": "handle2" }),
        json!({ "action": "search", "query": "value_7" }),
        json!({ "action": "literal", "query": "Needle" }),
        json!({ "action": "literal", "query": "Needle 1" }),
        json!({ "action": "literal", "query": "\u{3a3}" }),
        json!({ "action": "literal", "query": "absent" }),
        json!({ "action": "literal", "query": "a\nb" }),
        json!({ "action": "tests", "file": "src/handle01.js" }),
        json!({ "action": "read", "file": "src/handle01.js", "start": 2, "count": 1 }),
        json!({ "action": "read", "file": "src/handle01.js", "start": 2, "count": 1 }),
        json!({ "action": "inspect", "file": "src/wide.rs", "query": "Needle" }),
        json!({ "action": "read", "file": "build/handle.js" }),
        json!({ "action": "read", "file": "src/handle02.js" }),
        json!({ "action": "read", "file": "src/handle03.js" }),
        json!({ "action": "read", "file": "src/handle04.js" }),
        json!({ "action": "search", "query": "handle2", "folder": &code }),
        json!({ "action": "search", "query": "handle2", "folder": "/" }),
        json!({ "action": "search", "query": "handle2", "folder": "src" }),
    ];
    let script = "const answer = async run => { try { return await run(); } catch (e) { return e.message; } }; const out = []; for (const args of input.notes) out.push(await answer(() => lib.tool(input.vault, args))); const { lookup } = require(require('node:path').join(require('node:path').dirname(process.argv[1]), 'code-index.cjs')); const turn = { task: { mode: 'quick', id: 'a' } }; for (const args of input.lookups) out.push(await answer(() => lookup(input.code, turn, args, input.index))); return { out, task: turn.task };";
    let input = json!({ "vault": vault, "notes": notes, "code": code, "lookups": lookups, "index": temp.text("js") });
    let expected = recorded(
        "brain_and_code_search_give_the_same_results_as_the_javascript",
        "brain.cjs",
        script,
        &input,
    )?;
    let answer =
        |result: io::Result<Value>| result.unwrap_or_else(|error| Value::from(error.to_string()));
    let mut brain = Brain::default();
    let mut out: Vec<Value> = notes
        .iter()
        .map(|args| answer(brain.tool(&vault, args)))
        .collect();
    let mut index = CodeIndex::new()?;
    let mut turn = Turn::default();
    turn.task = serde_json::from_value(json!({ "mode": "quick", "id": "a" }))?;
    let dir = temp.file("rust");
    for args in &lookups {
        let mut page = Page::default();
        let found = index.lookup(&code, &mut turn, args, Some(&dir), &mut page, usize::MAX);
        out.push(answer(found));
    }
    assert_eq!(
        timeless(json!({ "out": out, "task": turn.task })),
        timeless(expected)
    );
    assert_eq!(saved(&dir)?, saved(&temp.file("js"))?);
    Ok(())
}
