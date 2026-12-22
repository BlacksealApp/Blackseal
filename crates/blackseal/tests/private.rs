#![cfg(unix)]

use std::{
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    os::unix::net::UnixStream,
    path::{Path, PathBuf},
    sync::mpsc,
    thread,
    time::Duration,
};

use blackseal::{private, process::Env, testing::Folder};
use serde_json::{Value, json};

const WAIT: Duration = Duration::from_secs(10);

fn head(from: &mut BufReader<TcpStream>) -> String {
    let mut head = String::new();
    while !head.ends_with("\r\n\r\n") {
        if from.read_line(&mut head).unwrap_or(0) == 0 {
            break;
        }
    }
    head
}

fn ask(url: &str, extra: &str) -> std::io::Result<BufReader<TcpStream>> {
    let rest = url.trim_start_matches("http://");
    let (host, path) = rest.split_once('/').unwrap_or((rest, ""));
    let mut client = TcpStream::connect(host)?;
    client.set_read_timeout(Some(WAIT))?;
    write!(
        client,
        "POST /{path} HTTP/1.1\r\nHost: {host}\r\nAccept: a\r\nCookie: no\r\n{extra}Content-Length: 2\r\n\r\nhi"
    )?;
    Ok(BufReader::new(client))
}

#[test]
fn forwards_streams_refuses_and_closes() -> std::io::Result<()> {
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let address = listener.local_addr()?;
    let (seen, requests) = mpsc::channel();
    let (ending, endings) = mpsc::channel();
    thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let mut from = BufReader::new(stream);
            let mut got = head(&mut from);
            let mut body = [0; 2];
            if from.read_exact(&mut body).is_err() {
                continue;
            }
            got.push_str(&String::from_utf8_lossy(&body));
            let _ = seen.send(got);
            let mut to = from.get_ref();
            let _ = to.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nSet-Cookie: no\r\nTransfer-Encoding: chunked\r\n\r\n9\r\ndata: 1\n\n\r\n",
            );
            let ended = from.read(&mut body).map_or(true, |read| read == 0);
            let _ = ending.send(ended);
        }
    });
    let folder = Folder::new()?;
    let config =
        json!({"type":"http","url":format!("http://{address}/mcp?k=1"),"headers":{"X-Own":"yes"}});
    let (local, server) = private::protect(
        &config,
        &folder.0,
        &folder.0,
        &Env::new(),
        Path::new("/program"),
    )?;
    let url = local.get("url").and_then(Value::as_str).unwrap_or_default();
    assert!(url.starts_with("http://127.0.0.1:"));

    let mut refused = ask(url, "Origin: http://page\r\n")?;
    assert!(head(&mut refused).starts_with("HTTP/1.1 403"));
    assert!(head(&mut ask(&format!("{url}x"), "")?).starts_with("HTTP/1.1 403"));

    let mut client = ask(url, "")?;
    let reply = head(&mut client).to_ascii_lowercase();
    assert!(reply.starts_with("http/1.1 200"));
    assert!(reply.contains("content-type: text/event-stream"));
    assert!(!reply.contains("set-cookie"));
    let mut event = [0; 14];
    client.read_exact(&mut event)?;
    assert_eq!(&event, b"9\r\ndata: 1\n\n\r\n");
    let got = requests
        .recv_timeout(WAIT)
        .unwrap_or_default()
        .to_ascii_lowercase();
    assert!(got.starts_with("post /mcp?k=1 http/1.1"), "{got}");
    assert!(
        got.contains("accept: a\r\n") && got.contains("x-own: yes"),
        "{got}"
    );
    assert!(
        !got.contains("cookie") && !got.contains("user-agent") && got.ends_with("hi"),
        "{got}"
    );
    drop(client);
    assert_eq!(endings.recv_timeout(WAIT), Ok(true));

    let mut open = ask(url, "")?;
    head(&mut open);
    drop(server);
    assert_eq!(endings.recv_timeout(WAIT), Ok(true));
    Ok(())
}

#[test]
fn relays_a_private_program() -> std::io::Result<()> {
    let folder = Folder(PathBuf::from(format!(
        "/tmp/bsh-relay-{}",
        std::process::id()
    )));
    std::fs::create_dir_all(&folder.0)?;
    let config = json!({"command":"/bin/sh","args":["-c","read line; echo \"$SECRET $line\""],"env":{"SECRET":"s"}});
    let (relay, _server) = private::protect(
        &config,
        &folder.0,
        &folder.0,
        &Env::new(),
        Path::new("/program"),
    )?;
    let socket = relay
        .pointer("/args/1")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let mut client = UnixStream::connect(socket)?;
    client.set_read_timeout(Some(WAIT))?;
    client.write_all(b"hello\n")?;
    let mut answer = String::new();
    client.read_to_string(&mut answer)?;
    assert_eq!(answer, "s hello\n");
    Ok(())
}
