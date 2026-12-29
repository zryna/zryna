//! Persistent, check-only native compiler sessions below a startup-approved workspace root.

use std::{
    fmt,
    path::Path,
    sync::Arc,
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use zryna_source::{NormalizedSourcePath, SourceFileInput, SourceMap};

mod analysis;
mod graph;
pub mod incremental;
mod service;
pub use service::{CheckClient, CheckService};

/// Maximum concurrent client connections in one workspace service.
pub const MAX_CLIENTS: usize = 8;
/// Maximum open overlays carried by one complete check.
pub const MAX_OVERLAYS: usize = 32;
/// Maximum total UTF-8 overlay bytes in one check.
pub const MAX_OVERLAY_BYTES: usize = 1_048_576;
/// Maximum encoded diagnostics and graph output.
pub const MAX_RESULT_BYTES: usize = 1_048_576;
/// Maximum elapsed time from enqueue to completion.
pub const CHECK_DEADLINE: Duration = Duration::from_secs(30);
const MAX_VERSION: u64 = (1 << 53) - 1;

/// One client-owned complete open buffer and its editor version.
#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct CheckDocument {
    /// Exact workspace-relative source path.
    pub path: String,
    /// Monotonic document version for one open lifetime.
    pub version: u64,
    /// Exact UTF-8 editor contents.
    pub text: String,
}

/// A complete revision of one control-flow-v1 check.
#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct CheckRequest {
    /// Connection-local, positive and strictly increasing revision.
    pub revision: u64,
    /// Exact workspace-relative entry path.
    pub entry: String,
    /// Whole set of this connection's open buffers.
    #[serde(default)]
    pub documents: Vec<CheckDocument>,
}

/// A terminal service failure independent of the source diagnostics.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum CheckError {
    /// Invalid path, duplicate document, oversized input, or invalid version.
    InvalidInput,
    /// A previously admitted revision or document version would be replayed.
    Stale,
    /// The connection or service capacity is exhausted.
    Busy,
    /// The request deadline expired before a result could be returned.
    Timeout,
    /// The workspace or service is unavailable.
    Unavailable,
    /// The normalized result exceeded its accounting budget.
    ResultLimit,
}

impl fmt::Display for CheckError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str(match self {
            Self::InvalidInput => "invalid native check input",
            Self::Stale => "stale native check revision or document version",
            Self::Busy => "native check service is at capacity",
            Self::Timeout => "native check deadline exceeded",
            Self::Unavailable => "native check service is unavailable",
            Self::ResultLimit => "native check result limit exceeded",
        })
    }
}

impl std::error::Error for CheckError {}

/// One source result with a bounded structured diagnostic report and resolved graph.
pub type CheckOutput = Arc<str>;

/// Completes a new native check with an empty cache using the supplied trusted root.
///
/// # Errors
/// Rejects unsafe roots, invalid requests, deadlines and exhausted result budgets.
pub fn check_cold(root: &Path, request: CheckRequest) -> Result<CheckOutput, CheckError> {
    let started = Instant::now();
    let root = crate::WorkspaceSourceRoot::capture(root).map_err(|_| CheckError::Unavailable)?;
    let request = CheckInput::validate(request)?;
    let guard = || {
        if started.elapsed() >= CHECK_DEADLINE { Err(CheckError::Timeout) } else { Ok(()) }
    };
    let result = analysis::check(&root, &request, &guard, |_| None)?;
    guard()?;
    Ok(result.output)
}

type Versions = std::collections::BTreeMap<NormalizedSourcePath, (u64, [u8; 32])>;

struct CheckInput {
    revision: u64,
    entry: NormalizedSourcePath,
    overlays: SourceMap,
    versions: Versions,
}

impl CheckInput {
    fn validate(request: CheckRequest) -> Result<Self, CheckError> {
        use sha2::{Digest as _, Sha256};
        if !(1..=MAX_VERSION).contains(&request.revision) || request.documents.len() > MAX_OVERLAYS
        {
            return Err(CheckError::InvalidInput);
        }
        let entry = check_path(request.entry)?;
        let mut bytes = 0;
        let mut versions = Versions::new();
        let mut files = Vec::with_capacity(request.documents.len());
        for document in request.documents {
            let path = check_path(document.path)?;
            bytes += document.text.len();
            if bytes > MAX_OVERLAY_BYTES || document.version > MAX_VERSION {
                return Err(CheckError::InvalidInput);
            }
            if versions
                .insert(path.clone(), (document.version, Sha256::digest(&document.text).into()))
                .is_some()
            {
                return Err(CheckError::InvalidInput);
            }
            files.push(SourceFileInput { path: path.as_str().to_owned(), text: document.text });
        }
        let overlays = SourceMap::build(files).map_err(|_| CheckError::InvalidInput)?;
        Ok(Self { revision: request.revision, entry, overlays, versions })
    }
}

fn check_path(path: String) -> Result<NormalizedSourcePath, CheckError> {
    if path.len() > 4_096 || !crate::module_closure::has_exact_zry_extension(&path) {
        return Err(CheckError::InvalidInput);
    }
    NormalizedSourcePath::new(path).map_err(|_| CheckError::InvalidInput)
}

#[cfg(test)]
mod tests;
