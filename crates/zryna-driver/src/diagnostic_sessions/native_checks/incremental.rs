//! Opt-in incremental checker for source checkouts. Existing native sessions stay cold after edits.

use std::{fmt, path::Path, time::Instant};

use serde::Serialize;
use sha2::{Digest as _, Sha256};
use zryna_frontend::native_worker::{NATIVE_PROVIDER, NATIVE_PROVIDER_VERSION};
use zryna_ir::{
    Type,
    control_flow_v1::{VerifiedModule, raw::FunctionId},
};
use zryna_semantics::control_flow_v1::{
    BodyCache, RecheckStats, SemanticInput, SemanticResult, lower_incremental,
};

use crate::{VerifiedModuleClosure, WorkspaceSourceRoot};

use super::{
    CHECK_DEADLINE, CheckError, CheckInput, CheckOutput, CheckRequest, Versions, analysis, graph,
};

/// The version of the native profile admitted for incremental rechecking.
pub const PROFILE: &str = "control-flow-v1";
/// Recheck target identity. This route grants no artifact or execution authority.
pub const TARGET: &str = "check";

/// A rejected incremental request or unavailable compiler check.
#[derive(Debug, Clone, Copy, Eq, PartialEq)]
pub enum IncrementalError {
    /// The selected semantics profile is outside the experiment.
    UnsupportedProfile,
    /// The requested target is outside the check-only experiment.
    UnsupportedTarget,
    /// The existing check input or service boundary rejected the operation.
    Check(CheckError),
}

impl fmt::Display for IncrementalError {
    fn fmt(&self, writer: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnsupportedProfile => writer.write_str("unsupported incremental check profile"),
            Self::UnsupportedTarget => writer.write_str("unsupported incremental check target"),
            Self::Check(error) => error.fmt(writer),
        }
    }
}

impl std::error::Error for IncrementalError {}

impl From<CheckError> for IncrementalError {
    fn from(error: CheckError) -> Self {
        Self::Check(error)
    }
}

/// One verified scalar export's signature.
#[derive(Debug, Eq, PartialEq, Serialize)]
pub struct PublicSignature {
    /// Exact logical export name.
    pub name: String,
    /// Ordered parameter types from the verified function view.
    pub parameters: Vec<Type>,
    /// Verified return type.
    pub result: Type,
}

/// Semantic function identities actually rechecked or reused.
#[derive(Default, Debug, Eq, PartialEq, Serialize)]
pub struct Impact {
    /// Identities whose lowering ran.
    pub rechecked: Vec<FunctionId>,
    /// Identities whose verified prior lowering was reusable.
    pub reused: Vec<FunctionId>,
    /// Integrity or span-rebinding misses in eligible cache records.
    pub invalid_cache_records: usize,
}

/// Current normalized result plus evidence from the incremental checker.
pub struct IncrementalResult {
    /// The unchanged normalized native check body.
    pub result: CheckOutput,
    /// Authenticated identity of the exact captured source closure, when available.
    pub source_revision: Option<String>,
    /// Exact public signatures from accepted IR, in declaration order.
    pub public_signatures: Vec<PublicSignature>,
    /// Canonical fingerprint of accepted full IR. Rejected source has no IR.
    pub ir_sha256: Option<String>,
    /// The actual recorded body work.
    pub impact: Impact,
    /// Charged bytes retained by the current cache.
    pub retained_bytes: usize,
}

#[derive(Default)]
struct Evidence {
    signatures: Vec<PublicSignature>,
    ir_sha256: Option<String>,
    stats: RecheckStats,
    next: BodyCache,
}

/// One explicit client below a trusted workspace root, with no service or release integration.
pub struct IncrementalSession {
    root: WorkspaceSourceRoot,
    context: [u8; 32],
    cache: BodyCache,
    revision: u64,
    versions: Versions,
}

