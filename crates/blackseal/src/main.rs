mod bridge;
mod history;
mod logs;
mod text;
mod usage;

use std::{env, path::PathBuf, process::ExitCode};

fn main() -> ExitCode {
    let mut args = env::args_os().skip(1);
    match args.next().as_deref().and_then(|command| command.to_str()) {
        Some("bridge") => {
            let ticket = args.next().or_else(|| env::var_os("BLACKSEAL_TICKET"));
            bridge::run(ticket.map(PathBuf::from).as_deref())
        }
        Some("history") => history::run(),
        Some("usage") => usage::run(),
        _ => {
            eprintln!("Usage: blackseal bridge <ticket> | history | usage");
            ExitCode::from(2)
        }
    }
}
