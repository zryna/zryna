use std::fmt;

use zryna_diagnostics::{Diagnostic, protocol_v2};

/// Admission failures that cannot be represented as a correlated query response.
#[derive(Debug)]
pub enum DiagnosticSessionError {
    /// The process-local session identity space was exhausted.
    SessionIdentityExhausted,
    /// The exact JavaScript-safe revision space was exhausted.
    RevisionExhausted,
    /// The retained revision alone exceeds the 64 MiB cache charge.
    SessionCacheExhausted,
    /// Structured diagnostic v2 rejected producer input or source authority.
    Diagnostics(protocol_v2::ProtocolError),
    /// Semantic analysis rejected the source before query facts could be retained.
    Semantics(Vec<Diagnostic>),
    /// Semantic inputs were not issued from the retained source authority.
    SemanticAuthority,
    /// A previously verified source map could not be enumerated consistently.
    SourceInvariant,
}

impl fmt::Display for DiagnosticSessionError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::SessionIdentityExhausted => "diagnostic session identity space is exhausted",
            Self::RevisionExhausted => "diagnostic session revision space is exhausted",
            Self::SessionCacheExhausted => "diagnostic session cache limit exceeded",
            Self::Diagnostics(_) => "structured diagnostics rejected the retained source",
            Self::Semantics(_) => "semantic analysis rejected the retained source",
            Self::SemanticAuthority => "semantic inputs are not bound to the retained source",
            Self::SourceInvariant => "retained source map could not be enumerated",
        })
    }
}

impl std::error::Error for DiagnosticSessionError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Diagnostics(error) => Some(error),
            _ => None,
        }
    }
}
