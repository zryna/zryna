use std::time::Instant;
use zryna_ir::control_flow_v1::bounded_contracts::*;

#[path = "tests/limits.rs"]
mod limits;

const MONEY: Unit = Unit(1);
const SECONDS: Unit = Unit(2);
const INPUT0: Expr<'static> = Expr::Input(0);
const INPUT1: Expr<'static> = Expr::Input(1);
const TRUE: Expr<'static> = Expr::Literal(Value::Bool(true));

const fn predicate_site(depth: u8, path: u16) -> Site {
    Site { root: Root::Predicate, depth, path }
}

const fn scalar(value: i32) -> Value {
    Value::I32(value, Unit::ONE)
}

const fn range(first: i32, last: i32) -> Range {
    Range::I32 { first, last, unit: Unit::ONE }
}

const fn checked<'a>(ranges: &'a [Range], predicate: &'a Expr<'a>) -> Plan<'a> {
    Plan { ranges, requires: &[], result: None, predicate }
}

fn proof_counts(plan: &Plan<'_>, limits: Limits) -> Coverage {
    let Outcome::Proven(proof) = check(plan, limits) else {
        panic!("expected complete finite-domain proof");
    };
    assert!(std::ptr::eq(proof.plan(), plan));
    proof.coverage()
}

fn witness(plan: &Plan<'_>) -> Witness {
    let Outcome::Counterexample(witness) = check(plan, Limits::default()) else {
        panic!("expected counterexample");
    };
    assert_eq!(
        replay(plan, witness.arguments(), witness.failure, Limits::default()),
        Replay::Confirmed
    );
    witness
}

#[test]
fn withdrawal_is_proven_or_replayed_against_an_independent_finite_domain() {
    let ranges = [
        Range::I32 { first: 0, last: 10, unit: MONEY },
        Range::I32 { first: 0, last: 10, unit: MONEY },
    ];
    let entry = Expr::Binary(Binary::Le, &INPUT1, &INPUT0);
    let predicate = Expr::Binary(Binary::Ge, &Expr::Result, &Expr::Literal(Value::I32(0, MONEY)));
    let correct = Expr::Binary(Binary::Sub, &INPUT0, &INPUT1);
    let reversed = Expr::Binary(Binary::Sub, &INPUT1, &INPUT0);
    let mut plan = Plan {
        ranges: &ranges,
        requires: &[&entry],
        result: Some(&correct),
        predicate: &predicate,
    };
    let independent: Vec<_> = (0i32..=10)
        .flat_map(|balance| (0..=balance).map(move |amount| (balance, amount)))
        .collect();
    assert!(independent.iter().all(|&(balance, amount)| balance - amount >= 0));
    let report = proof_counts(&plan, Limits::default());
    assert_eq!(report.enumerated, 121);
    assert_eq!(report.admitted as usize, independent.len());

    plan.result = Some(&reversed);
    let Some(&(balance, amount)) =
        independent.iter().find(|&&(balance, amount)| amount - balance < 0)
    else {
        panic!("expected an independent reversed withdrawal failure");
    };
    let actual = witness(&plan);
    assert_eq!(actual.arguments(), &[Value::I32(balance, MONEY), Value::I32(amount, MONEY)]);
    assert_eq!(actual.failure, Failure { kind: FailureKind::False, site: predicate_site(0, 0) });
    assert_eq!(
        replay(
            &plan,
            &[Value::I32(0, MONEY), Value::I32(1, MONEY)],
            actual.failure,
            Limits::default()
        ),
        Replay::Mismatch
    );
    plan.result = Some(&correct);
    assert_eq!(
        replay(&plan, actual.arguments(), actual.failure, Limits::default()),
        Replay::Mismatch
    );
}

