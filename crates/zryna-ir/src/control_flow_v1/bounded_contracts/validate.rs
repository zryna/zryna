//! Structural and type admission of bounded arithmetic inputs.

use super::{Binary, Expr, Plan, Root, Site, Unary, Unit, Value};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
/// Why an input plan could not be admitted for evaluation.
pub enum InvalidPlan {
    /// The candidate exceeded the scalar snapshot limit.
    TooManyInputs,
    /// The candidate exceeded the entry-predicate limit.
    TooManyRequirements,
    /// The given input position has reversed endpoints.
    EmptyRange(usize),
    /// The expression exceeded the depth or node cap.
    ExpressionLimit(Site),
    /// The referenced snapshot position does not exist.
    UnavailableInput(Site),
    /// The expression cannot read a projected result.
    UnavailableResult(Site),
    /// The result projection uses an operation outside the supported body subset.
    UnsupportedProjection(Site),
    /// The proposed array length is negative.
    InvalidLength(Site),
    /// The type is incompatible with the required operand or result type.
    Type(Site),
    /// The nominal unit is incompatible with the required unit.
    Unit(Site),
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Type {
    Bool,
    I32(Unit),
}

impl From<Value> for Type {
    fn from(value: Value) -> Self {
        match value {
            Value::Bool(_) => Self::Bool,
            Value::I32(_, unit) => Self::I32(unit),
        }
    }
}

/// Maximum number of distinct inputs in a finite plan.
pub const MAX_INPUTS: usize = 8;
const MAX_REQUIRES: usize = 4;
const MAX_NODES: u8 = 64;
const MAX_DEPTH: u8 = 16;

pub(super) fn validate(plan: &Plan<'_>) -> Result<(), InvalidPlan> {
    if plan.ranges.len() > MAX_INPUTS {
        return Err(InvalidPlan::TooManyInputs);
    }
    if plan.requires.len() > MAX_REQUIRES {
        return Err(InvalidPlan::TooManyRequirements);
    }
    for (index, range) in plan.ranges.iter().enumerate() {
        if !range.accepts(range.first()) {
            return Err(InvalidPlan::EmptyRange(index));
        }
    }
    let requires = || {
        (0u8..)
            .zip(plan.requires)
            .map(|(index, expression)| (Site::root(Root::Requires(index)), *expression))
    };
    let projection = plan.result.map(|expression| (Site::root(Root::Result), expression));
    let predicate = (Site::root(Root::Predicate), plan.predicate);
    for (site, expression) in requires().chain(projection).chain([predicate]) {
        validate_size(expression, site, &mut 0)?;
    }
    for (site, expression) in requires() {
        expect_boolean(expression, site, plan, None)?;
    }
    let result =
        projection.map(|(site, expression)| type_of(expression, site, plan, None)).transpose()?;
    expect_boolean(plan.predicate, Site::root(Root::Predicate), plan, result)
}

fn expect_boolean(
    expression: &Expr<'_>,
    site: Site,
    plan: &Plan<'_>,
    result: Option<Type>,
) -> Result<(), InvalidPlan> {
    if type_of(expression, site, plan, result)? != Type::Bool {
        return Err(InvalidPlan::Type(site));
    }
    Ok(())
}

fn type_of(
    expression: &Expr<'_>,
    site: Site,
    plan: &Plan<'_>,
    result: Option<Type>,
) -> Result<Type, InvalidPlan> {
    let projected = site.root == Root::Result;
    match *expression {
        Expr::Literal(value) => Ok(value.into()),
        Expr::Input(index) => plan
            .ranges
            .get(usize::from(index))
            .map(|range| range.first().into())
            .ok_or(InvalidPlan::UnavailableInput(site)),
        Expr::Result => result.ok_or(InvalidPlan::UnavailableResult(site)),
        Expr::Unary(Unary::Not, _)
        | Expr::Binary(Binary::Div | Binary::And | Binary::Or, _, _)
        | Expr::InBounds(..)
            if projected =>
        {
            Err(InvalidPlan::UnsupportedProjection(site))
        }
        Expr::Unary(op, value) => {
            let operand = site.child(false);
            let actual = type_of(value, operand, plan, result)?;
            match (op, actual) {
                (Unary::Neg, Type::I32(_)) | (Unary::Not, Type::Bool) => Ok(actual),
                _ => Err(InvalidPlan::Type(operand)),
            }
        }
        Expr::Binary(op, left, right) => {
            let left_site = site.child(false);
            let right_site = site.child(true);
            let left = type_of(left, left_site, plan, result)?;
            if left == Type::Bool
                && !matches!(op, Binary::And | Binary::Or | Binary::Eq | Binary::Ne)
                || left != Type::Bool && matches!(op, Binary::And | Binary::Or)
            {
                return Err(InvalidPlan::Type(left_site));
            }
            let right = type_of(right, right_site, plan, result)?;
            binary_type(op, left, right, right_site)
        }
        Expr::InBounds(index, length) => {
            let index_site = site.child(false);
            match type_of(index, index_site, plan, result)? {
                Type::I32(Unit::ONE) => {}
                Type::I32(_) => return Err(InvalidPlan::Unit(index_site)),
                Type::Bool => return Err(InvalidPlan::Type(index_site)),
            }
            let length_site = site.child(true);
            if length < 0 {
                return Err(InvalidPlan::InvalidLength(length_site));
            }
            Ok(Type::Bool)
        }
    }
}

fn validate_size(expression: &Expr<'_>, site: Site, nodes: &mut u8) -> Result<(), InvalidPlan> {
    charge_node(site, nodes)?;
    match *expression {
        Expr::Unary(_, operand) => validate_size(operand, site.child(false), nodes),
        Expr::Binary(_, left, right) => {
            validate_size(left, site.child(false), nodes)?;
            validate_size(right, site.child(true), nodes)
        }
        Expr::InBounds(index, _) => {
            validate_size(index, site.child(false), nodes)?;
            charge_node(site.child(true), nodes)
        }
        Expr::Literal(_) | Expr::Input(_) | Expr::Result => Ok(()),
    }
}

fn charge_node(site: Site, nodes: &mut u8) -> Result<(), InvalidPlan> {
    if *nodes == MAX_NODES || site.depth >= MAX_DEPTH {
        return Err(InvalidPlan::ExpressionLimit(site));
    }
    *nodes += 1;
    Ok(())
}

fn binary_type(op: Binary, left: Type, right: Type, site: Site) -> Result<Type, InvalidPlan> {
    use Binary::{Add, Div, Mul, Sub};
    match (left, right) {
        (Type::Bool, Type::Bool) => Ok(Type::Bool),
        (Type::I32(left), Type::I32(right)) => match op {
            Mul if left == Unit::ONE => Ok(Type::I32(right)),
            Mul | Div if right == Unit::ONE => Ok(Type::I32(left)),
            Mul | Div => Err(InvalidPlan::Unit(site)),
            _ if left != right => Err(InvalidPlan::Unit(site)),
            Add | Sub => Ok(Type::I32(left)),
            _ => Ok(Type::Bool),
        },
        _ => Err(InvalidPlan::Type(site)),
    }
}
