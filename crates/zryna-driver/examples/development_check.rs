//! Runs a checkout-only native check or routes it over a host's existing private LSP connection.

use std::{
    env,
    io::{self, Write},
    process::ExitCode,
};

use serde_json::Value;
use zryna_driver::diagnostic_sessions::native_checks::{CheckRequest, check_cold};

#[path = "development_check/session.rs"]
mod session;

fn cold(entry: &str) -> Result<Value, String> {
    let root = env::current_dir().map_err(|error| error.to_string())?;
    let request = CheckRequest { revision: 1, entry: entry.to_owned(), documents: Vec::new() };
    let result = check_cold(&root, request).map_err(|error| error.to_string())?;
    serde_json::from_str(&result).map_err(|error| error.to_string())
}

fn run() -> Result<ExitCode, String> {
    const USAGE: &str = "usage: development_check ENTRY [--session REQUEST_ID]";
    let mut args = env::args_os().skip(1);
    let entry = args
        .next()
        .and_then(|value| value.into_string().ok())
        .filter(|value| value.len() <= 4_096)
        .ok_or(USAGE)?;
    let session = match args.next() {
        None => None,
        Some(option) if option == "--session" => {
            let id = args
                .next()
                .and_then(|value| value.to_str()?.parse::<u32>().ok())
                .filter(|&id| id > 0)
                .ok_or(USAGE)?;
            if args.next().is_some() {
                return Err(USAGE.to_owned());
            }
            Some(id)
        }
        Some(_) => return Err(USAGE.to_owned()),
    };

    let checked = if let Some(id) = session {
        match session::check(&entry, id) {
            Ok(checked) => checked,
            Err(session::Failure::Unavailable) => {
                eprintln!("development_check: shared check unavailable; using cold native check");
                cold(&entry)?
            }
            Err(session::Failure::Rejected) => {
                return Err("shared check rejected the request".to_owned());
            }
        }
    } else {
        cold(&entry)?
    };
    let status = if checked["graph"].is_null() { ExitCode::from(1) } else { ExitCode::SUCCESS };
    let mut output: Box<dyn Write> = if session.is_some() {
        Box::new(io::stderr().lock())
    } else {
        Box::new(io::stdout().lock())
    };
    writeln!(output, "{checked}").map_err(|error| error.to_string())?;
    Ok(status)
}

fn main() -> ExitCode {
    run().unwrap_or_else(|error| {
        eprintln!("development_check: {error}");
        ExitCode::from(2)
    })
}