#[test]
fn checked_math_matches_a_widened_oracle_for_signed_boundary_pairs() {
    let samples = [
        i32::MIN,
        i32::MIN + 1,
        -46_341,
        -7,
        -3,
        -1,
        0,
        1,
        2,
        3,
        7,
        46_340,
        46_341,
        i32::MAX - 1,
        i32::MAX,
    ];
    for operation in [Binary::Add, Binary::Sub, Binary::Mul, Binary::Div] {
        for a in samples {
            for b in samples {
                let (left, right) = (i64::from(a), i64::from(b));
                let wanted = match operation {
                    Binary::Add => Some(left + right),
                    Binary::Sub => Some(left - right),
                    Binary::Mul => Some(left * right),
                    Binary::Div if right == 0 => None,
                    Binary::Div => Some(left / right),
                    _ => unreachable!(),
                };
                let expected = wanted.and_then(|wide| i32::try_from(wide).ok());
                let wanted = Expr::Literal(scalar(expected.unwrap_or_default()));
                let calculation = Expr::Binary(operation, &INPUT0, &INPUT1);
                let predicate = Expr::Binary(Binary::Eq, &calculation, &wanted);
                let ranges = [range(a, a), range(b, b)];
                let plan = checked(&ranges, &predicate);
                if expected.is_some() {
                    assert_eq!(proof_counts(&plan, Limits::default()).admitted, 1);
                } else {
                    let failure = witness(&plan).failure;
                    let operation = predicate_site(1, 0);
                    let (kind, site) =
                        if b == 0 && matches!(calculation, Expr::Binary(Binary::Div, ..)) {
                            (FailureKind::DivideByZero, predicate_site(2, 1))
                        } else {
                            (FailureKind::Overflow, operation)
                        };
                    assert_eq!(failure, Failure { kind, site });
                    assert_eq!(
                        replay(
                            &plan,
                            &[scalar(a), scalar(b)],
                            Failure { kind, site: predicate_site(0, 0) },
                            Limits::default()
                        ),
                        Replay::Mismatch
                    );
                }
            }
        }
    }
}

#[test]
fn legacy_body_wraps_while_predicate_is_checked() {
    let one = Expr::Literal(scalar(1));
    let add = Expr::Binary(Binary::Add, &INPUT0, &one);
    let minimum = Expr::Literal(scalar(i32::MIN));
    let expected = Expr::Binary(Binary::Eq, &Expr::Result, &minimum);
    let ranges = [range(i32::MAX, i32::MAX)];
    let wrapping =
        Plan { ranges: &ranges, requires: &[], result: Some(&add), predicate: &expected };
    assert_eq!(proof_counts(&wrapping, Limits::default()).admitted, 1);
    let checked_add = Expr::Binary(Binary::Eq, &add, &minimum);
    let failure = witness(&checked(&ranges, &checked_add)).failure;
    assert_eq!(failure.kind, FailureKind::Overflow);

    let neg = Expr::Unary(Unary::Neg, &minimum);
    let checked_neg = Expr::Binary(Binary::Eq, &neg, &minimum);
    assert_eq!(witness(&checked(&[], &checked_neg)).failure.kind, FailureKind::Overflow);
}

#[test]
fn fixed_index_claims_match_signed_bounds_without_reading_an_array() {
    for length in [0, 1, 3, i32::MAX] {
        for index in [i32::MIN, -1, 0, 1, 2, 3, i32::MAX - 1, i32::MAX] {
            let predicate = Expr::InBounds(&INPUT0, length);
            let ranges = [range(index, index)];
            let plan = checked(&ranges, &predicate);
            if index >= 0 && i64::from(index) < i64::from(length) {
                assert_eq!(proof_counts(&plan, Limits::default()).admitted, 1);
            } else {
                assert_eq!(witness(&plan).failure.kind, FailureKind::False);
            }
        }
    }
}

