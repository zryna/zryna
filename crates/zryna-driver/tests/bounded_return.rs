//! The proof-only path uses real source lowering, the IR verifier and the JavaScript emitter.

use zryna_backend_javascript::emit_control_flow;
use zryna_ir::control_flow_v1::bounded_contracts::{
    FailureKind, Limits, Unknown, Value,
    return_v1::{Analysis, Claim, Failure, verify},
};
use zryna_ir::control_flow_v1::raw;
use zryna_semantics::control_flow_v1::{
    bounded_contracts::{CheckError, Postcondition, check_return},
    lower,
};

#[path = "bounded_return/fixture.rs"]
mod fixture;
#[path = "bounded_return/slices.rs"]
mod slices;
use fixture::Fixture;

#[test]
fn exhaustive_boolean_proof_gates_emission_of_the_exact_legacy_program() {
    let fixture = Fixture::binary(Some("bool"), "bool", "flag", "===", "flag");
    let proof = check_return(
        fixture.input(),
        fixture.function(),
        Postcondition::BoolEquals(true),
        Limits::default(),
    )
    .unwrap_or_else(|failure| panic!("{failure:?}"));
    assert_eq!(proof.coverage().enumerated, 2);
    assert_eq!(proof.coverage().admitted, 2);
    assert_eq!(proof.declaration(), fixture.function());
    assert_eq!(proof.checkpoint(), fixture.checkpoint());
    let ordinary = emit_control_flow(&lower(fixture.input()).expect("ordinary lowering"))
        .expect("ordinary emission");
    assert_eq!(emit_control_flow(proof.program()).expect("proof-only emission"), ordinary);
}

#[test]
fn a_counterexample_replays_and_incomplete_coverage_cannot_seal() {
    let fixture = Fixture::binary(Some("bool"), "bool", "flag", "!==", "flag");
    match check_return(
        fixture.input(),
        fixture.function(),
        Postcondition::BoolEquals(true),
        Limits::default(),
    ) {
        Err(CheckError::Evidence(Failure::Counterexample(witness))) => {
            assert_eq!(witness.arguments(), [Value::Bool(false)]);
            assert_eq!(witness.failure.kind, FailureKind::False);
        }
        _ => panic!("expected a replayed counterexample"),
    }
    for (limits, expected) in [
        (Limits { rows: 1, ..Limits::default() }, Unknown::RowLimit),
        (Limits { steps: 1, ..Limits::default() }, Unknown::StepLimit),
    ] {
        assert!(matches!(
            check_return(
                fixture.input(),
                fixture.function(),
                Postcondition::BoolEquals(false),
                limits,
            ),
            Err(CheckError::Evidence(Failure::Unresolved(reason))) if reason == expected
        ));
    }
}

#[test]
fn inherited_integer_body_wraps_and_the_predicate_reports_checked_overflow() {
    let fixture = Fixture::binary(None, "i32", "2147483647", "+", "1");
    let proof = check_return(
        fixture.input(),
        fixture.function(),
        Postcondition::CheckedI32AddEquals { addend: 1, expected: i32::MIN + 1 },
        Limits::default(),
    )
    .unwrap_or_else(|failure| panic!("{failure:?}"));
    assert_eq!(proof.coverage().admitted, 1);
    let ordinary = emit_control_flow(&lower(fixture.input()).expect("ordinary lowering"))
        .expect("ordinary emission");
    assert_eq!(emit_control_flow(proof.program()).expect("proof-only emission"), ordinary);

    match check_return(
        fixture.input(),
        fixture.function(),
        Postcondition::CheckedI32AddEquals { addend: -1, expected: i32::MAX },
        Limits::default(),
    ) {
        Err(CheckError::Evidence(Failure::Counterexample(witness))) => {
            assert_eq!(witness.arguments(), []);
            assert_eq!(witness.failure.kind, FailureKind::Overflow);
        }
        _ => panic!("expected checked overflow"),
    }
}

