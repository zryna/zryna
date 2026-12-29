//! Proof-only handoff for one finite scalar return obligation.

use zryna_source::{FileId, SourceMap, Span};
use zryna_syntax::v3::SourceUnit;

use crate::{Type, control_flow_v1::VerifiedProgram};

use super::{Coverage, InvalidPlan, Limits, Replay, Unknown, Witness, replay};

mod plan;
mod projection;
mod source;

pub use plan::{Analysis, IntegerSlice, Postcondition};
use plan::{Operand, Operation, Projection, Scope};

/// Semantic obligation bound to an authenticated scalar source declaration.
pub struct Claim {
    entry: FileId,
    entry_export: Option<Span>,
    declaration: Span,
    declaration_index: usize,
    parameters: Vec<Span>,
    result: Type,
    checkpoint: Span,
    projection: Projection,
    scope: Scope,
}

impl Claim {
    /// Creates an obligation from verified syntax and the independently selected entry file.
    ///
    /// # Errors
    ///
    /// Fails if the function is outside the admitted finite return subset.
    pub fn from_source(
        source: &SourceUnit,
        entry: FileId,
        declaration: Span,
        postcondition: Postcondition,
    ) -> Result<Self, Failure> {
        Self::create(source, entry, declaration, Scope::Whole(postcondition))
    }

    /// Creates a diagnostic-only integer claim for a strictly bounded input domain.
    ///
    /// # Errors
    ///
    /// Rejects unrelated declarations and unsupported parameter or return shapes.
    pub fn for_slice(
        source: &SourceUnit,
        entry: FileId,
        declaration: Span,
        slice: IntegerSlice,
    ) -> Result<Self, Failure> {
        Self::create(source, entry, declaration, Scope::Sample(slice))
    }

    fn create(
        source: &SourceUnit,
        entry: FileId,
        declaration: Span,
        scope: Scope,
    ) -> Result<Self, Failure> {
        let (index, function) = source
            .functions()
            .iter()
            .enumerate()
            .find(|(_, function)| function.span() == declaration)
            .ok_or(Failure::Mismatch)?;
        source::describe(function, entry, index, scope)
    }

    /// Checks the source description over its explicitly declared domain.
    #[must_use]
    pub fn analyze(&self, limits: Limits) -> Analysis {
        plan::analyze(self.parameters.len(), self.projection, self.scope, limits)
    }
}

/// A bounded return description that cannot authorize proof-only emission.
#[derive(Debug, Eq, PartialEq)]
pub enum Failure {
    /// The source or verified function lies outside this finite return subset.
    Unsupported,
    /// Source identity, return projection or submitted evidence disagrees with IR.
    Mismatch,
    /// The predicate failed on a tuple independently replayed against the verified body.
    Counterexample(Witness),
    /// Work limits prevented a complete proof or counterexample replay.
    Unresolved(Unknown),
    /// The submitted expression was ill-typed or otherwise invalid.
    InvalidPlan(InvalidPlan),
}

/// Exact legacy program paired with successfully rechecked, complete return evidence.
///
/// The seal is only obtainable through [verify]. The inherited program retains its original
/// ABI, body operations and observable behavior.
pub struct VerifiedReturn {
    program: VerifiedProgram,
    declaration: Span,
    checkpoint: Span,
    postcondition: Postcondition,
    limits: Limits,
    coverage: Coverage,
}

impl VerifiedReturn {
    /// Borrows the exact verified program associated with the return proof.
    #[must_use]
    pub const fn program(&self) -> &VerifiedProgram {
        &self.program
    }

    /// Returns the proved function's source declaration.
    #[must_use]
    pub const fn declaration(&self) -> Span {
        self.declaration
    }

    /// Returns the exact normal return checkpoint checked.
    #[must_use]
    pub const fn checkpoint(&self) -> Span {
        self.checkpoint
    }

    /// Returns the reviewed predicate over the actual return value.
    #[must_use]
    pub const fn postcondition(&self) -> Postcondition {
        self.postcondition
    }

    /// Returns the limits used to confirm the evidence.
    #[must_use]
    pub const fn limits(&self) -> Limits {
        self.limits
    }

    /// Returns independently confirmed finite-domain counts.
    #[must_use]
    pub const fn coverage(&self) -> Coverage {
        self.coverage
    }
}

/// Independently reconstructs the projection from verified SSA and rechecks the evidence.
///
/// # Errors
///
/// Returns a closed failure for stale source, unsupported body shape, mismatched evidence,
/// malformed predicates, independently replayed counterexamples or exhausted work limits.
pub fn verify(
    program: VerifiedProgram,
    sources: &SourceMap,
    claim: &Claim,
    reported: Analysis,
    limits: Limits,
) -> Result<VerifiedReturn, Failure> {
    let Scope::Whole(postcondition) = claim.scope else {
        return Err(Failure::Unsupported);
    };
    let coverage = verify_coverage(&program, sources, claim, reported, limits)?;
    Ok(VerifiedReturn {
        program,
        declaration: claim.declaration,
        checkpoint: claim.checkpoint,
        postcondition,
        limits,
        coverage,
    })
}

/// Rechecks the declared domain without granting permission to emit a checked program.
///
/// # Errors
///
/// Rejects any mismatch, replayed failure, invalid predicate or incomplete enumeration.
pub fn verify_coverage(
    program: &VerifiedProgram,
    sources: &SourceMap,
    claim: &Claim,
    reported: Analysis,
    limits: Limits,
) -> Result<Coverage, Failure> {
    let actual = projection::derive(program, sources, claim)?;
    if actual != claim.projection {
        return Err(Failure::Mismatch);
    }

    let coverage = match plan::analyze(claim.parameters.len(), actual, claim.scope, limits) {
        Analysis::Unknown(reason) => return Err(Failure::Unresolved(reason)),
        Analysis::Rejected(problem) => return Err(Failure::InvalidPlan(problem)),
        observed if observed != reported => return Err(Failure::Mismatch),
        Analysis::Counterexample(witness) => {
            let result = plan::with_plan(claim.parameters.len(), actual, claim.scope, |plan| {
                replay(plan, witness.arguments(), witness.failure, limits)
            });
            return Err(match result {
                Ok(Replay::Confirmed) => Failure::Counterexample(witness),
                Ok(Replay::Unknown(reason)) => Failure::Unresolved(reason),
                Ok(Replay::Rejected(problem)) | Err(problem) => Failure::InvalidPlan(problem),
                Ok(Replay::Mismatch) => Failure::Mismatch,
            });
        }
        Analysis::Proven(coverage) => coverage,
    };

    Ok(coverage)
}