#[test]
fn guard_order_short_circuits_values_but_never_validation() {
    let zero = Expr::Literal(scalar(0));
    let div = Expr::Binary(Binary::Div, &INPUT0, &zero);
    let add = Expr::Binary(Binary::Add, &INPUT0, &Expr::Literal(scalar(1)));
    let test = Expr::Binary(Binary::Le, &add, &div);
    let ranges = [range(i32::MAX, i32::MAX)];
    let first = witness(&checked(&ranges, &test)).failure;
    assert_eq!(first, Failure { kind: FailureKind::Overflow, site: predicate_site(1, 0) });
    let short_circuit = Expr::Binary(Binary::Or, &TRUE, &test);
    assert_eq!(proof_counts(&checked(&ranges, &short_circuit), Limits::default()).steps, 3);

    let illegal_unit = Expr::Binary(
        Binary::Eq,
        &Expr::Literal(Value::I32(0, MONEY)),
        &Expr::Literal(Value::I32(0, SECONDS)),
    );
    let invalid = Expr::Binary(Binary::Or, &TRUE, &illegal_unit);
    let expected = predicate_site(2, 3);
    assert!(matches!(check(&checked(&[], &invalid), Limits::default()),
        Outcome::Rejected(InvalidPlan::Unit(site)) if site == expected));
    let plan = Plan { ranges: &ranges, requires: &[&test], result: None, predicate: &TRUE };
    assert!(matches!(
        check(&plan, Limits::default()),
        Outcome::Unknown(Unknown::EmptyAdmittedDomain)
    ));
}

#[test]
fn boolean_ranges_are_exhaustive_and_ordered_false_before_true() {
    let range = Range::Bool { first: false, last: true };
    let ranges = [range];
    let plan = checked(&ranges, &INPUT0);
    assert_eq!(witness(&plan).arguments(), &[Value::Bool(false)]);
    let negated = Expr::Unary(Unary::Not, &INPUT0);
    assert_eq!(witness(&checked(&ranges, &negated)).arguments(), &[Value::Bool(true)]);
}

#[test]
fn relational_claims_and_exact_units_are_validated_before_evaluation() {
    let low = Expr::Literal(scalar(i32::MIN));
    let high = Expr::Literal(scalar(i32::MAX));
    let lt = Expr::Binary(Binary::Lt, &low, &high);
    let gt = Expr::Binary(Binary::Gt, &high, &low);
    let ne = Expr::Binary(Binary::Ne, &low, &high);
    let ordered = Expr::Binary(Binary::And, &Expr::Binary(Binary::And, &lt, &gt), &ne);
    assert_eq!(proof_counts(&checked(&[], &ordered), Limits::default()).admitted, 1);

    let money = Expr::Literal(Value::I32(7, MONEY));
    let factor = Expr::Literal(scalar(3));
    let wanted = Expr::Literal(Value::I32(21, MONEY));
    let scaled = Expr::Binary(Binary::Mul, &factor, &money);
    let predicate = Expr::Binary(Binary::Eq, &scaled, &wanted);
    assert_eq!(proof_counts(&checked(&[], &predicate), Limits::default()).admitted, 1);
    let bad_divisor = Expr::Binary(Binary::Div, &money, &money);
    let invalid = Expr::Binary(Binary::Eq, &bad_divisor, &wanted);
    assert!(matches!(check(&checked(&[], &invalid), Limits::default()),
        Outcome::Rejected(InvalidPlan::Unit(site))
            if site == predicate_site(2, 1)));

    let bounds = Expr::InBounds(&low, -1);
    assert!(matches!(check(&checked(&[], &bounds), Limits::default()),
        Outcome::Rejected(InvalidPlan::InvalidLength(site))
            if site == predicate_site(1, 1)));
    let unsupported_projection = Expr::Binary(Binary::Div, &low, &high);
    let projection = Plan {
        ranges: &[],
        requires: &[],
        result: Some(&unsupported_projection),
        predicate: &TRUE,
    };
    assert!(matches!(check(&projection, Limits::default()),
        Outcome::Rejected(InvalidPlan::UnsupportedProjection(site)) if site.root == Root::Result));
}
