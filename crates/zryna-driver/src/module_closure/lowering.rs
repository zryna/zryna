//! Ordinary and opt-in proof-gated lowering of an authenticated module closure.

use zryna_diagnostics::Diagnostic;
use zryna_ir::control_flow_v1::bounded_contracts::{Limits, return_v1::VerifiedReturn};
use zryna_semantics::control_flow_v1::{
    SemanticInput,
    bounded_contracts::{CheckError, Postcondition, check_return},
};
use zryna_source::Span;

use super::{VerifiedModuleClosure, module_diagnostic};

impl VerifiedModuleClosure {
    /// Runs the isolated straight-line M2 semantic boundary over this exact final closure.
    ///
    /// This does not enable a public compiler profile or backend. Success returns only mandatory
    /// `ControlFlowV1` verifier authority; raw semantic IR is never exposed.
    ///
    /// # Errors
    ///
    /// Returns deterministic semantic or IR diagnostics. A closure/input mismatch is reported as
    /// a driver invariant failure rather than falling back to a discovery snapshot.
    pub fn lower_control_flow_v1(
        &self,
    ) -> Result<zryna_ir::control_flow_v1::VerifiedProgram, Vec<Diagnostic>> {
        zryna_semantics::control_flow_v1::lower(self.semantic_input()?)
    }

    fn semantic_input(&self) -> Result<SemanticInput<'_>, Vec<Diagnostic>> {
        let Some(entry) = self.sources.file_id(&self.entrypoint) else {
            return Err(vec![module_diagnostic(
                "ZRYNA-D3202",
                Some(&self.entrypoint),
                "authenticated module closure lost its selected entry authority",
                "report this compiler invariant failure with the smallest reproducible workspace",
            )]);
        };
        let Some(input) = SemanticInput::try_new(&self.syntax, &self.sources, entry) else {
            return Err(vec![module_diagnostic(
                "ZRYNA-D3202",
                Some(&self.entrypoint),
                "authenticated module closure cannot enter the exact M2 semantic boundary",
                "report this compiler invariant failure with the smallest reproducible workspace",
            )]);
        };
        Ok(input)
    }

    /// Verifies an explicit finite postcondition for one exact return declaration.
    ///
    /// An ordinary closure cannot emit through the checked interface without a proof.
    ///
    /// ```compile_fail
    /// fn unchecked(closure: &zryna_driver::VerifiedModuleClosure) {
    ///     let _ = closure.javascript();
    /// }
    /// ```
    ///
    /// # Errors
    ///
    /// Rejects stale spans, unsupported bodies, failed predicates and incomplete evidence.
    pub fn check_bounded_return(
        &self,
        declaration: Span,
        postcondition: Postcondition,
        limits: Limits,
    ) -> Result<CheckedReturn, CheckError> {
        let input = self.semantic_input().map_err(CheckError::Compiler)?;
        check_return(input, declaration, postcondition, limits).map(CheckedReturn)
    }
}

/// Opt-in emission from the immutable program paired with a checked return.
///
/// Only the selected declaration carries the stated postcondition. All other functions
/// retain their ordinary semantics. No runtime guard is removed or inserted.
pub struct CheckedReturn(VerifiedReturn);

impl CheckedReturn {
    /// Returns the independently verified evidence for this declaration.
    #[must_use]
    pub const fn evidence(&self) -> &VerifiedReturn {
        &self.0
    }

    /// Emits the ordinary JavaScript module for the sealed program.
    ///
    /// # Errors
    ///
    /// Preserves JavaScript emission errors.
    pub fn javascript(&self) -> Result<zryna_backend_javascript::JavaScriptArtifact, Diagnostic> {
        zryna_backend_javascript::emit_control_flow(self.0.program())
    }

    /// Emits the ordinary validated core WebAssembly module for the sealed program.
    ///
    /// # Errors
    ///
    /// Preserves WebAssembly validation and emission errors.
    pub fn webassembly(
        &self,
    ) -> Result<zryna_backend_webassembly::ValidatedWebAssemblyArtifact, Diagnostic> {
        zryna_backend_webassembly::emit_control_flow(self.0.program())
    }

    /// Lowers and verifies the sealed program before emitting a Linux x86-64 object.
    ///
    /// # Errors
    ///
    /// Preserves all native MIR verification and object emission errors.
    pub fn native_object(
        &self,
        target: zryna_backend_native::LinuxX8664ObjectTarget,
    ) -> Result<
        zryna_backend_native::control_flow_v1::ValidatedControlFlowNativeObjectArtifact,
        Vec<Diagnostic>,
    > {
        let mir = zryna_native_mir::control_flow_v1::lower(self.0.program())?;
        zryna_backend_native::control_flow_v1::emit_object(&mir, target)
            .map_err(|error| vec![error])
    }
}
