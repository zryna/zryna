//! Read-only control-flow graph for a trusted checkout. No backend or guest execution.

use std::{
    env,
    io::{self, Write},
    path::Path,
    process::ExitCode,
};

use serde::Serialize;
use zryna_diagnostics::Diagnostic;
use zryna_driver::{ModuleClosureError, WorkspaceSourceRoot, capture_native_workspace_sources};
use zryna_source::NormalizedSourcePath;

#[path = "semantic_context/graph.rs"]
mod graph;
#[path = "semantic_context/ownership.rs"]
mod ownership;

#[cfg(test)]
#[path = "semantic_context/profile_tests.rs"]
mod profile_tests;
#[cfg(test)]
#[path = "semantic_context/tests.rs"]
mod tests;

const LIMIT: usize = 65_536;
const FORMAT: &str = "zryna.semantic-context.v1";

#[derive(Debug, Serialize)]
struct Failure {
    error: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    diagnostic: Option<String>,
}

impl Failure {
    fn new(error: &'static str) -> Self {
        Self { error, diagnostic: None }
    }

    fn rejected(errors: &[Diagnostic]) -> Self {
        Self {
            error: "source-rejected",
            diagnostic: errors.first().map(|item| item.code().to_owned()),
        }
    }

    fn source(error: &ModuleClosureError) -> Self {
        Self::rejected(error.diagnostics())
    }
}

#[derive(Clone, Copy)]
enum Profile {
    ControlFlow,
    Ownership,
    Generics,
}

struct Query {
    profile: Profile,
    entry: NormalizedSourcePath,
    focus: Option<(NormalizedSourcePath, String)>,
    revision: Option<String>,
    max_bytes: usize,
}

fn path(text: &str) -> Result<NormalizedSourcePath, Failure> {
    if Path::new(text).extension().is_none_or(|ext| ext != "zry") {
        return Err(Failure::new("invalid-source-path"));
    }
    NormalizedSourcePath::new(text).map_err(|_| Failure::new("invalid-source-path"))
}

fn parse(mut args: impl Iterator<Item = String>) -> Result<Query, Failure> {
    let invalid = || Failure::new("invalid-arguments");
    let entry = path(&args.next().ok_or_else(invalid)?)?;
    let mut profile = None;
    let mut focus = None;
    let mut revision = None;
    let mut budget = None;
    while let Some(option) = args.next() {
        let value = args.next().ok_or_else(invalid)?;
        match option.as_str() {
            "--profile" if profile.is_none() => {
                profile = Some(match value.as_str() {
                    "control-flow-v1" => Profile::ControlFlow,
                    "data-ownership-v1" => Profile::Ownership,
                    "bounded-generics-v1" => Profile::Generics,
                    _ => return Err(Failure::new("unsupported-profile")),
                });
            }
            "--focus" if focus.is_none() => {
                let (module, name) = value.split_once("::").ok_or_else(invalid)?;
                if name.is_empty() || name.contains(':') {
                    return Err(invalid());
                }
                focus = Some((path(module)?, name.to_owned()));
            }
            "--revision" if revision.is_none() => {
                if value.len() != 64
                    || !value.bytes().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
                {
                    return Err(invalid());
                }
                revision = Some(value);
            }
            "--max-bytes" if budget.is_none() => {
                let n = value.parse::<usize>().map_err(|_| invalid())?;
                if !(256..=LIMIT).contains(&n) || n.to_string() != value {
                    return Err(invalid());
                }
                budget = Some(n);
            }
            _ => return Err(invalid()),
        }
    }
    Ok(Query {
        profile: profile.unwrap_or(Profile::ControlFlow),
        entry,
        focus,
        revision,
        max_bytes: budget.unwrap_or(4096),
    })
}

fn query(root: &Path, request: &Query) -> Result<Vec<u8>, Failure> {
    let workspace =
        WorkspaceSourceRoot::capture(root).map_err(|error| Failure::rejected(&[error]))?;
    match request.profile {
        Profile::ControlFlow => control_flow(&workspace, request),
        Profile::Ownership => ownership::query(&workspace, request),
        Profile::Generics => workspace
            .bounded_generic_context(
                request.entry.clone(),
                request.focus.as_ref().map(|(path, name)| (path, name.as_str())),
                request.revision.as_deref(),
                request.max_bytes,
            )
            .map_err(|error| Failure::rejected(error.diagnostics()))?
            .map_err(Failure::new),
    }
}

fn control_flow(workspace: &WorkspaceSourceRoot, request: &Query) -> Result<Vec<u8>, Failure> {
    let snapshot = capture_native_workspace_sources(workspace, request.entry.clone())
        .and_then(zryna_driver::NativeSourceSnapshot::verify_v3)
        .map_err(|error| Failure::source(&error))?;
    let closure = snapshot.closure();
    let revision = graph::digest(closure.graph_sha256());
    check_revision(request, &revision)?;
    let result = graph::project(closure, request, &revision)?;
    let bytes = encode(&result, request.max_bytes)?;
    snapshot.revalidate().map_err(|error| Failure::source(&error))?;
    Ok(bytes)
}

fn check_revision(request: &Query, revision: &str) -> Result<(), Failure> {
    if request.revision.as_deref().is_some_and(|prior| prior != revision) {
        return Err(Failure::new("stale-revision"));
    }
    Ok(())
}

fn encode(result: &impl Serialize, max_bytes: usize) -> Result<Vec<u8>, Failure> {
    // Bound writes, including the newline, without publishing a prefix on failure.
    let mut bytes = vec![0; max_bytes];
    let mut remaining = bytes.as_mut_slice();
    serde_json::to_writer(&mut remaining, result)
        .map_err(|_| Failure::new("response-too-large"))?;
    remaining.write_all(b"\n").map_err(|_| Failure::new("response-too-large"))?;
    let written = max_bytes - remaining.len();
    bytes.truncate(written);
    Ok(bytes)
}

fn run() -> Result<(), Failure> {
    let mut args = Vec::new();
    for arg in env::args_os().skip(1) {
        if args.len() == 9 || arg.len() > 4096 {
            return Err(Failure::new("invalid-arguments"));
        }
        args.push(arg.into_string().map_err(|_| Failure::new("invalid-arguments"))?);
    }
    let request = parse(args.into_iter())?;
    let root = env::current_dir().map_err(|_| Failure::new("workspace-unavailable"))?;
    let output = query(&root, &request)?;
    io::stdout().lock().write_all(&output).map_err(|_| Failure::new("output-failed"))
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(failure) => {
            eprintln!("{}", serde_json::json!(failure));
            ExitCode::from(2)
        }
    }
}
