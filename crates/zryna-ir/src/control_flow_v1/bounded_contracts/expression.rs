//! Typed, source-neutral inputs for the proposed checked contract model.

/// A unit identity assigned by semantic analysis. Zero is dimensionless.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Unit(pub u16);

impl Unit {
    /// The reserved dimensionless identity.
    pub const ONE: Self = Self(0);
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
/// An exact scalar value and, for `i32`, its nominal unit.
pub enum Value {
    /// The language Boolean value.
    Bool(bool),
    /// The signed integer carrier and unit.
    I32(i32, Unit),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
/// Inclusive endpoints in language value order.
pub enum Range {
    /// The finite Boolean range, ordered false before true.
    Bool {
        /// First admitted value.
        first: bool,
        /// Last admitted value.
        last: bool,
    },
    /// The interval of signed integers with one exact unit.
    I32 {
        /// Lower endpoint.
        first: i32,
        /// Upper endpoint.
        last: i32,
        /// Unit required at both endpoints and throughout the range.
        unit: Unit,
    },
}

impl Range {
    pub(super) fn first(self) -> Value {
        match self {
            Self::Bool { first, .. } => Value::Bool(first),
            Self::I32 { first, unit, .. } => Value::I32(first, unit),
        }
    }

    pub(super) fn accepts(self, value: Value) -> bool {
        match (self, value) {
            (Self::Bool { first, last }, Value::Bool(value)) => {
                (!first || value) && (!value || last)
            }
            (Self::I32 { first, last, unit }, Value::I32(value, actual)) => {
                unit == actual && (first..=last).contains(&value)
            }
            _ => false,
        }
    }

    pub(super) fn next(self, value: Value) -> Option<Value> {
        match (self, value) {
            (Self::Bool { last: true, .. }, Value::Bool(false)) => Some(Value::Bool(true)),
            (Self::I32 { last, unit, .. }, Value::I32(value, _)) if value < last => {
                Some(Value::I32(value + 1, unit))
            }
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug)]
/// Closed unary operation inventory.
pub enum Unary {
    /// Boolean negation.
    Not,
    /// Signed integer negation.
    Neg,
}

#[derive(Clone, Copy, Debug)]
/// Closed binary operation inventory.
pub enum Binary {
    /// Integer addition.
    Add,
    /// Integer subtraction.
    Sub,
    /// Integer multiplication.
    Mul,
    /// Checked integer division toward zero.
    Div,
    /// Exact equality.
    Eq,
    /// Exact inequality.
    Ne,
    /// Signed less than.
    Lt,
    /// Signed less than or equal.
    Le,
    /// Signed greater than.
    Gt,
    /// Signed greater than or equal.
    Ge,
    /// Short-circuit conjunction.
    And,
    /// Short-circuit disjunction.
    Or,
}

/// Borrowed tree edges are visited as occurrences. A shared or cyclic input cannot bypass limits.
#[derive(Clone, Copy)]
pub enum Expr<'a> {
    /// Explicitly typed literal.
    Literal(Value),
    /// Positional snapshot binding.
    Input(u8),
    /// Captured result of the admitted projection.
    Result,
    /// Operation on one operand.
    Unary(Unary, &'a Self),
    /// Operation with ordered operands.
    Binary(Binary, &'a Self, &'a Self),
    /// Signed index against a nonnegative constant length, with no memory access.
    InBounds(&'a Self, i32),
}

/// An explicit finite snapshot domain, ordered entry predicates and one claim.
///
/// A result projection is a restricted, pure scalar expression using wrapping body arithmetic.
/// An absent projection checks the supplied snapshot directly, as for an index or header claim.
pub struct Plan<'a> {
    /// Positional Cartesian domain and exact semantic types.
    pub ranges: &'a [Range],
    /// Entry predicates evaluated in the supplied order.
    pub requires: &'a [&'a Expr<'a>],
    /// Optional supported expression that models an inherited scalar body result.
    pub result: Option<&'a Expr<'a>>,
    /// Exact Boolean claim at the modeled checkpoint.
    pub predicate: &'a Expr<'a>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
/// The expression tree that owns an occurrence.
pub enum Root {
    /// Positional entry predicate.
    Requires(u8),
    /// Inherited result projection.
    Result,
    /// Predicate being checked.
    Predicate,
}

/// Expression occurrence for an authoritative source binding to resolve. In the path bits,
/// zero selects a first/only operand and one selects a second operand. Read most significant
/// used bit first, with the depth giving the number of bits, including leading zeros.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Site {
    /// Owning expression tree.
    pub root: Root,
    /// Number of operand edges from the root.
    pub depth: u8,
    /// Operand selections encoded as bits.
    pub path: u16,
}

impl Site {
    pub(super) const fn root(root: Root) -> Self {
        Self { root, depth: 0, path: 0 }
    }

    pub(super) const fn child(self, right: bool) -> Self {
        Self { root: self.root, depth: self.depth + 1, path: (self.path << 1) | right as u16 }
    }
}
