use zryna_source::Span;

use super::{BlockIdentity, ValueIdentity, VerifiedFunction, VerifiedValueList, raw};

/// Immutable verified terminator view.
#[derive(Clone, Copy, Debug)]
pub struct VerifiedTerminator<'program> {
    pub(super) function: VerifiedFunction<'program>,
    pub(super) terminator: &'program raw::SpannedTerminator,
}

impl<'program> VerifiedTerminator<'program> {
    /// Returns the authoritative terminator span.
    #[must_use]
    pub const fn span(self) -> Span {
        self.terminator.span
    }
    /// Returns the verified terminator operation.
    #[must_use]
    pub fn kind(self) -> VerifiedTerminatorKind<'program> {
        let _ = self.function;
        match &self.terminator.kind {
            raw::Terminator::Return(value) => {
                VerifiedTerminatorKind::Return(ValueIdentity(value.0))
            }
            raw::Terminator::Jump { target, arguments } => VerifiedTerminatorKind::Jump {
                target: BlockIdentity(target.0),
                arguments: VerifiedValueList(arguments),
            },
            raw::Terminator::Branch {
                condition,
                true_target,
                true_arguments,
                false_target,
                false_arguments,
            } => VerifiedTerminatorKind::Branch {
                condition: ValueIdentity(condition.0),
                true_target: BlockIdentity(true_target.0),
                true_arguments: VerifiedValueList(true_arguments),
                false_target: BlockIdentity(false_target.0),
                false_arguments: VerifiedValueList(false_arguments),
            },
        }
    }
}

/// Verified terminator operation containing only sealed identities.
#[allow(missing_docs)]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum VerifiedTerminatorKind<'program> {
    Return(ValueIdentity),
    Jump {
        target: BlockIdentity,
        arguments: VerifiedValueList<'program>,
    },
    Branch {
        condition: ValueIdentity,
        true_target: BlockIdentity,
        true_arguments: VerifiedValueList<'program>,
        false_target: BlockIdentity,
        false_arguments: VerifiedValueList<'program>,
    },
}
