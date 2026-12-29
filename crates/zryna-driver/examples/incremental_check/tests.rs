use std::{fs, path::PathBuf};

use super::*;

struct Workspace(PathBuf);

impl Workspace {
    fn new(case: &str) -> Self {
        let root = env::temp_dir().canonicalize().expect("temporary root");
        let path = root.join(format!("zryna-incremental-example-{}-{case}", std::process::id()));
        fs::create_dir(&path).expect("fresh test workspace");
        Self(path)
    }

    fn write(&self, path: &str, text: &str) {
        fs::write(self.0.join(path), text).expect("write fixture source");
    }
}

impl Drop for Workspace {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).expect("remove test workspace");
    }
}

fn request(revision: u64) -> Request {
    Request {
        revision,
        entry: "main.zry".to_owned(),
        documents: Vec::new(),
        profile: None,
        target: None,
    }
}

#[test]
fn saved_changes_between_checks_do_not_implicate_body_reuse() {
    let root = Workspace::new("edited");
    root.write(
        "main.zry",
        "import { value } from \"./dep.zry\";\nexport function main(): i32 { return value(); }\n",
    );
    root.write("dep.zry", "export function value(): i32 { return 1; }\n");
    let mut warm = IncrementalSession::start(&root.0).expect("warm session");
    let mut cold = IncrementalSession::start(&root.0).expect("cold session");
    assert_eq!(
        request(1).check(&mut warm, true).compare(&request(1).check(&mut cold, false)),
        Comparison::Matched
    );

    let first_capture = request(2).check(&mut warm, true);
    assert!(!first_capture.outcome.as_ref().expect("warm result").impact.reused.is_empty());
    root.write("dep.zry", "export function value(): i32 { return 2; }\n");
    let second_capture = request(2).check(&mut cold, false);
    let comparison = first_capture.compare(&second_capture);
    assert_eq!(comparison, Comparison::SourceChanged);
    assert_eq!(comparison.matched(), None);

    assert_eq!(
        request(3).check(&mut warm, true).compare(&request(3).check(&mut cold, false)),
        Comparison::Matched
    );
}

#[test]
fn unconfirmed_capture_is_not_a_matching_source_revision() {
    let root = Workspace::new("unconfirmed");
    let mut output = Vec::new();
    let request = b"{\"revision\":1,\"entry\":\"main.zry\"}\n";
    assert!(
        !run(&root.0, Mode::Compare, request.as_slice(), &mut output).expect("comparison report")
    );
    let result: Value = serde_json::from_slice(&output).expect("one report line");
    assert!(result["source_revision"].is_null());
    assert_eq!(result["comparison"]["status"], "source-unconfirmed");
    assert!(result["comparison"]["matched"].is_null());
    assert_eq!(result["comparison"]["incorrect_reuse"], false);
}

#[test]
fn identical_rejections_are_not_equal_for_different_captured_bytes() {
    let root = Workspace::new("rejected-edits");
    let source = "export function main(): i32 { return false; }\n";
    root.write("main.zry", source);
    let mut warm = IncrementalSession::start(&root.0).expect("warm session");
    let mut cold = IncrementalSession::start(&root.0).expect("cold session");
    let old = request(1).check(&mut warm, true);
    root.write("main.zry", &format!("{source}// later edit\n"));
    let current = request(1).check(&mut cold, false);
    let old_result = old.outcome.as_ref().expect("first source rejection");
    let current_result = current.outcome.as_ref().expect("second source rejection");
    assert!(old_result.ir_sha256.is_none());
    assert_eq!(old_result.result, current_result.result);
    assert_ne!(old_result.source_revision, current_result.source_revision);
    assert_eq!(old.compare(&current), Comparison::SourceChanged);
}
