//! Reports cold and opt-in incremental checks over a bounded stream of workspace revisions.

use std::{
    env,
    io::{self, BufRead, Read, Write},
    path::Path,
    process::ExitCode,
    time::Instant,
};

use serde::Deserialize;
use serde_json::{Value, json};
use zryna_driver::diagnostic_sessions::native_checks::{
    CheckDocument, CheckError, CheckRequest, MAX_OVERLAY_BYTES,
    incremental::{IncrementalError, IncrementalResult, IncrementalSession, PROFILE, TARGET},
};

const MAX_LINE_BYTES: u64 = (MAX_OVERLAY_BYTES as u64) * 7;

#[cfg(test)]
#[path = "incremental_check/tests.rs"]
mod tests;

#[derive(Clone, Copy)]
enum Mode {
    Cold,
    Warm,
    Compare,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    revision: u64,
    entry: String,
    #[serde(default)]
    documents: Vec<CheckDocument>,
    profile: Option<String>,
    target: Option<String>,
}

impl Request {
    fn check(self, session: &mut IncrementalSession, warm: bool) -> Sample {
        let started = Instant::now();
        let outcome = session.check(
            CheckRequest { revision: self.revision, entry: self.entry, documents: self.documents },
            self.profile.as_deref().unwrap_or(PROFILE),
            self.target.as_deref().unwrap_or(TARGET),
            warm,
        );
        Sample { outcome, elapsed_us: started.elapsed().as_micros() }
    }
}

struct Sample {
    outcome: Result<IncrementalResult, IncrementalError>,
    elapsed_us: u128,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Comparison {
    Matched,
    Different,
    SourceChanged,
    SourceUnconfirmed,
}

impl Comparison {
    const fn status(self) -> &'static str {
        match self {
            Self::Matched => "matched",
            Self::Different => "different",
            Self::SourceChanged => "source-changed",
            Self::SourceUnconfirmed => "source-unconfirmed",
        }
    }

    const fn matched(self) -> Option<bool> {
        match self {
            Self::Matched => Some(true),
            Self::Different => Some(false),
            Self::SourceChanged | Self::SourceUnconfirmed => None,
        }
    }
}

fn input_rejection(error: IncrementalError) -> bool {
    matches!(
        error,
        IncrementalError::UnsupportedProfile
            | IncrementalError::UnsupportedTarget
            | IncrementalError::Check(CheckError::InvalidInput | CheckError::Stale)
    )
}

impl Sample {
    fn compare(&self, other: &Self) -> Comparison {
        let same = match (&self.outcome, &other.outcome) {
            (Ok(left), Ok(right)) => match (&left.source_revision, &right.source_revision) {
                (Some(left_revision), Some(right_revision)) if left_revision == right_revision => {
                    left.result == right.result
                        && left.ir_sha256 == right.ir_sha256
                        && left.public_signatures == right.public_signatures
                }
                (Some(_), Some(_)) => return Comparison::SourceChanged,
                _ => return Comparison::SourceUnconfirmed,
            },
            (Err(left), Err(right)) if input_rejection(*left) && input_rejection(*right) => {
                left == right
            }
            _ => return Comparison::SourceUnconfirmed,
        };
        if same { Comparison::Matched } else { Comparison::Different }
    }

    fn evidence(&self, revision: u64) -> Result<Value, serde_json::Error> {
        let value = match &self.outcome {
            Ok(success) => {
                let result: Value = serde_json::from_str(&success.result)?;
                json!({
                    "revision": revision, "elapsed_us": self.elapsed_us,
                    "result": result, "source_revision": success.source_revision, "impact": success.impact,
                    "public_signatures": success.public_signatures, "ir_sha256": success.ir_sha256,
                    "retained_bytes": success.retained_bytes
                })
            }
            Err(error) => json!({
                "revision": revision, "elapsed_us": self.elapsed_us, "error": error.to_string()
            }),
        };
        Ok(value)
    }
}

fn run(
    root: &Path,
    mode: Mode,
    mut input: impl BufRead,
    mut output: impl Write,
) -> Result<bool, String> {
    let mut session = IncrementalSession::start(root).map_err(|error| error.to_string())?;
    let mut baseline = if matches!(mode, Mode::Compare) {
        Some(IncrementalSession::start(root).map_err(|error| error.to_string())?)
    } else {
        None
    };
    let mut all_match = true;
    let mut line = Vec::new();
    loop {
        line.clear();
        let count = (&mut input)
            .take(MAX_LINE_BYTES + 1)
            .read_until(b'\n', &mut line)
            .map_err(|error| error.to_string())?;
        if count == 0 {
            break;
        }
        if count as u64 > MAX_LINE_BYTES {
            return Err("incremental request exceeds the encoded byte limit".to_owned());
        }
        let request: Request = serde_json::from_slice(&line).map_err(|error| error.to_string())?;
        let revision = request.revision;
        let sample = request.check(&mut session, !matches!(mode, Mode::Cold));
        let mut response = sample.evidence(revision).map_err(|error| error.to_string())?;
        if let Some(baseline) = baseline.as_mut() {
            let request: Request =
                serde_json::from_slice(&line).map_err(|error| error.to_string())?;
            let cold = request.check(baseline, false);
            let comparison = sample.compare(&cold);
            let reused = sample.outcome.as_ref().is_ok_and(|value| !value.impact.reused.is_empty());
            all_match &= comparison == Comparison::Matched;
            response["comparison"] = json!({
                "cold_elapsed_us": cold.elapsed_us,
                "cold_source_revision": cold.outcome.as_ref().ok().and_then(|value| value.source_revision.as_deref()),
                "status": comparison.status(),
                "matched": comparison.matched(),
                "incorrect_reuse": comparison == Comparison::Different && reused
            });
        }
        writeln!(output, "{response}")
            .and_then(|()| output.flush())
            .map_err(|error| error.to_string())?;
    }
    Ok(all_match)
}

fn main() -> ExitCode {
    let mut args = env::args_os().skip(1);
    let mode = match args.next().as_deref().and_then(std::ffi::OsStr::to_str) {
        Some("--cold") => Some(Mode::Cold),
        Some("--warm") => Some(Mode::Warm),
        Some("--compare") => Some(Mode::Compare),
        _ => None,
    };
    let Some(mode) = mode.filter(|_| args.next().is_none()) else {
        eprintln!("usage: incremental_check --cold|--warm|--compare");
        return ExitCode::from(2);
    };
    let result = env::current_dir()
        .map_err(|error| error.to_string())
        .and_then(|root| run(&root, mode, io::stdin().lock(), io::stdout().lock()));
    match result {
        Ok(true) => ExitCode::SUCCESS,
        Ok(false) => ExitCode::from(1),
        Err(error) => {
            eprintln!("incremental_check: {error}");
            ExitCode::from(2)
        }
    }
}
