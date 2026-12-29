use std::{
    fs,
    path::PathBuf,
    sync::atomic::{AtomicUsize, Ordering},
};

use serde_json::Value;
use zryna_ir::Type;

use super::{
    CheckError, CheckRequest, IncrementalError, IncrementalResult, IncrementalSession, PROFILE,
    TARGET,
};
use crate::diagnostic_sessions::native_checks::CheckDocument;

const MAIN: &str = "import { value as get } from \"./dep.zry\";\nfunction relay(): i32 { return get(1); }\nexport function main(): i32 { return relay(); }\nexport function spare(): bool { return true; }\n";
const DEP: &str = "export function value(x: i32): i32 { return x + 1; }\n";
const BODY_EDIT: &str =
    "export function value(x: i32): i32 { const shift: i32 = 10; return x + shift; }\n";
const SIGNATURE_EDIT: &str =
    "export function value(x: bool): i32 { if (x) { return 1; } return 0; }\n";
static NEXT: AtomicUsize = AtomicUsize::new(0);

struct Workspace(PathBuf);

impl Workspace {
    fn new() -> Self {
        let root = std::env::temp_dir().canonicalize().expect("test temp").join(format!(
            "zryna-incremental-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&root).expect("workspace");
        fs::write(root.join("main.zry"), MAIN).expect("entry fixture");
        fs::write(root.join("dep.zry"), DEP).expect("import fixture");
        Self(root)
    }

    fn session(&self) -> IncrementalSession {
        IncrementalSession::start(&self.0).expect("trusted root")
    }
}

impl Drop for Workspace {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn request(revision: u64, main: Option<&str>, dep: Option<&str>) -> CheckRequest {
    let overlay = |path: &str, text: Option<&str>| {
        text.map(|text| CheckDocument {
            path: path.to_owned(),
            version: revision,
            text: text.to_owned(),
        })
    };
    CheckRequest {
        revision,
        entry: "main.zry".to_owned(),
        documents: [overlay("main.zry", main), overlay("dep.zry", dep)]
            .into_iter()
            .flatten()
            .collect(),
    }
}

fn equivalent(
    workspace: &Workspace,
    warm: &mut IncrementalSession,
    request: impl Fn() -> CheckRequest,
) -> IncrementalResult {
    let actual = warm.check(request(), PROFILE, TARGET, true).expect("warm check result");
    let expected =
        workspace.session().check(request(), PROFILE, TARGET, false).expect("cold check result");
    let frozen = crate::diagnostic_sessions::native_checks::check_cold(&workspace.0, request())
        .expect("frozen native check result");
    assert_eq!(actual.result, expected.result);
    assert_eq!(actual.result, frozen);
    assert_eq!(actual.public_signatures, expected.public_signatures);
    assert_eq!(actual.ir_sha256, expected.ir_sha256);
    assert_eq!(expected.retained_bytes, 0);
    actual
}

fn identities(results: &[zryna_ir::control_flow_v1::raw::FunctionId]) -> Vec<(u32, u32)> {
    results.iter().map(|id| (id.module.0, id.declaration)).collect()
}

#[test]
fn incremental_rechecks_body_changes_and_direct_signature_dependents() {
    let workspace = Workspace::new();
    let mut warm = workspace.session();
    let first = equivalent(&workspace, &mut warm, || request(1, None, None));
    assert!(first.impact.reused.is_empty());
    assert_eq!(first.public_signatures[1].result, Type::Bool);
    assert!(first.retained_bytes > 0);

    let body = equivalent(&workspace, &mut warm, || request(2, None, Some(BODY_EDIT)));
    assert_eq!(identities(&body.impact.rechecked), [(0, 0)]);
    assert_eq!(identities(&body.impact.reused), [(1, 0), (1, 1), (1, 2)]);
    assert_ne!(first.ir_sha256, body.ir_sha256);

    let signature = equivalent(&workspace, &mut warm, || request(3, None, Some(SIGNATURE_EDIT)));
    assert_eq!(identities(&signature.impact.rechecked)[..2], [(0, 0), (1, 0)]);
    assert!(signature.public_signatures.is_empty());
    assert_eq!(signature.ir_sha256, None);
    assert_eq!(signature.retained_bytes, 0);
    let rejected: Value = serde_json::from_str(&signature.result).expect("diagnostic JSON");
    assert!(
        rejected["report"]["diagnostics"]
            .as_array()
            .expect("diagnostics")
            .iter()
            .any(|diagnostic| diagnostic["code"] == "ZRYNA-M2012")
    );

    let fixed = MAIN
        .replace("get(1)", "get(true)")
        .replace("spare(): bool { return true; }", "spare(): i32 { return 3; }");
    let repaired =
        equivalent(&workspace, &mut warm, || request(4, Some(&fixed), Some(SIGNATURE_EDIT)));
    assert_eq!(repaired.public_signatures[1].result, Type::I32);
    assert!(repaired.ir_sha256.is_some());
    assert!(repaired.impact.reused.is_empty());
}

#[test]
fn incremental_rebinds_moved_spans_and_invalidates_import_rename_deletion_and_failures() {
    let workspace = Workspace::new();
    let mut warm = workspace.session();
    let _ = equivalent(&workspace, &mut warm, || request(1, None, None));
    let shifted = format!("// one extra line before entirely unchanged bodies\n{MAIN}");
    let moved = equivalent(&workspace, &mut warm, || request(2, Some(&shifted), None));
    assert_eq!(moved.impact.reused.len(), 4);

    let renamed = MAIN.replace("dep.zry", "renamed.zry");
    fs::rename(workspace.0.join("dep.zry"), workspace.0.join("renamed.zry"))
        .expect("rename import");
    let rename = equivalent(&workspace, &mut warm, || request(3, Some(&renamed), None));
    assert!(rename.impact.reused.is_empty());
    assert!(rename.ir_sha256.is_some());

    fs::remove_file(workspace.0.join("renamed.zry")).expect("delete import");
    let deleted = equivalent(&workspace, &mut warm, || request(4, Some(&renamed), None));
    assert!(deleted.ir_sha256.is_none());
    assert_eq!(deleted.retained_bytes, 0);

    fs::write(workspace.0.join("renamed.zry"), DEP).expect("restore import");
    let syntax_error = format!("{renamed}\n[\n");
    let failed = equivalent(&workspace, &mut warm, || request(5, Some(&syntax_error), None));
    assert!(failed.ir_sha256.is_none());
    let restored = equivalent(&workspace, &mut warm, || request(6, Some(&renamed), None));
    assert!(restored.impact.reused.is_empty());

    let invalid = warm.check(request(5, Some(MAIN), None), PROFILE, TARGET, true);
    assert!(matches!(invalid, Err(IncrementalError::Check(CheckError::Stale))));
    let clean = equivalent(&workspace, &mut warm, || request(7, Some(&renamed), None));
    assert_eq!(clean.impact.reused.len(), 4);
    let mut stale_document = request(8, Some(MAIN), None);
    stale_document.documents[0].version = 7;
    let outcome = warm.check(stale_document, PROFILE, TARGET, true);
    assert!(matches!(outcome, Err(IncrementalError::Check(CheckError::Stale))));

    let renamed_function = renamed.replace("relay", "namedRelay");
    let changed = equivalent(&workspace, &mut warm, || request(8, Some(&renamed_function), None));
    assert!(changed.impact.reused.is_empty());
    let removed = renamed_function.replace("export function spare(): bool { return true; }\n", "");
    let deleted = equivalent(&workspace, &mut warm, || request(9, Some(&removed), None));
    assert!(deleted.impact.reused.is_empty());
    assert_eq!(deleted.public_signatures.len(), 1);
}

#[test]
fn incremental_profile_and_target_switches_reject_like_cold_and_flush_reuse() {
    let workspace = Workspace::new();
    let mut warm = workspace.session();
    let _ = equivalent(&workspace, &mut warm, || request(1, None, None));
    for (revision, profile, target, error) in [
        (2, "data-ownership-v1", TARGET, IncrementalError::UnsupportedProfile),
        (4, PROFILE, "javascript", IncrementalError::UnsupportedTarget),
    ] {
        assert_eq!(
            workspace.session().check(request(revision, None, None), profile, target, false).err(),
            Some(error)
        );
        assert_eq!(
            warm.check(request(revision, None, None), profile, target, true).err(),
            Some(error)
        );
        let restored = equivalent(&workspace, &mut warm, || request(revision + 1, None, None));
        assert!(restored.impact.reused.is_empty());
    }
}

#[test]
fn incremental_retention_stops_at_the_function_and_byte_budgets() {
    use std::fmt::Write as _;
    use zryna_semantics::control_flow_v1::{MAX_CACHED_BYTES, MAX_CACHED_FUNCTIONS};

    let workspace = Workspace::new();
    let source = (0..MAX_CACHED_FUNCTIONS + 12).fold(String::new(), |mut source, index| {
        writeln!(source, "function extra{index}(): i32 {{ return {index}; }}")
            .expect("format fixture");
        source
    }) + "export function main(): i32 { return extra0(); }\n";
    let mut warm = workspace.session();
    let first = equivalent(&workspace, &mut warm, || request(1, Some(&source), None));
    assert!(first.ir_sha256.is_some());
    assert!(first.retained_bytes <= MAX_CACHED_BYTES);
    let next = equivalent(&workspace, &mut warm, || request(2, Some(&source), None));
    assert_eq!(next.impact.reused.len(), MAX_CACHED_FUNCTIONS);
    assert_eq!(next.impact.rechecked.len(), 13);
    assert!(next.retained_bytes <= MAX_CACHED_BYTES);
}
