//! Creates an explicit proof-only obligation from ordinary, verified source syntax.

use zryna_diagnostics::Diagnostic;
use zryna_ir::control_flow_v1::bounded_contracts::{
    Coverage, Limits,
    return_v1::{self, Claim, Failure, VerifiedReturn},
};
use zryna_source::Span;

use crate::control_flow_v1::{SemanticInput, lower};

pub use zryna_ir::control_flow_v1::bounded_contracts::return_v1::{IntegerSlice, Postcondition};

/// Failure to construct or confirm a proof-only return obligation.
#[derive(Debug)]
pub enum CheckError {
    /// The original compiler diagnostics from ordinary control-flow lowering.
    Compiler(Vec<Diagnostic>),
    /// Internal proof analysis or handoff failed.
    Evidence(Failure),
}

impl From<Failure> for CheckError {
    fn from(failure: Failure) -> Self {
        Self::Evidence(failure)
    }
}

/// Checks an explicitly supplied return predicate for one exact source declaration.
///
/// The supported function body has one return statement and no control flow or
/// calls. Boolean inputs cover their entire domain. An integer result can be computed using
/// inherited wrapping operations on integer literals.
///
/// # Errors
///
/// Returns the legacy compiler diagnostics or a closed failure from the proof-only boundary.
pub fn check_return(
    input: SemanticInput<'_>,
    declaration: Span,
    postcondition: Postcondition,
    limits: Limits,
) -> Result<VerifiedReturn, CheckError> {
    let program = lower(input).map_err(CheckError::Compiler)?;
    let source = source_for(input, declaration)?;
    let claim = Claim::from_source(source, input.entry(), declaration, postcondition)?;
    let reported = claim.analyze(limits);
    Ok(return_v1::verify(program, input.sources(), &claim, reported, limits)?)
}

/// Checks an integer slice on ordinary lowered source without authorizing any emission.
///
/// # Errors
///
/// Reports failed compilation, mismatches, replayed counterexamples and incomplete work.
pub fn check_slice(
    input: SemanticInput<'_>,
    declaration: Span,
    slice: IntegerSlice,
    limits: Limits,
) -> Result<Coverage, CheckError> {
    let program = lower(input).map_err(CheckError::Compiler)?;
    let source = source_for(input, declaration)?;
    let claim = Claim::for_slice(source, input.entry(), declaration, slice)?;
    let reported = claim.analyze(limits);
    Ok(return_v1::verify_coverage(&program, input.sources(), &claim, reported, limits)?)
}

fn source_for(
    input: SemanticInput<'_>,
    declaration: Span,
) -> Result<&zryna_syntax::v3::SourceUnit, Failure> {
    input
        .syntax()
        .files()
        .iter()
        .find(|unit| unit.id() == declaration.file())
        .ok_or(Failure::Mismatch)
}
