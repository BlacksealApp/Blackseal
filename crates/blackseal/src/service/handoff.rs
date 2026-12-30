use std::{
    fs::{self, File},
    io::{Read, Write},
    path::{Component, Path, PathBuf},
};

use serde_json::{Map, Value};

use super::remote;
use crate::store::{create_dir, read_json, write_atomic};

const MAGIC: &[u8; 6] = b"BSWH1\0";
const MAX_BUNDLE_BYTES: u64 = 512 * 1024 * 1024;
const MAX_ENTRIES: usize = 20_000;
const COPY_BUF: usize = 128 * 1024;
const COPY_BUF_U64: u64 = 128 * 1024;
const HOST_LOCAL_KEYS: [&str; 21] = [
    "cwd",
    "organization",
    "brainRoot",
    "remoteEnabled",
    "remoteHost",
    "remotePort",
    "remoteTokenHash",
    "remoteTokenHashes",
    "peerExecEnabled",
    "peerApproval",
    "peerWorkDir",
    "peerMaxJobs",
    "mobileEnabled",
    "mobileBind",
    "mobilePort",
    "mobileTokenHash",
    "tailscaleServeUrl",
    "tailscaleServePort",
    "botApiEnabled",
    "botApiHost",
    "botApiPort",
];

pub(super) struct BundleStats {
    pub files: usize,
    pub bytes: u64,
}

pub(super) struct ApplyOutcome {
    pub files: usize,
    pub bytes: u64,
    pub token: String,
    pub port: u16,
    pub remote_host: String,
    pub remote_enabled_changed: bool,
}

fn is_windows_path(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    (bytes.first().is_some_and(u8::is_ascii_alphabetic)
        && bytes.get(1) == Some(&b':')
        && bytes.get(2).is_some_and(|ch| *ch == b'\\' || *ch == b'/'))
        || raw.starts_with(r"\\")
}

fn is_foreign_path(raw: &str) -> bool {
    if raw.is_empty() {
        return false;
    }
    if cfg!(windows) {
        raw.starts_with('/')
    } else {
        is_windows_path(raw)
    }
}

fn merge_pane_paths(incoming: &mut Map<String, Value>, existing: &Map<String, Value>) {
    let mut local_panes = std::collections::HashMap::<String, (Option<Value>, Option<Value>)>::new();
    if let Some(panes) = existing.get("panes").and_then(Value::as_array) {
        for pane in panes {
            if let Some(id) = pane.get("id").and_then(Value::as_str).filter(|id| !id.is_empty()) {
                local_panes.insert(
                    id.to_owned(),
                    (
                        pane.get("cwd").cloned().filter(|val| val.as_str().is_some_and(|s| !s.is_empty())),
                        pane.get("worktree").cloned().filter(Value::is_object),
                    ),
                );
            }
        }
    }
    let Some(panes) = incoming.get_mut("panes").and_then(Value::as_array_mut) else {
        return;
    };
    for pane in panes {
        let Some(obj) = pane.as_object_mut() else {
            continue;
        };
        let id = obj.get("id").and_then(Value::as_str).unwrap_or_default().to_owned();
        let matched = local_panes.get(&id);
        if let Some((Some(local_cwd), _)) = matched {
            obj.insert("cwd".into(), local_cwd.clone());
        } else if obj
            .get("cwd")
            .and_then(Value::as_str)
            .is_some_and(is_foreign_path)
        {
            obj.insert("cwd".into(), Value::String(String::new()));
        }
        if let Some((_, Some(local_wt))) = matched {
            obj.insert("worktree".into(), local_wt.clone());
        } else if obj.contains_key("worktree") {
            obj.remove("worktree");
        }
    }
}

fn should_skip_name(name: &str) -> bool {
    name == ".git"
        || name == "node_modules"
        || name == ".DS_Store"
        || name.starts_with(".bs-tmp-")
        || name.starts_with(".bs-get-")
        || name.starts_with(".bs-handoff")
        || Path::new(name)
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("tmp"))
}

