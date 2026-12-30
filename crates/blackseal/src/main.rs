mod bridge;

use std::{env, path::PathBuf, process::ExitCode};

use blackseal::usage;

fn main() -> ExitCode {
    let mut args = env::args_os().skip(1);
    match args.next().as_deref().and_then(|command| command.to_str()) {
        Some("bridge") => {
            let arg = args.next().map(PathBuf::from);
            let live = env::var_os("BLACKSEAL_TICKET").map(PathBuf::from);
            let ticket = match (arg, live) {
                (_, Some(env_path)) if env_path.exists() => Some(env_path),
                (Some(path), _) => Some(path),
                (None, Some(env_path)) => Some(env_path),
                (None, None) => None,
            };
            bridge::run(ticket.as_deref())
        }
        Some("history") => blackseal::history::run(),
        Some("usage") => usage::run(),
        Some("statusline") => {
            let out = args.next().map(PathBuf::from);
            let chained = args.next().and_then(|command| command.into_string().ok());
            blackseal::limits::run_statusline(out.as_deref(), chained.as_deref());
            ExitCode::SUCCESS
        }
        Some("relay") => match args.next() {
            Some(socket) => blackseal::private::relay(&PathBuf::from(socket)),
            None => ExitCode::from(2),
        },
        Some("bot") => {
            let rest: Vec<String> = args
                .map(|part| part.to_string_lossy().into_owned())
                .collect();
            blackseal::bot_cli::run(rest)
        }
        Some("daemon") => match args.next() {
            Some(data) => blackseal::service::daemon::run(&PathBuf::from(data)),
            None => ExitCode::from(2),
        },
        Some("worker-pair") => {
            let (Some(addr), Some(code), Some(token_file)) =
                (args.next(), args.next(), args.next())
            else {
                eprintln!("Usage: blackseal worker-pair <host:port> <6-digit-code> <token-file>");
                return ExitCode::from(2);
            };
            blackseal::service::worker::pair_cli(
                &addr.to_string_lossy(),
                &code.to_string_lossy(),
                &PathBuf::from(token_file),
            )
        }
        Some("worker") => {
            let (Some(addr), Some(token_file)) = (args.next(), args.next()) else {
                eprintln!("Usage: blackseal worker <host:port> <token-file> [work-dir]");
                return ExitCode::from(2);
            };
            let work_dir = args.next().map(PathBuf::from);
            blackseal::service::worker::run_cli(
                &addr.to_string_lossy(),
                &PathBuf::from(token_file),
                work_dir.as_deref(),
            )
        }
        _ => {
            eprintln!(
                "Usage: blackseal daemon <data> | worker-pair <host:port> <6-digit-code> <token-file> | worker <host:port> <token-file> [work-dir] | bot [options] <cmd> | bridge <ticket> | history | usage | relay <socket> | statusline <file> [command]"
            );
            ExitCode::from(2)
        }
    }
}
