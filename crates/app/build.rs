use std::{fs, io, path::Path, process::Command};

const LIBRARIES: [&str; 4] = [
    "xterm/css/xterm.css",
    "xterm/lib/xterm.js",
    "addon-fit/lib/addon-fit.js",
    "addon-web-links/lib/addon-web-links.js",
];

fn copy(from: &Path, to: &Path) -> io::Result<()> {
    if from.is_dir() {
        fs::create_dir_all(to)?;
        for entry in fs::read_dir(from)? {
            let entry = entry?;
            if entry.path().extension().is_some_and(|kind| kind == "ts") {
                continue;
            }
            copy(&entry.path(), &to.join(entry.file_name()))?;
        }
        return Ok(());
    }
    if let Some(folder) = to.parent() {
        fs::create_dir_all(folder)?;
    }
    fs::copy(from, to).map(drop)
}

fn main() -> io::Result<()> {
    let (root, dist) = (Path::new("../.."), Path::new("dist"));
    println!("cargo::rerun-if-changed=../../ui");
    println!("cargo::rerun-if-changed=src/desk.js");
    println!("cargo::rerun-if-changed=../../native/Desk.swift");
    if std::env::var("CARGO_CFG_TARGET_OS").is_ok_and(|system| system == "macos") {
        fs::create_dir_all(root.join("build"))?;
        let arch = std::env::var("CARGO_CFG_TARGET_ARCH").unwrap_or_default();
        let target = if arch == "aarch64" {
            "arm64-apple-macos12.0"
        } else {
            "x86_64-apple-macos12.0"
        };
        let helper = Command::new("swiftc")
            .args(["-target", target, "-O", "native/Desk.swift", "-o", "build/desk"])
            .current_dir(root)
            .status()?;
        if !helper.success() {
            return Err(io::Error::other("The Mac helper did not build"));
        }
    }
    let icons = Command::new("node")
        .arg("scripts/icons.mjs")
        .current_dir(root)
        .status()?;
    if !icons.success() {
        return Err(io::Error::other("The icons could not be generated"));
    }
    if dist.exists() {
        fs::remove_dir_all(dist)?;
    }
    copy(&root.join("ui"), &dist.join("ui"))?;
    for file in LIBRARIES {
        let from = Path::new("node_modules/@xterm").join(file);
        let to = Path::new("vendor/@xterm").join(file);
        copy(&root.join(&from), &dist.join(&to))?;
    }
    let page = dist.join("ui/index.html");
    let text = fs::read_to_string(&page)?;
    let allowed = text
        .replace(
            "connect-src 'none'",
            "connect-src ipc: http://ipc.localhost",
        )
        .replace("../node_modules/@xterm/", "../vendor/@xterm/");
    if allowed == text {
        return Err(io::Error::other("The page policy changed"));
    }
    fs::write(page, allowed)?;
    let term = dist.join("ui/js/views/terminal.js");
    if term.exists() {
        let code = fs::read_to_string(&term)?;
        let rewritten = code.replace("../node_modules/@xterm/", "../vendor/@xterm/");
        if rewritten != code {
            fs::write(term, rewritten)?;
        }
    }
    tauri_build::build();
    Ok(())
}
