use super::*;

#[test]
fn exact_fuel_and_row_limits_never_promote_partial_coverage() {
    let rows = [range(0, 63)];
    let plan = checked(&rows, &TRUE);
    let limits = Limits { rows: 64, steps: 128, deadline: None };
    assert_eq!(proof_counts(&plan, limits).steps, 128);
    for (limited, reason) in [
        (Limits { rows: 63, ..limits }, Unknown::RowLimit),
        (Limits { steps: 127, ..limits }, Unknown::StepLimit),
        (Limits { deadline: Some(Instant::now()), ..limits }, Unknown::Timeout),
    ] {
        assert!(matches!(check(&plan, limited), Outcome::Unknown(actual) if actual == reason));
    }
    let huge = [range(i32::MIN, i32::MAX); MAX_INPUTS];
    let plan = checked(&huge, &TRUE);
    let excessive = Limits { rows: u32::MAX, steps: u32::MAX, deadline: None };
    assert!(matches!(check(&plan, excessive), Outcome::Unknown(Unknown::RowLimit)));

    let false_value = Expr::Literal(Value::Bool(false));
    let plan = checked(&[], &false_value);
    let counterexample = witness(&plan);
    assert_eq!(
        replay(&plan, &[], counterexample.failure, Limits { steps: 1, ..limits }),
        Replay::Unknown(Unknown::StepLimit)
    );
    assert_eq!(
        replay(
            &plan,
            &[],
            counterexample.failure,
            Limits { deadline: Some(Instant::now()), ..limits }
        ),
        Replay::Unknown(Unknown::Timeout)
    );
}

#[test]
fn malformed_limits_do_not_expand_shared_or_cyclic_graphs() {
    static CYCLE: Expr<'static> = Expr::Unary(Unary::Not, &CYCLE);
    assert!(matches!(check(&checked(&[], &CYCLE), Limits::default()),
        Outcome::Rejected(InvalidPlan::ExpressionLimit(site)) if site.depth == 16));
    let two = Expr::Binary(Binary::And, &TRUE, &TRUE);
    let three = Expr::Binary(Binary::And, &two, &two);
    let four = Expr::Binary(Binary::And, &three, &three);
    let five = Expr::Binary(Binary::And, &four, &four);
    let six = Expr::Binary(Binary::And, &five, &five);
    assert_eq!(proof_counts(&checked(&[], &six), Limits::default()).steps, 64);
    let exact = Expr::Unary(Unary::Not, &six);
    assert_eq!(witness(&checked(&[], &exact)).failure.kind, FailureKind::False);
    let out_of_scope = Expr::Input(0);
    let extra = Expr::Binary(Binary::Or, &out_of_scope, &exact);
    assert!(matches!(
        check(&checked(&[], &extra), Limits::default()),
        Outcome::Rejected(InvalidPlan::ExpressionLimit(_))
    ));
    let reversed = [range(2, 1)];
    assert!(matches!(
        check(&checked(&reversed, &TRUE), Limits::default()),
        Outcome::Rejected(InvalidPlan::EmptyRange(0))
    ));
    let ranges = [range(0, 0); MAX_INPUTS + 1];
    assert!(matches!(
        check(&checked(&ranges, &TRUE), Limits::default()),
        Outcome::Rejected(InvalidPlan::TooManyInputs)
    ));
    let plan = Plan { ranges: &[], requires: &[&TRUE; 5], result: None, predicate: &TRUE };
    assert!(matches!(
        check(&plan, Limits::default()),
        Outcome::Rejected(InvalidPlan::TooManyRequirements)
    ));
}

#[test]
fn caller_cannot_raise_the_hard_step_limit() {
    let two = Expr::Binary(Binary::And, &TRUE, &TRUE);
    let three = Expr::Binary(Binary::And, &two, &two);
    let four = Expr::Binary(Binary::And, &three, &three);
    let five = Expr::Binary(Binary::And, &four, &four);
    let six = Expr::Binary(Binary::And, &five, &five);
    let ranges = [range(0, i32::try_from(MAX_ROWS - 1).expect("row limit fits i32"))];
    let mut plan = checked(&ranges, &six);
    let excessive = Limits { rows: u32::MAX, steps: u32::MAX, deadline: None };
    let exact = proof_counts(&plan, excessive);
    assert_eq!((exact.enumerated, exact.steps), (MAX_ROWS, MAX_STEPS));
    plan.requires = &[&TRUE];
    assert!(matches!(check(&plan, excessive), Outcome::Unknown(Unknown::StepLimit)));
}
