use super::super::{
    Binary, Coverage, Expr, InvalidPlan, Limits, MAX_INPUTS, Outcome, Plan, Range, Unit, Unknown,
    Value, Witness, check,
};

/// One scalar operand in the verified return slice.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Operand {
    /// Scalar entry parameter by declaration position.
    Input(u8),
    /// Exact dimensionless scalar constant.
    Literal(Value),
}

/// Supported inherited operators in the return slice.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Operation {
    /// Exact scalar equality.
    Equal,
    /// Exact scalar inequality.
    NotEqual,
    /// Wrapping integer addition.
    Add,
    /// Wrapping integer subtraction.
    Subtract,
    /// Wrapping integer multiplication.
    Multiply,
}

impl Operation {
    const fn binary(self) -> Binary {
        match self {
            Self::Equal => Binary::Eq,
            Self::NotEqual => Binary::Ne,
            Self::Add => Binary::Add,
            Self::Subtract => Binary::Sub,
            Self::Multiply => Binary::Mul,
        }
    }
}

impl Operand {
    const fn expression(self) -> Expr<'static> {
        match self {
            Self::Input(index) => Expr::Input(index),
            Self::Literal(value) => Expr::Literal(value),
        }
    }
}

/// One atom or one inherited binary operation over scalar operands.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Projection {
    /// Directly return an entry parameter or scalar literal.
    Atom(Operand),
    /// Evaluate one pure inherited operation before returning.
    Binary(Operation, Operand, Operand),
}

/// Explicit dimensionless predicate, with checked arithmetic in the predicate only.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Postcondition {
    /// The return result must equal an exact Boolean.
    BoolEquals(bool),
    /// The return result must equal an exact signed integer.
    I32Equals(i32),
    /// Adding the first integer to the result must be defined and equal the second.
    CheckedI32AddEquals {
        /// Dimensionless integer addend.
        addend: i32,
        /// Required exact integer sum.
        expected: i32,
    },
}

/// A finite diagnostic domain for integer arguments. It never covers the full ABI.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum IntegerSlice {
    /// Require a nonnegative result for two inputs with 0 <= second <= first <= maximum.
    Nonnegative {
        /// Inclusive maximum of each argument.
        maximum: i32,
    },
    /// Require a returned index to lie within a static length. No memory is accessed.
    Index {
        /// Inclusive lower endpoint for the single argument.
        first: i32,
        /// Inclusive upper endpoint for the single argument.
        last: i32,
        /// Nonnegative length against which the signed result is tested.
        length: i32,
    },
}

#[derive(Clone, Copy)]
pub(super) enum Scope {
    Whole(Postcondition),
    Sample(IntegerSlice),
}

/// Source-side finite checker observation submitted for independent verification.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Analysis {
    /// Complete work counts for the analyzed description.
    Proven(Coverage),
    /// The first failing tuple in deterministic order.
    Counterexample(Witness),
    /// Incomplete analysis under the supplied limits.
    Unknown(Unknown),
    /// The description was ill-typed or otherwise invalid.
    Rejected(InvalidPlan),
}

pub(super) fn analyze(
    arity: usize,
    projection: Projection,
    scope: Scope,
    limits: Limits,
) -> Analysis {
    with_plan(arity, projection, scope, |plan| match check(plan, limits) {
        Outcome::Proven(proof) => Analysis::Proven(proof.coverage()),
        Outcome::Counterexample(witness) => Analysis::Counterexample(witness),
        Outcome::Unknown(reason) => Analysis::Unknown(reason),
        Outcome::Rejected(problem) => Analysis::Rejected(problem),
    })
    .unwrap_or_else(Analysis::Rejected)
}

pub(super) fn with_plan<T>(
    arity: usize,
    projection: Projection,
    scope: Scope,
    use_plan: impl FnOnce(&Plan<'_>) -> T,
) -> Result<T, InvalidPlan> {
    let ranges = [Range::Bool { first: false, last: true }; MAX_INPUTS];
    let ranges = ranges.get(..arity).ok_or(InvalidPlan::TooManyInputs)?;
    let (operation, left, right);
    let result = match projection {
        Projection::Atom(operand) => operand.expression(),
        Projection::Binary(operator, lhs, rhs) => {
            (operation, left, right) = (operator.binary(), lhs.expression(), rhs.expression());
            Expr::Binary(operation, &left, &right)
        }
    };
    let postcondition = match scope {
        Scope::Whole(postcondition) => postcondition,
        Scope::Sample(IntegerSlice::Nonnegative { maximum }) => {
            let inputs = [Range::I32 { first: 0, last: maximum, unit: Unit::ONE }; 2];
            let requires = [&Expr::Binary(Binary::Le, &Expr::Input(1), &Expr::Input(0))];
            let zero = Expr::Literal(Value::I32(0, Unit::ONE));
            let predicate = Expr::Binary(Binary::Ge, &Expr::Result, &zero);
            return Ok(use_plan(&Plan {
                ranges: &inputs,
                requires: &requires,
                result: Some(&result),
                predicate: &predicate,
            }));
        }
        Scope::Sample(IntegerSlice::Index { first, last, length }) => {
            return Ok(use_plan(&Plan {
                ranges: &[Range::I32 { first, last, unit: Unit::ONE }],
                requires: &[],
                result: Some(&result),
                predicate: &Expr::InBounds(&Expr::Result, length),
            }));
        }
    };
    let addend;
    let (observed, expected) = match postcondition {
        Postcondition::BoolEquals(value) => (Expr::Result, Value::Bool(value)),
        Postcondition::I32Equals(value) => (Expr::Result, Value::I32(value, Unit::ONE)),
        Postcondition::CheckedI32AddEquals { addend: amount, expected } => {
            addend = Expr::Literal(Value::I32(amount, Unit::ONE));
            (Expr::Binary(Binary::Add, &Expr::Result, &addend), Value::I32(expected, Unit::ONE))
        }
    };
    let predicate = Expr::Binary(Binary::Eq, &observed, &Expr::Literal(expected));
    Ok(use_plan(&Plan { ranges, requires: &[], result: Some(&result), predicate: &predicate }))
}