fn valid_bundle_rel(raw: &str) -> Result<PathBuf, String> {
    if raw.is_empty()
        || raw.contains('\0')
        || raw.contains('\\')
        || raw.starts_with('/')
    {
        return Err("Invalid path in workspace bundle.".into());
    }
    let bytes = raw.as_bytes();
    if bytes.first().is_some_and(u8::is_ascii_alphabetic) && bytes.get(1) == Some(&b':') {
        return Err("Invalid drive path in workspace bundle.".into());
    }
    let allowed = raw == "workspace.json"
        || raw == "mail.json"
        || raw.starts_with("chats/")
        || raw.starts_with("Organization/");
    if !allowed {
        return Err(format!("Unexpected entry in workspace bundle: {raw}"));
    }
    let mut clean = PathBuf::new();
    for part in Path::new(raw).components() {
        match part {
            Component::Normal(name) => clean.push(name),
            _ => return Err("Unsafe path component in workspace bundle.".into()),
        }
    }
    if clean.as_os_str().is_empty() {
        return Err("Empty path in workspace bundle.".into());
    }
    Ok(clean)
}

fn write_entry(
    out: &mut File,
    rel: &str,
    src: &Path,
    stats: &mut BundleStats,
    buf: &mut [u8],
) -> Result<(), String> {
    let meta = fs::symlink_metadata(src).map_err(|error| error.to_string())?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Ok(());
    }
    let len = meta.len();
    if stats.files >= MAX_ENTRIES {
        return Err(format!("Workspace exceeds {MAX_ENTRIES} files."));
    }
    if stats.bytes.saturating_add(len) > MAX_BUNDLE_BYTES {
        return Err("Workspace bundle exceeds the 512 MB handoff limit.".into());
    }
    let rel_bytes = rel.as_bytes();
    let rel_len = u32::try_from(rel_bytes.len())
        .map_err(|_| "Path length exceeds bundle limit.".to_owned())?;
    out.write_all(&rel_len.to_le_bytes())
        .map_err(|error| error.to_string())?;
    out.write_all(rel_bytes).map_err(|error| error.to_string())?;
    out.write_all(&len.to_le_bytes())
        .map_err(|error| error.to_string())?;
    let mut file = File::open(src).map_err(|error| error.to_string())?;
    let mut remaining = len;
    while remaining > 0 {
        let want = usize::try_from(remaining.min(u64::try_from(buf.len()).unwrap_or(COPY_BUF_U64)))
            .unwrap_or(buf.len());
        let read = file
            .read(buf.get_mut(..want).unwrap_or_default())
            .map_err(|error| error.to_string())?;
        if read == 0 {
            return Err(format!("File changed while packing: {rel}"));
        }
        out.write_all(buf.get(..read).unwrap_or_default())
            .map_err(|error| error.to_string())?;
        remaining = remaining.saturating_sub(u64::try_from(read).unwrap_or(0));
    }
    stats.files += 1;
    stats.bytes = stats.bytes.saturating_add(len);
    Ok(())
}

fn pack_dir(
    out: &mut File,
    root: &Path,
    prefix: &str,
    stats: &mut BundleStats,
    buf: &mut [u8],
) -> Result<(), String> {
    if !root.is_dir() {
        return Ok(());
    }
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let entries = fs::read_dir(&dir).map_err(|error| error.to_string())?;
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().into_owned();
            if should_skip_name(&name) {
                continue;
            }
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                stack.push(path);
            } else if meta.is_file() {
                let rel_path = path.strip_prefix(root).map_err(|error| error.to_string())?;
                let rel = format!(
                    "{prefix}/{}",
                    rel_path.to_string_lossy().replace('\\', "/")
                );
                write_entry(out, &rel, &path, stats, buf)?;
            }
        }
    }
    Ok(())
}

pub(super) fn pack_workspace(data_dir: &Path, dest: &Path) -> Result<BundleStats, String> {
    if let Some(parent) = dest.parent()
        && !parent.as_os_str().is_empty()
    {
        create_dir(parent).map_err(|error| error.to_string())?;
    }
    let mut out = File::create(dest).map_err(|error| error.to_string())?;
    let mut stats = BundleStats { files: 0, bytes: 0 };
    let mut buf = vec![0u8; COPY_BUF];
    out.write_all(MAGIC).map_err(|error| error.to_string())?;
    for single in ["workspace.json", "mail.json"] {
        let path = data_dir.join(single);
        if path.is_file() {
            write_entry(&mut out, single, &path, &mut stats, &mut buf)?;
        }
    }
    for folder in ["chats", "Organization"] {
        pack_dir(&mut out, &data_dir.join(folder), folder, &mut stats, &mut buf)?;
    }
    out.write_all(&0u32.to_le_bytes())
        .map_err(|error| error.to_string())?;
    out.flush().map_err(|error| error.to_string())?;
    Ok(stats)
}

