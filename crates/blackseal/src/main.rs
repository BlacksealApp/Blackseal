mod bridge;

use std::{env, path::PathBuf, process::ExitCode};

use blackseal::usage;

fn main() -> ExitCode {
    let mut args = env::args_os().skip(1);
    match args.next().as_deref().and_then(|command| command.to_str()) {
        Some("bridge") => {
            let ticket = args.next().or_else(|| env::var_os("BLACKSEAL_TICKET"));
            bridge::run(ticket.map(PathBuf::from).as_deref())
        }
        Some("history") => blackseal::history::run(),
        Some("usage") => usage::run(),
        #[cfg(unix)]
        Some("statusline") => {
            let out = args.next().map(PathBuf::from);
            let chained = args.next().and_then(|command| command.into_string().ok());
            blackseal::limits::run_statusline(out.as_deref(), chained.as_deref());
            ExitCode::SUCCESS
        }
        #[cfg(unix)]
        Some("relay") => match args.next() {
            Some(socket) => blackseal::private::relay(&PathBuf::from(socket)),
            None => ExitCode::from(2),
        },
        #[cfg(unix)]
        Some("daemon") => match args.next() {
            Some(data) => blackseal::service::daemon::run(&PathBuf::from(data)),
            None => ExitCode::from(2),
        },
        _ => {
            eprintln!(
                "Usage: blackseal daemon <data> | bridge <ticket> | history | usage | relay <socket> | statusline <file> [command]"
            );
            ExitCode::from(2)
        }
    }
}
