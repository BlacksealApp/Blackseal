mod bridge;

use std::{env, path::PathBuf, process::ExitCode};

fn main() -> ExitCode {
    let mut args = env::args_os().skip(1);
    if args.next().is_some_and(|command| command == "bridge") {
        let ticket = args.next().or_else(|| env::var_os("BLACKSEAL_TICKET"));
        return bridge::run(ticket.map(PathBuf::from).as_deref());
    }
    eprintln!("Usage: blackseal bridge <ticket>");
    ExitCode::from(2)
}
