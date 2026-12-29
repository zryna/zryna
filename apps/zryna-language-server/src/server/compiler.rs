use std::{fmt::Display, time::Duration};

use zryna_driver::{
    WorkspaceSourceRoot,
    diagnostic_sessions::{
        DiagnosticRevision, DiagnosticSession, ToolingCompiler, ToolingCompilerError,
    },
};
use zryna_source::{NormalizedSourcePath, SourceMap};

/// Compiler boundary used by the transport to admit one immutable source revision.
pub trait RevisionCompiler {
    /// Stable configuration or admission failure.
    type Error: Display;

    /// Analyzes and admits the exact source map into the driver-owned session.
    ///
    /// # Errors
    ///
    /// Returns the compiler boundary's stable configuration or admission failure.
    fn admit(
        &mut self,
        session: &mut DiagnosticSession,
        sources: SourceMap,
    ) -> Result<DiagnosticRevision, Self::Error>;

    /// Analyzes the explicit public M2 profile for one normalized entrypoint.
    ///
    /// # Errors
    ///
    /// Returns the compiler boundary's stable configuration or admission failure.
    fn admit_control_flow(
        &mut self,
        session: &mut DiagnosticSession,
        sources: SourceMap,
        entrypoint: &NormalizedSourcePath,
    ) -> Result<DiagnosticRevision, Self::Error>;

    /// Admits M3 with exact open buffers and authenticated saved imports below one root.
    ///
    /// # Errors
    /// Returns stable source, provider, semantic or session rejection.
    fn admit_data_ownership_workspace(
        &mut self,
        session: &mut DiagnosticSession,
        root: &WorkspaceSourceRoot,
        overlays: SourceMap,
        entrypoint: &NormalizedSourcePath,
    ) -> Result<DiagnosticRevision, Self::Error> {
        let _ = root;
        self.admit_control_flow(session, overlays, entrypoint)
    }

    /// Rechecks saved dependency authority immediately before formatting edits.
    fn revalidate_data_ownership_workspace(
        &self,
        _root: &WorkspaceSourceRoot,
        _overlays: &SourceMap,
        _entrypoint: &NormalizedSourcePath,
        _admitted: &SourceMap,
        _budget: Duration,
    ) -> bool {
        true
    }
}

impl RevisionCompiler for ToolingCompiler {
    type Error = ToolingCompilerError;

    fn admit(
        &mut self,
        session: &mut DiagnosticSession,
        sources: SourceMap,
    ) -> Result<DiagnosticRevision, Self::Error> {
        ToolingCompiler::admit(self, session, sources)
    }

    fn admit_control_flow(
        &mut self,
        session: &mut DiagnosticSession,
        sources: SourceMap,
        entrypoint: &NormalizedSourcePath,
    ) -> Result<DiagnosticRevision, Self::Error> {
        ToolingCompiler::admit_control_flow(self, session, sources, entrypoint)
    }

    fn admit_data_ownership_workspace(
        &mut self,
        session: &mut DiagnosticSession,
        root: &WorkspaceSourceRoot,
        overlays: SourceMap,
        entrypoint: &NormalizedSourcePath,
    ) -> Result<DiagnosticRevision, Self::Error> {
        ToolingCompiler::admit_data_ownership_workspace(self, session, root, &overlays, entrypoint)
    }

    fn revalidate_data_ownership_workspace(
        &self,
        root: &WorkspaceSourceRoot,
        overlays: &SourceMap,
        entrypoint: &NormalizedSourcePath,
        admitted: &SourceMap,
        budget: Duration,
    ) -> bool {
        ToolingCompiler::revalidate_data_ownership_workspace(
            self, root, overlays, entrypoint, admitted, budget,
        )
    }
}