fn read_exact_u32(reader: &mut impl Read) -> Result<u32, String> {
    let mut bytes = [0u8; 4];
    reader
        .read_exact(&mut bytes)
        .map_err(|error| format!("Incomplete workspace bundle: {error}"))?;
    Ok(u32::from_le_bytes(bytes))
}

fn read_exact_u64(reader: &mut impl Read) -> Result<u64, String> {
    let mut bytes = [0u8; 8];
    reader
        .read_exact(&mut bytes)
        .map_err(|error| format!("Incomplete workspace bundle: {error}"))?;
    Ok(u64::from_le_bytes(bytes))
}

fn replace_dir(staged: &Path, live: &Path, backup: &Path) -> Result<(), String> {
    if !staged.is_dir() {
        return Ok(());
    }
    if live.exists() {
        fs::rename(live, backup).map_err(|error| error.to_string())?;
    }
    if let Err(error) = fs::rename(staged, live) {
        if backup.exists() {
            fs::rename(backup, live).ok();
        }
        return Err(format!("Could not install folder {}: {error}", live.display()));
    }
    Ok(())
}

fn merge_workspace_json(
    existing_path: &Path,
    incoming_path: &Path,
) -> Result<(String, String, u16, String, bool), String> {
    let mut incoming: Map<String, Value> = match read_json(incoming_path) {
        Ok(Some(Value::Object(map))) => map,
        Ok(Some(_)) => return Err("Incoming workspace.json must be an object.".into()),
        Ok(None) => Map::new(),
        Err(error) => return Err(format!("Could not parse incoming workspace.json: {error}")),
    };
    let existing: Map<String, Value> = match read_json(existing_path) {
        Ok(Some(Value::Object(map))) => map,
        _ => Map::new(),
    };
    for key in HOST_LOCAL_KEYS {
        if let Some(val) = existing.get(key) {
            incoming.insert(key.into(), val.clone());
        } else {
            incoming.remove(key);
        }
    }
    merge_pane_paths(&mut incoming, &existing);
    let was_remote_enabled = incoming.get("remoteEnabled") == Some(&Value::Bool(true));
    let remote_enabled_changed = !was_remote_enabled;
    let remote_host = incoming
        .get("remoteHost")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|host| !host.is_empty())
        .unwrap_or("0.0.0.0")
        .to_owned();
    let token = remote::new_token();
    let digest = remote::hash_token(&token);
    let mut hashes: Vec<Value> = incoming
        .get("remoteTokenHashes")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    hashes.push(digest.into());
    while hashes.len() > 20 {
        hashes.remove(0);
    }
    incoming.insert("remoteTokenHashes".into(), Value::Array(hashes));
    incoming.insert("remoteEnabled".into(), Value::Bool(true));
    let port = incoming
        .get("remotePort")
        .and_then(Value::as_u64)
        .and_then(|value| u16::try_from(value).ok())
        .filter(|&port| port >= 1024)
        .unwrap_or(48195);
    let body = serde_json::to_string_pretty(&Value::Object(incoming))
        .map_err(|error| error.to_string())?;
    Ok((body, token, port, remote_host, remote_enabled_changed))
}

fn restore_file(backup: &Path, live: &Path, existed: bool) {
    if existed {
        if backup.is_file() {
            fs::rename(backup, live).ok();
        }
    } else {
        fs::remove_file(live).ok();
    }
}

fn restore_dir(backup: &Path, live: &Path, existed: bool) {
    if live.exists() {
        fs::remove_dir_all(live).ok();
    }
    if existed && backup.is_dir() {
        fs::rename(backup, live).ok();
    }
}

struct SwapPlan {
    ws_live: PathBuf,
    mail_live: PathBuf,
    chats_live: PathBuf,
    org_live: PathBuf,
    ws_body: String,
    mail_text: Option<String>,
}

