use super::{CheckError, Claim, Failure, Fixture, Limits, Unknown, Value, lower, verify};
use zryna_ir::control_flow_v1::bounded_contracts::Unit;
use zryna_semantics::control_flow_v1::bounded_contracts::{IntegerSlice, check_slice};

#[test]
fn withdrawal_checks_real_source_without_licensing_other_arguments() {
    let case = |body: &str| {
        let source = format!("export function take(b: i32, a: i32): i32 {{ return {body}; }}");
        Fixture::from_sources(&[("main.zry", &source)])
    };
    let slice = IntegerSlice::Nonnegative { maximum: 10 };
    let limits = Limits::default();
    let good = case("b - a");
    let coverage = check_slice(good.input(), good.function(), slice, limits).expect("withdrawal");
    let admitted = (0..=10).flat_map(|b| (0..=b).map(move |a| (b, a)));
    assert_eq!(coverage.enumerated, 121);
    assert_eq!(coverage.admitted as usize, admitted.clone().count());
    let claim =
        Claim::for_slice(&good.syntax.files()[0], good.input().entry(), good.function(), slice)
            .expect("integer sample");
    let program = lower(good.input()).expect("ordinary lowering");
    assert!(matches!(
        verify(program, &good.sources, &claim, claim.analyze(limits), limits),
        Err(Failure::Unsupported)
    ));

    let bad = case("a - b");
    let Err(CheckError::Evidence(Failure::Counterexample(witness))) =
        check_slice(bad.input(), bad.function(), slice, limits)
    else {
        panic!("expected a replayed negative balance");
    };
    let (b, a) = admitted.into_iter().find(|(b, a)| a < b).expect("first negative");
    assert_eq!(witness.arguments(), [Value::I32(b, Unit::ONE), Value::I32(a, Unit::ONE)]);
}

#[test]
fn signed_index_includes_the_last_input_and_never_upgrades_partial_work() {
    let f = Fixture::binary(Some("i32"), "i32", "flag", "+", "1");
    let run = |last, length, limits| {
        check_slice(
            f.input(),
            f.function(),
            IntegerSlice::Index { first: -1, last, length },
            limits,
        )
    };
    let limits = Limits::default();
    assert_eq!(run(1, 3, limits).expect("indices 0 through 2").admitted, 3);
    for (last, length, first_bad) in [(2, 3, 2), (1, 0, -1)] {
        assert!(matches!(
            run(last, length, limits),
            Err(CheckError::Evidence(Failure::Counterexample(w)))
                if w.arguments() == [Value::I32(first_bad, Unit::ONE)]
        ));
    }
    assert!(matches!(
        run(1, 3, Limits { rows: 2, ..limits }),
        Err(CheckError::Evidence(Failure::Unresolved(Unknown::RowLimit)))
    ));
}