impl IncrementalSession {
    /// Captures the workspace for an opt-in experiment.
    ///
    /// # Errors
    /// Rejects a root that cannot be held safely by the existing workspace source authority.
    pub fn start(root: &Path) -> Result<Self, IncrementalError> {
        let root = WorkspaceSourceRoot::capture(root).map_err(|_| CheckError::Unavailable)?;
        let mut context = Sha256::new_with_prefix(b"ZRYNA-NATIVE-INCREMENTAL-CHECK\0");
        for part in [
            PROFILE,
            TARGET,
            NATIVE_PROVIDER,
            NATIVE_PROVIDER_VERSION,
            env!("CARGO_PKG_VERSION"),
            std::env::consts::OS,
            std::env::consts::ARCH,
        ] {
            context.update((part.len() as u64).to_le_bytes());
            context.update(part.as_bytes());
        }
        Ok(Self {
            root,
            context: context.finalize().into(),
            cache: BodyCache::default(),
            revision: 0,
            versions: Versions::new(),
        })
    }

    /// Runs one complete revision, optionally reusing successfully lowered function bodies.
    ///
    /// # Errors
    /// Rejects unsupported profiles or targets, invalid or stale revisions, unsafe source changes,
    /// deadlines and exhaustion of the native result budget.
    pub fn check(
        &mut self,
        request: CheckRequest,
        profile: &str,
        target: &str,
        warm: bool,
    ) -> Result<IncrementalResult, IncrementalError> {
        let started = Instant::now();
        let input = CheckInput::validate(request)?;
        if input.revision <= self.revision
            || input.versions.iter().any(|(path, (version, hash))| {
                self.versions.get(path).is_some_and(|(before, bytes)| {
                    version < before || (version == before && hash != bytes)
                })
            })
        {
            return Err(CheckError::Stale.into());
        }
        self.revision = input.revision;
        self.versions.clone_from(&input.versions);
        let previous = std::mem::take(&mut self.cache);
        if profile != PROFILE {
            return Err(IncrementalError::UnsupportedProfile);
        }
        if target != TARGET {
            return Err(IncrementalError::UnsupportedTarget);
        }
        let guard = || {
            if started.elapsed() >= CHECK_DEADLINE { Err(CheckError::Timeout) } else { Ok(()) }
        };
        let (checked, evidence) = analysis::check_with(
            &self.root,
            &input,
            &guard,
            |_| None,
            |closure| lower(closure, warm.then_some(&previous), self.context),
        )?;
        guard()?;
        self.cache = evidence.next;
        Ok(IncrementalResult {
            result: checked.output,
            source_revision: checked.source_revision.as_ref().map(graph::digest),
            public_signatures: evidence.signatures,
            ir_sha256: evidence.ir_sha256,
            impact: Impact {
                rechecked: evidence.stats.rechecked,
                reused: evidence.stats.reused,
                invalid_cache_records: evidence.stats.invalid_cache_records,
            },
            retained_bytes: self.cache.retained_bytes(),
        })
    }
}

fn lower(
    closure: &VerifiedModuleClosure,
    previous: Option<&BodyCache>,
    context: [u8; 32],
) -> (SemanticResult, Evidence) {
    let sources = closure.sources();
    let input = sources
        .file_id(closure.entrypoint())
        .and_then(|entry| SemanticInput::try_new(closure.syntax(), sources, entry));
    let Some(input) = input else {
        return (closure.lower_control_flow_v1(), Evidence::default());
    };
    let checked = lower_incremental(input, previous, context);
    let signatures = checked
        .program
        .as_ref()
        .map(|program| {
            program
                .modules()
                .flat_map(VerifiedModule::functions)
                .filter_map(|function| {
                    Some(PublicSignature {
                        name: function.public_export()?.logical_name().as_str().to_owned(),
                        parameters: function.parameters().map(|(_, ty, _)| ty).collect(),
                        result: function.result(),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let evidence = Evidence {
        signatures,
        ir_sha256: checked.program_digest.as_ref().map(graph::digest),
        stats: checked.stats,
        next: checked.cache,
    };
    (checked.program, evidence)
}

#[cfg(test)]
mod tests;