fn commit_staged(staging: &Path, backup: &Path, plan: &SwapPlan) -> Result<(), String> {
    let ws_existed = plan.ws_live.is_file();
    let mail_existed = plan.mail_live.is_file();
    let chats_existed = plan.chats_live.exists();
    let org_existed = plan.org_live.exists();
    if ws_existed {
        fs::copy(&plan.ws_live, backup.join("workspace.json"))
            .map_err(|error| format!("Could not back up workspace.json: {error}"))?;
    }
    if plan.mail_text.is_some() && mail_existed {
        fs::copy(&plan.mail_live, backup.join("mail.json"))
            .map_err(|error| format!("Could not back up mail.json: {error}"))?;
    }
    let mut swapped_chats = false;
    let mut swapped_org = false;
    let mut swapped_mail = false;
    let mut swapped_ws = false;
    let commit = (|| -> Result<(), String> {
        if staging.join("chats").is_dir() {
            replace_dir(&staging.join("chats"), &plan.chats_live, &backup.join("chats"))?;
            swapped_chats = true;
        }
        if staging.join("Organization").is_dir() {
            replace_dir(
                &staging.join("Organization"),
                &plan.org_live,
                &backup.join("Organization"),
            )?;
            swapped_org = true;
        }
        if let Some(ref text) = plan.mail_text {
            write_atomic(&plan.mail_live, text).map_err(|error| error.to_string())?;
            swapped_mail = true;
        }
        write_atomic(&plan.ws_live, &plan.ws_body).map_err(|error| error.to_string())?;
        swapped_ws = true;
        Ok(())
    })();
    if let Err(error) = commit {
        if swapped_ws {
            restore_file(&backup.join("workspace.json"), &plan.ws_live, ws_existed);
        }
        if swapped_mail {
            restore_file(&backup.join("mail.json"), &plan.mail_live, mail_existed);
        }
        if swapped_org {
            restore_dir(&backup.join("Organization"), &plan.org_live, org_existed);
        }
        if swapped_chats {
            restore_dir(&backup.join("chats"), &plan.chats_live, chats_existed);
        }
        return Err(error);
    }
    Ok(())
}

