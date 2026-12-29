//! Finite arithmetic evidence for the proposed checked contract vocabulary.
//!
//! This isolated semantic checker has no connection to profile selection or backend admission.
//! It interprets typed expressions only, with a fixed evaluation stack and no guest calls.

use std::time::Instant;

mod evaluate;
mod expression;
mod validate;

#[cfg(test)]
mod tests;

use evaluate::{Row, evaluate_row};
use validate::{MAX_INPUTS, validate};

pub use expression::{Binary, Expr, Plan, Range, Root, Site, Unary, Unit, Value};
pub use validate::InvalidPlan;

/// Upper bounds apply even if a caller requests more.
pub const MAX_ROWS: u32 = 4_096;
/// Maximum tuple and expression steps in one check.
pub const MAX_STEPS: u32 = 262_144;

/// An optional external deadline can only cause an unknown outcome. Row and step limits are
/// deterministic. Replays that need reproducible counters should omit the deadline.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// Maximum candidate tuples before yielding unknown.
    pub rows: u32,
    /// Maximum charged tuple and node visits.
    pub steps: u32,
    /// Optional monotonic cancellation deadline.
    pub deadline: Option<Instant>,
}

impl Default for Limits {
    fn default() -> Self {
        Self { rows: MAX_ROWS, steps: MAX_STEPS, deadline: None }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
/// Why a valid plan yielded no positive or negative evidence.
pub enum Unknown {
    /// The finite domain needs more candidate tuples than permitted.
    RowLimit,
    /// The check needs more tuple or expression steps than permitted.
    StepLimit,
    /// The caller-supplied deadline expired.
    Timeout,
    /// Every examined tuple violated the explicitly supplied entry domain.
    EmptyAdmittedDomain,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
/// Language-level failure reasons for the checked predicate.
pub enum FailureKind {
    /// The predicate evaluated to false.
    False,
    /// The evaluated division has a zero divisor.
    DivideByZero,
    /// The exact integer result is outside the signed range.
    Overflow,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
/// Failure class and exact expression occurrence.
pub struct Failure {
    /// The first observed failure class.
    pub kind: FailureKind,
    /// The corresponding expression occurrence.
    pub site: Site,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
/// A bounded scalar tuple with the first observed failure.
pub struct Witness {
    arguments: [Value; MAX_INPUTS],
    arity: usize,
    /// First failure reached by the supplied tuple.
    pub failure: Failure,
}

impl Witness {
    #[must_use]
    /// Read the positional scalar tuple for independent replay.
    pub fn arguments(&self) -> &[Value] {
        &self.arguments[..self.arity]
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
/// Work and domain size of a complete proof.
pub struct Coverage {
    /// Candidate tuples examined, including excluded tuples.
    pub enumerated: u32,
    /// Tuples that reached and satisfied the predicate.
    pub admitted: u32,
    /// Total charged tuple and expression steps.
    pub steps: u32,
}

/// Proof of the predicate for every admitted tuple in this exact plan's finite range product.
/// A proof has no lifetime beyond that plan and carries no artifact or source authority.
pub struct Proof<'plan, 'expr> {
    plan: &'plan Plan<'expr>,
    coverage: Coverage,
}

impl<'plan, 'expr> Proof<'plan, 'expr> {
    #[must_use]
    /// Borrow the exact plan to which the evidence applies.
    pub const fn plan(&self) -> &'plan Plan<'expr> {
        self.plan
    }

    #[must_use]
    /// Return the complete finite-domain counts.
    pub const fn coverage(&self) -> Coverage {
        self.coverage
    }
}

/// Classification of a bounded check.
pub enum Outcome<'plan, 'expr> {
    /// The complete nonempty admitted domain was checked.
    Proven(Proof<'plan, 'expr>),
    /// The first failing admitted tuple.
    Counterexample(Witness),
    /// The available evidence did not settle the claim.
    Unknown(Unknown),
    /// The candidate was structurally or semantically invalid.
    Rejected(InvalidPlan),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
/// Classification of an independent witness replay attempt.
pub enum Replay {
    /// The exact supplied failure was observed.
    Confirmed,
    /// The supplied tuple or failure did not match the plan.
    Mismatch,
    /// The available evidence did not settle the claim.
    Unknown(Unknown),
    /// The candidate was structurally or semantically invalid.
    Rejected(InvalidPlan),
}

/// Check tuples in ascending value order, varying the last input fastest. A reached false or
/// undefined entry predicate excludes the tuple. The first failure of the claim is returned only
/// if that tuple passed every entry predicate. An empty admitted domain never yields a proof.
#[must_use]
pub fn check<'plan, 'expr>(plan: &'plan Plan<'expr>, limits: Limits) -> Outcome<'plan, 'expr> {
    if let Err(problem) = validate(plan) {
        return Outcome::Rejected(problem);
    }
    let mut budget = Budget::new(limits);
    let mut arguments = [Value::Bool(false); MAX_INPUTS];
    let arity = plan.ranges.len();
    for (argument, range) in arguments.iter_mut().zip(plan.ranges) {
        *argument = range.first();
    }
    let mut enumerated = 0;
    let mut admitted = 0;
    loop {
        if let Err(reason) = budget.poll() {
            return Outcome::Unknown(reason);
        }
        if enumerated == budget.rows {
            return Outcome::Unknown(Unknown::RowLimit);
        }
        let row = evaluate_row(plan, &arguments[..arity], &mut budget);
        if let Err(reason) = budget.poll() {
            return Outcome::Unknown(reason);
        }
        enumerated += 1;
        match row {
            Ok(Row::Excluded) => {}
            Ok(Row::Holds) => admitted += 1,
            Ok(Row::Fails(failure)) => {
                return Outcome::Counterexample(Witness { arguments, arity, failure });
            }
            Err(reason) => return Outcome::Unknown(reason),
        }
        if !advance(plan.ranges, &mut arguments[..arity]) {
            break;
        }
    }
    if let Err(reason) = budget.poll() {
        return Outcome::Unknown(reason);
    }
    if admitted == 0 {
        return Outcome::Unknown(Unknown::EmptyAdmittedDomain);
    }
    let coverage = Coverage { enumerated, admitted, steps: budget.initial - budget.remaining };
    Outcome::Proven(Proof { plan, coverage })
}

fn advance(ranges: &[Range], arguments: &mut [Value]) -> bool {
    for (range, argument) in ranges.iter().zip(arguments).rev() {
        if let Some(next) = range.next(*argument) {
            *argument = next;
            return true;
        }
        *argument = range.first();
    }
    false
}

/// Recompute an observation using the plan and a supplied tuple. A witness must reproduce the
/// same first fault at the same occurrence. The witness never supplies proof assumptions.
#[must_use]
pub fn replay(plan: &Plan<'_>, arguments: &[Value], expected: Failure, limits: Limits) -> Replay {
    if let Err(problem) = validate(plan) {
        return Replay::Rejected(problem);
    }
    if arguments.len() != plan.ranges.len()
        || !plan.ranges.iter().zip(arguments).all(|(range, value)| range.accepts(*value))
    {
        return Replay::Mismatch;
    }
    let mut budget = Budget::new(limits);
    if let Err(reason) = budget.poll() {
        return Replay::Unknown(reason);
    }
    if budget.rows == 0 {
        return Replay::Unknown(Unknown::RowLimit);
    }
    let result = evaluate_row(plan, arguments, &mut budget);
    if let Err(reason) = budget.poll() {
        return Replay::Unknown(reason);
    }
    match result {
        Ok(Row::Fails(actual)) if actual == expected => Replay::Confirmed,
        Err(reason) => Replay::Unknown(reason),
        Ok(_) => Replay::Mismatch,
    }
}

struct Budget {
    rows: u32,
    initial: u32,
    remaining: u32,
    deadline: Option<Instant>,
}

impl Budget {
    fn new(limits: Limits) -> Self {
        let initial = limits.steps.min(MAX_STEPS);
        Self {
            rows: limits.rows.min(MAX_ROWS),
            initial,
            remaining: initial,
            deadline: limits.deadline,
        }
    }

    fn poll(&self) -> Result<(), Unknown> {
        if self.deadline.is_some_and(|deadline| Instant::now() >= deadline) {
            return Err(Unknown::Timeout);
        }
        Ok(())
    }

    fn step(&mut self) -> Result<(), Unknown> {
        self.poll()?;
        self.remaining = self.remaining.checked_sub(1).ok_or(Unknown::StepLimit)?;
        Ok(())
    }
}
