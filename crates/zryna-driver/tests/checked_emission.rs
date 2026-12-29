//! Exercise actual source discovery and all ordinary M2 emitters with one checked declaration.

use zryna_backend_native::{NATIVE_OBJECT_TARGET, select_object_target};
use zryna_driver::{WorkspaceSourceRoot, discover_native_straight_line_closure};
use zryna_ir::control_flow_v1::bounded_contracts::{Limits, return_v1::Failure};
use zryna_semantics::control_flow_v1::bounded_contracts::{CheckError, Postcondition};
use zryna_source::NormalizedSourcePath;

#[test]
fn ordinary_source_requires_a_complete_return_proof_before_checked_emission() {
    let path = std::env::temp_dir().join(format!("zryna-checked-return-{}", std::process::id()));
    std::fs::create_dir(&path).expect("fresh workspace");
    let file = path.join("main.zry");
    std::fs::write(&file, "export function answer(): i32 { return 2 + 2; }\n").expect("fixture");
    let discover = || {
        let root = WorkspaceSourceRoot::capture(&path).expect("workspace");
        discover_native_straight_line_closure(
            &root,
            NormalizedSourcePath::new("main.zry").expect("portable entrypoint"),
        )
    };
    let first = discover();
    let second = discover();
    std::fs::remove_file(file).expect("remove fixture");
    std::fs::remove_dir(path).expect("remove workspace");
    let closure = first.expect("authenticated closure");
    let span = closure.syntax().files()[0].functions()[0].span();
    let check = |expected| Postcondition::CheckedI32AddEquals { addend: 2, expected };
    let checked =
        closure.check_bounded_return(span, check(6), Limits::default()).expect("complete proof");
    assert_eq!(checked.evidence().coverage().admitted, 1);
    assert!(matches!(
        closure.check_bounded_return(span, check(5), Limits::default()),
        Err(CheckError::Evidence(Failure::Counterexample(_)))
    ));
    assert!(matches!(
        second.expect("independent closure").check_bounded_return(
            span,
            check(6),
            Limits::default()
        ),
        Err(CheckError::Evidence(Failure::Mismatch))
    ));
    let original = closure.lower_control_flow_v1().expect("ordinary lowering");
    assert_eq!(
        checked.javascript().expect("checked JavaScript"),
        zryna_backend_javascript::emit_control_flow(&original).expect("ordinary JavaScript")
    );
    assert_eq!(
        checked.webassembly().expect("checked WebAssembly"),
        zryna_backend_webassembly::emit_control_flow(&original).expect("ordinary WebAssembly")
    );
    let mir = zryna_native_mir::control_flow_v1::lower(&original).expect("ordinary native MIR");
    let target = select_object_target(NATIVE_OBJECT_TARGET).expect("Linux object target");
    let native = zryna_backend_native::control_flow_v1::emit_object(&mir, target)
        .expect("ordinary native object");
    assert_eq!(checked.native_object(target).expect("checked native object"), native);
}
