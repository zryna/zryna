//! Exact v5 analysis for the existing worker and the read-only in-process query.
use std::time::Duration;

use zryna_diagnostics::Diagnostic;
use zryna_frontend::{VerifiedFrontendProviderV5, native_lexer, native_parser::v5, syntax_v5};
use zryna_source::SourceMap;

use crate::ModuleClosureError;

#[derive(Clone, Copy)]
pub(super) enum ClosureSyntax<'a> {
    Worker(&'a dyn VerifiedFrontendProviderV5),
    NativeQuery,
}

impl ClosureSyntax<'_> {
    pub(super) fn analysis_work_units(self) -> usize {
        match self {
            Self::Worker(provider) => provider.analysis_work_units(),
            Self::NativeQuery => 1,
        }
    }

    pub(super) fn minimum_timeout(self) -> Duration {
        match self {
            Self::Worker(provider) => provider.minimum_analysis_timeout(),
            Self::NativeQuery => Duration::ZERO,
        }
    }

    pub(super) fn analyze(
        self,
        sources: &SourceMap,
        timeout: Duration,
    ) -> Result<syntax_v5::VerifiedProjectSyntaxV5, ModuleClosureError> {
        match self {
            Self::Worker(provider) => provider
                .analyze_verified_v5_with_timeout(sources, timeout)
                .map_err(ModuleClosureError::Frontend),
            Self::NativeQuery => {
                let lexed = native_lexer::lex(sources)
                    .map_err(|error| super::support::rejected(error.diagnostic().clone()))?;
                let raw = v5::parse_v5_candidate(sources, &lexed)
                    .map_err(|error| super::support::rejected(error.diagnostic().clone()))?;
                syntax_v5::verify_snapshot(raw, sources).map_err(|errors| {
                    ModuleClosureError::Rejected(
                        errors
                            .into_iter()
                            .map(|error| {
                                let message =
                                    "protocol-v5 source or declaration claim failed verification";
                                let guidance = "use source-faithful bounded generic syntax";
                                error.span.map_or_else(
                                    || Diagnostic::error(error.code, None, message, guidance),
                                    |span| {
                                        Diagnostic::error_at(error.code, span, message, guidance)
                                    },
                                )
                            })
                            .collect(),
                    )
                })
            }
        }
    }
}