pub(super) fn apply_bundle(bundle_path: &Path, data_dir: &Path) -> Result<ApplyOutcome, String> {
    create_dir(data_dir).map_err(|error| error.to_string())?;
    let mut file = File::open(bundle_path).map_err(|error| format!("Bundle open failed: {error}"))?;
    let mut magic = [0u8; 6];
    file.read_exact(&mut magic)
        .map_err(|error| format!("Invalid workspace bundle: {error}"))?;
    if &magic != MAGIC {
        return Err("Unsupported workspace bundle format.".into());
    }
    let staging = data_dir.join(format!(".bs-handoff-staging-{}", super::uuid()));
    let backup = data_dir.join(format!(".bs-handoff-backup-{}", super::uuid()));
    create_dir(&staging).map_err(|error| error.to_string())?;
    create_dir(&backup).map_err(|error| error.to_string())?;
    let res = (|| -> Result<ApplyOutcome, String> {
        let mut files = 0usize;
        let mut total_bytes = 0u64;
        let mut buf = vec![0u8; COPY_BUF];
        loop {
            let path_len = read_exact_u32(&mut file)?;
            if path_len == 0 {
                break;
            }
            if path_len > 1024 || files >= MAX_ENTRIES {
                return Err("Workspace bundle exceeded safety limits.".into());
            }
            let path_len_usize = usize::try_from(path_len)
                .map_err(|_| "Invalid path length in workspace bundle.".to_owned())?;
            let mut path_bytes = vec![0u8; path_len_usize];
            file.read_exact(&mut path_bytes)
                .map_err(|error| format!("Truncated entry path: {error}"))?;
            let rel_str = String::from_utf8(path_bytes)
                .map_err(|_| "Invalid UTF-8 path in workspace bundle.".to_owned())?;
            let rel = valid_bundle_rel(&rel_str)?;
            let size = read_exact_u64(&mut file)?;
            total_bytes = total_bytes.saturating_add(size);
            if total_bytes > MAX_BUNDLE_BYTES {
                return Err("Workspace bundle exceeded 512 MB limit.".into());
            }
            let dest = staging.join(&rel);
            if let Some(parent) = dest.parent() {
                create_dir(parent).map_err(|error| error.to_string())?;
            }
            let mut out = File::create(&dest).map_err(|error| error.to_string())?;
            let mut remaining = size;
            while remaining > 0 {
                let want = usize::try_from(
                    remaining.min(u64::try_from(buf.len()).unwrap_or(128 * 1024)),
                )
                .unwrap_or(buf.len());
                let read = file
                    .read(buf.get_mut(..want).unwrap_or_default())
                    .map_err(|error| error.to_string())?;
                if read == 0 {
                    return Err(format!("Truncated file content in bundle: {rel_str}"));
                }
                out.write_all(buf.get(..read).unwrap_or_default())
                    .map_err(|error| error.to_string())?;
                remaining = remaining.saturating_sub(u64::try_from(read).unwrap_or(0));
            }
            out.flush().map_err(|error| error.to_string())?;
            files += 1;
        }
        let ws_live = data_dir.join("workspace.json");
        let mail_live = data_dir.join("mail.json");
        let chats_live = data_dir.join("chats");
        let org_live = data_dir.join("Organization");
        let ws_src = if staging.join("workspace.json").is_file() {
            staging.join("workspace.json")
        } else {
            ws_live.clone()
        };
        let (ws_body, token, port, remote_host, remote_enabled_changed) =
            merge_workspace_json(&ws_live, &ws_src)?;
        let mail_text = if staging.join("mail.json").is_file() {
            let mail_bytes = fs::read(staging.join("mail.json")).map_err(|error| error.to_string())?;
            Some(String::from_utf8(mail_bytes).map_err(|_| "Invalid UTF-8 in mail.json.".to_owned())?)
        } else {
            None
        };
        let plan = SwapPlan { ws_live, mail_live, chats_live, org_live, ws_body, mail_text };
        commit_staged(&staging, &backup, &plan)?;
        fs::remove_file(data_dir.join("remote.json")).ok();
        Ok(ApplyOutcome { files, bytes: total_bytes, token, port, remote_host, remote_enabled_changed })
    })();
    fs::remove_dir_all(&staging).ok();
    fs::remove_dir_all(&backup).ok();
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("bs-handoff-{name}-{}", super::super::uuid()));
        create_dir(&dir).unwrap();
        dir
    }

    #[test]
    fn pack_and_apply_preserves_host_local_keys_and_blocks_traversal() {
        assert!(valid_bundle_rel("../workspace.json").is_err());
        assert!(valid_bundle_rel("/etc/passwd").is_err());
        assert!(valid_bundle_rel("peers.json").is_err());
        assert!(valid_bundle_rel("chats/../secret").is_err());
        assert!(valid_bundle_rel("chats/a.json").is_ok());

        let src = temp_dir("src");
        let dst = temp_dir("dst");
        let bundle = temp_dir("bundle").join("state.bsw");
        fs::write(
            src.join("workspace.json"),
            r#"{"cwd":"/Users/mac/Project","agents":[{"id":"a1"}],"remoteHost":"100.1.1.1","remotePort":49000,"tailscaleServeUrl":"https://mac.ts.net"}"#,
        )
        .unwrap();
        fs::write(src.join("mail.json"), r#"[{"id":"m1"}]"#).unwrap();
        create_dir(&src.join("chats")).unwrap();
        fs::write(src.join("chats/c1.json"), r#"{"ok":true}"#).unwrap();
        create_dir(&src.join("Organization/Brain/Notes")).unwrap();
        fs::write(src.join("Organization/Brain/Notes/n1.md"), "# Note").unwrap();

        fs::write(
            dst.join("workspace.json"),
            r#"{"cwd":"C:\\Users\\pc\\Project","remoteHost":"0.0.0.0","remotePort":48195,"peerWorkDir":"C:\\BlacksealWork","tailscaleServeUrl":"https://pc.ts.net"}"#,
        )
        .unwrap();
        fs::write(dst.join("remote.json"), r#"{"addr":"100.1.1.1:48195","token":"old"}"#).unwrap();

        let packed = pack_workspace(&src, &bundle).unwrap();
        assert_eq!(packed.files, 4);
        let applied = apply_bundle(&bundle, &dst).unwrap();
        assert_eq!(applied.files, 4);
        assert!(applied.token.starts_with("bsr_"));
        assert_eq!(applied.port, 48195);
        assert!(!dst.join("remote.json").exists());

        let merged = read_json(&dst.join("workspace.json")).unwrap().unwrap();
        assert_eq!(merged.get("cwd").and_then(Value::as_str), Some("C:\\Users\\pc\\Project"));
        assert_eq!(merged.pointer("/agents/0/id").and_then(Value::as_str), Some("a1"));
        assert_eq!(merged.get("remoteHost").and_then(Value::as_str), Some("0.0.0.0"));
        assert_eq!(merged.get("tailscaleServeUrl").and_then(Value::as_str), Some("https://pc.ts.net"));
        assert_eq!(merged.get("peerWorkDir").and_then(Value::as_str), Some("C:\\BlacksealWork"));
        assert_eq!(merged.get("remoteEnabled").and_then(Value::as_bool), Some(true));
        let hashes = merged.get("remoteTokenHashes").and_then(Value::as_array).unwrap();
        assert_eq!(hashes.len(), 1);
        assert_eq!(hashes[0].as_str(), Some(remote::hash_token(&applied.token).as_str()));
        assert_eq!(fs::read_to_string(dst.join("chats/c1.json")).unwrap(), r#"{"ok":true}"#);
        assert_eq!(
            fs::read_to_string(dst.join("Organization/Brain/Notes/n1.md")).unwrap(),
            "# Note"
        );

        let _ = fs::remove_dir_all(&src);
        let _ = fs::remove_dir_all(&dst);
        let _ = fs::remove_dir_all(bundle.parent().unwrap());
    }

    #[test]
    fn apply_bundle_invalid_mail_leaves_live_state_untouched() {
        let src = temp_dir("badmail-src");
        let dst = temp_dir("badmail-dst");
        let bundle = temp_dir("badmail-bundle").join("state.bsw");
        fs::write(src.join("workspace.json"), r#"{"agents":[{"id":"new"}]}"#).unwrap();
        fs::write(src.join("mail.json"), [0xff, 0xfe, 0xfd]).unwrap();
        create_dir(&src.join("chats")).unwrap();
        fs::write(src.join("chats/c-new.json"), r#"{"new":true}"#).unwrap();
        fs::write(dst.join("workspace.json"), r#"{"agents":[{"id":"old"}]}"#).unwrap();
        fs::write(dst.join("mail.json"), r#"[{"id":"old-m"}]"#).unwrap();
        create_dir(&dst.join("chats")).unwrap();
        fs::write(dst.join("chats/c-old.json"), r#"{"old":true}"#).unwrap();
        fs::write(dst.join("remote.json"), r#"{"addr":"1.2.3.4:48195","token":"keep"}"#).unwrap();

        pack_workspace(&src, &bundle).unwrap();
        assert!(apply_bundle(&bundle, &dst).is_err());

        let ws = read_json(&dst.join("workspace.json")).unwrap().unwrap();
        assert_eq!(ws.pointer("/agents/0/id").and_then(Value::as_str), Some("old"));
        assert!(dst.join("chats/c-old.json").is_file());
        assert!(!dst.join("chats/c-new.json").exists());
        assert!(dst.join("remote.json").is_file());

        let _ = fs::remove_dir_all(&src);
        let _ = fs::remove_dir_all(&dst);
        let _ = fs::remove_dir_all(bundle.parent().unwrap());
    }

    #[test]
    fn merge_workspace_remaps_pane_paths_and_reports_remote_enable_change() {
        let dir = temp_dir("panes");
        let existing = dir.join("existing.json");
        let incoming = dir.join("incoming.json");
        fs::write(
            &existing,
            r#"{"cwd":"/local/root","organization":"/local/org","panes":[{"id":"p1","cwd":"/local/p1","worktree":{"path":"/local/wt1"}}]}"#,
        )
        .unwrap();
        let foreign = if cfg!(windows) { "/Users/mac/repo" } else { r"C:\Users\pc\repo" };
        let incoming_json = serde_json::json!({
            "cwd": foreign,
            "organization": foreign,
            "brainRoot": foreign,
            "panes": [
                { "id": "p1", "cwd": foreign, "worktree": { "path": foreign } },
                { "id": "p2", "cwd": foreign, "worktree": { "path": foreign } },
            ]
        });
        fs::write(&incoming, incoming_json.to_string()).unwrap();

        let (body, _, port, remote_host, enabled_changed) =
            merge_workspace_json(&existing, &incoming).unwrap();
        let merged: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(port, 48195);
        assert_eq!(remote_host, "0.0.0.0");
        assert!(enabled_changed);
        assert_eq!(merged.get("cwd").and_then(Value::as_str), Some("/local/root"));
        assert_eq!(merged.get("organization").and_then(Value::as_str), Some("/local/org"));
        assert!(merged.get("brainRoot").is_none());
        assert_eq!(merged.pointer("/panes/0/cwd").and_then(Value::as_str), Some("/local/p1"));
        assert_eq!(merged.pointer("/panes/0/worktree/path").and_then(Value::as_str), Some("/local/wt1"));
        assert_eq!(merged.pointer("/panes/1/cwd").and_then(Value::as_str), Some(""));
        assert!(merged.pointer("/panes/1/worktree").is_none());

        let _ = fs::remove_dir_all(&dir);
    }
}
