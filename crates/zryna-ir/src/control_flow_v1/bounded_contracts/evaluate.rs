use super::{Binary, Budget, Expr, Failure, FailureKind, Plan, Root, Site, Unary, Unknown, Value};

pub(super) enum Row {
    Excluded,
    Holds,
    Fails(Failure),
}

enum EvaluationError {
    Failure(Failure),
    Unknown(Unknown),
}

impl From<Unknown> for EvaluationError {
    fn from(value: Unknown) -> Self {
        Self::Unknown(value)
    }
}

pub(super) fn evaluate_row(
    plan: &Plan<'_>,
    input: &[Value],
    budget: &mut Budget,
) -> Result<Row, Unknown> {
    budget.step()?;
    let mut context = Context { input, result: None, budget };
    for (index, requires) in (0u8..).zip(plan.requires) {
        match context.value(requires, Site::root(Root::Requires(index))) {
            Ok(Value::Bool(true)) => {}
            Ok(Value::Bool(false)) | Err(EvaluationError::Failure(_)) => return Ok(Row::Excluded),
            Err(EvaluationError::Unknown(reason)) => return Err(reason),
            Ok(Value::I32(..)) => unreachable!("validated Boolean predicate"),
        }
    }
    if let Some(projection) = plan.result {
        context.result = match context.value(projection, Site::root(Root::Result)) {
            Ok(value) => Some(value),
            Err(EvaluationError::Unknown(reason)) => return Err(reason),
            Err(EvaluationError::Failure(_)) => unreachable!("validated wrapping projection"),
        };
    }
    let site = Site::root(Root::Predicate);
    match context.value(plan.predicate, site) {
        Ok(Value::Bool(true)) => Ok(Row::Holds),
        Ok(Value::Bool(false)) => Ok(Row::Fails(Failure { kind: FailureKind::False, site })),
        Err(EvaluationError::Failure(failure)) => Ok(Row::Fails(failure)),
        Err(EvaluationError::Unknown(reason)) => Err(reason),
        Ok(Value::I32(..)) => unreachable!("validated Boolean predicate"),
    }
}

struct Context<'a> {
    input: &'a [Value],
    result: Option<Value>,
    budget: &'a mut Budget,
}

impl Context<'_> {
    fn value(&mut self, expression: &Expr<'_>, site: Site) -> Result<Value, EvaluationError> {
        self.budget.step()?;
        let left_site = site.child(false);
        let right_site = site.child(true);
        let wrapping = site.root == Root::Result;
        match *expression {
            Expr::Literal(value) => Ok(value),
            Expr::Input(index) => Ok(self.input[usize::from(index)]),
            Expr::Result => Ok(self.result.expect("validated result reference")),
            Expr::Unary(op, operand) => match (op, self.value(operand, left_site)?) {
                (Unary::Not, Value::Bool(value)) => Ok(Value::Bool(!value)),
                (Unary::Neg, Value::I32(value, unit)) => {
                    let result =
                        if wrapping { Some(value.wrapping_neg()) } else { value.checked_neg() };
                    result
                        .map(|x| Value::I32(x, unit))
                        .ok_or_else(|| failure(FailureKind::Overflow, site))
                }
                _ => unreachable!("validated unary operands"),
            },
            Expr::InBounds(index, length) => {
                let Value::I32(index, _) = self.value(index, left_site)? else {
                    unreachable!("validated bounds operand");
                };
                self.budget.step()?;
                Ok(Value::Bool((0..length).contains(&index)))
            }
            Expr::Binary(op, left, right) => {
                let left = self.value(left, left_site)?;
                match (op, left) {
                    (Binary::And, Value::Bool(false)) | (Binary::Or, Value::Bool(true)) => {
                        return Ok(left);
                    }
                    _ => {}
                }
                let right = self.value(right, right_site)?;
                binary(op, left, right, site)
            }
        }
    }
}

fn failure(kind: FailureKind, site: Site) -> EvaluationError {
    EvaluationError::Failure(Failure { kind, site })
}

fn binary(op: Binary, left: Value, right: Value, site: Site) -> Result<Value, EvaluationError> {
    use Binary::{Add, And, Div, Eq, Ge, Gt, Le, Lt, Mul, Ne, Or, Sub};
    match op {
        Eq => return Ok(Value::Bool(left == right)),
        Ne => return Ok(Value::Bool(left != right)),
        And | Or => return Ok(right),
        _ => {}
    }
    let (Value::I32(left, unit), Value::I32(right, right_unit)) = (left, right) else {
        unreachable!("validated integer operands");
    };
    let wrapping = site.root == Root::Result;
    let result_unit = if matches!(op, Mul) && unit == super::Unit::ONE { right_unit } else { unit };
    let result = match op {
        Add if wrapping => Some(left.wrapping_add(right)),
        Sub if wrapping => Some(left.wrapping_sub(right)),
        Mul if wrapping => Some(left.wrapping_mul(right)),
        Add => left.checked_add(right),
        Sub => left.checked_sub(right),
        Mul => left.checked_mul(right),
        Div if right == 0 => return Err(failure(FailureKind::DivideByZero, site.child(true))),
        Div => left.checked_div(right),
        Lt => return Ok(Value::Bool(left < right)),
        Le => return Ok(Value::Bool(left <= right)),
        Gt => return Ok(Value::Bool(left > right)),
        Ge => return Ok(Value::Bool(left >= right)),
        Eq | Ne | And | Or => unreachable!("handled before integer operands"),
    };
    result
        .map(|value| Value::I32(value, result_unit))
        .ok_or_else(|| failure(FailureKind::Overflow, site))
}