#[test]
fn the_ir_verifier_rejects_stale_identity_projection_and_work_counts() {
    let fixture = Fixture::binary(Some("bool"), "bool", "flag", "===", "flag");
    let other = Fixture::binary(Some("bool"), "bool", "flag", "===", "flag");
    let program = lower(fixture.input()).expect("ordinary lowering");
    let limits = Limits::default();
    let claim = Claim::from_source(
        &fixture.syntax.files()[0],
        fixture.input().entry(),
        fixture.function(),
        Postcondition::BoolEquals(true),
    )
    .expect("authenticated source obligation");
    let report = claim.analyze(limits);
    assert!(matches!(
        verify(program.clone(), &other.sources, &claim, report, limits),
        Err(Failure::Mismatch)
    ));

    let input = raw::ValueId(0);
    let wrong_body = fixture.altered_program(
        fixture.checkpoint(),
        Some("test"),
        raw::InstructionKind::Ne { lhs: input, rhs: input },
    );
    assert!(matches!(
        verify(wrong_body, &fixture.sources, &claim, report, limits),
        Err(Failure::Mismatch)
    ));
    let wrong_checkpoint = fixture.altered_program(
        fixture.function(),
        Some("test"),
        raw::InstructionKind::Eq { lhs: input, rhs: input },
    );
    assert!(matches!(
        verify(wrong_checkpoint, &fixture.sources, &claim, report, limits),
        Err(Failure::Mismatch)
    ));

    let Analysis::Proven(mut fabricated) = report else { panic!("expected source evidence") };
    fabricated.steps += 1;
    assert!(matches!(
        verify(program, &fixture.sources, &claim, Analysis::Proven(fabricated), limits),
        Err(Failure::Mismatch)
    ));
}

#[test]
fn unrestricted_integer_arguments_are_outside_the_finite_proof_subset() {
    let fixture = Fixture::binary(Some("i32"), "bool", "flag", "===", "flag");
    assert!(matches!(
        check_return(
            fixture.input(),
            fixture.function(),
            Postcondition::BoolEquals(true),
            Limits::default(),
        ),
        Err(CheckError::Evidence(Failure::Unsupported))
    ));
}

#[test]
fn the_ir_verifier_rejects_missing_or_renamed_source_exports() {
    let fixture = Fixture::binary(Some("bool"), "bool", "flag", "===", "flag");
    let limits = Limits::default();
    let claim = Claim::from_source(
        &fixture.syntax.files()[0],
        fixture.input().entry(),
        fixture.function(),
        Postcondition::BoolEquals(true),
    )
    .expect("source obligation");
    let input = raw::ValueId(0);
    for export in [None, Some("renamed")] {
        let program = fixture.altered_program(
            fixture.checkpoint(),
            export,
            raw::InstructionKind::Eq { lhs: input, rhs: input },
        );
        assert!(matches!(
            verify(program, &fixture.sources, &claim, claim.analyze(limits), limits),
            Err(Failure::Mismatch)
        ));
    }
}

#[test]
fn an_aliased_return_operand_cannot_hide_an_unrelated_instruction() {
    let fixture = Fixture::binary(None, "i32", "2", "+", "2");
    let limits = Limits::default();
    let claim = Claim::from_source(
        &fixture.syntax.files()[0],
        fixture.input().entry(),
        fixture.function(),
        Postcondition::I32Equals(4),
    )
    .expect("source obligation");
    let program = fixture.aliased_operands_with_unused_definition();
    assert!(matches!(
        verify(program, &fixture.sources, &claim, claim.analyze(limits), limits),
        Err(Failure::Unsupported)
    ));
}

#[test]
fn the_ir_verifier_binds_the_entry_when_checking_a_private_dependency() {
    let fixture = Fixture::from_sources(&[
        (
            "main.zry",
            r#"import { helper } from "./support.zry"; export function test(): i32 { return helper(); }"#,
        ),
        (
            "support.zry",
            "function hidden(): i32 { return 2 + 2; } export function helper(): i32 { return hidden(); }",
        ),
    ]);
    let program = lower(fixture.input()).expect("ordinary lowering");
    let dependency = &fixture.syntax.files()[1];
    let declaration = dependency.functions()[0].span();
    let limits = Limits::default();
    let postcondition = Postcondition::I32Equals(4);
    let claim = Claim::from_source(dependency, fixture.input().entry(), declaration, postcondition)
        .expect("source obligation");
    assert!(
        verify(program.clone(), &fixture.sources, &claim, claim.analyze(limits), limits).is_ok()
    );
    let wrong_entry = Claim::from_source(dependency, dependency.id(), declaration, postcondition)
        .expect("source obligation");
    assert!(matches!(
        verify(program, &fixture.sources, &wrong_entry, wrong_entry.analyze(limits), limits),
        Err(Failure::Mismatch)
    ));
}
