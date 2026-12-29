use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use serde_json::{Value, json};

use super::{CheckDocument, CheckError, CheckRequest, CheckService, MAX_CLIENTS, check_cold};

static NEXT_DIR: AtomicUsize = AtomicUsize::new(0);

const MAIN: &str = "import { value as get } from \"./helper.zry\";\nexport function main(): i32 { return get(); }\n";
const HELPER: &str = "export function value(): i32 { return 7; }\n";
const INVALID: &str = "export function main(): i32 { return missing(); }\n";

struct Workspace(PathBuf);

impl Workspace {
    fn new() -> Self {
        let path = std::env::temp_dir().canonicalize().expect("local temp root").join(format!(
            "zryna-native-check-{}-{}",
            std::process::id(),
            NEXT_DIR.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&path).expect("new test workspace");
        fs::write(path.join("main.zry"), MAIN).expect("entry file");
        fs::write(path.join("helper.zry"), HELPER).expect("helper file");
        Self(path)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for Workspace {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn request(revision: u64, text: Option<&str>) -> CheckRequest {
    CheckRequest {
        revision,
        entry: "main.zry".to_owned(),
        documents: text
            .into_iter()
            .map(|text| CheckDocument {
                path: "main.zry".to_owned(),
                version: revision,
                text: text.to_owned(),
            })
            .collect(),
    }
}

#[test]
fn native_checks_share_an_exact_warm_result_between_independent_clients() {
    let workspace = Workspace::new();
    let standalone = check_cold(workspace.path(), request(1, None)).expect("cold check");
    let service = CheckService::start(workspace.path()).expect("service");
    let mut editor = service.connect().expect("editor connection");
    let mut checkout = service.connect().expect("checkout connection");
    editor.submit(request(1, Some(MAIN))).expect("editor's exact saved contents");
    let first = editor.wait().expect("editor result");
    checkout.submit(request(1, None)).expect("saved checkout check");
    let second = checkout.wait().expect("checkout result");
    assert_eq!(standalone, first);
    assert!(Arc::ptr_eq(&first, &second), "same authenticated cache result");
    let checked: Value = serde_json::from_str(&first).expect("normalized output");
    assert_eq!(checked["graph"]["modules"], json!(["helper.zry", "main.zry"]));
    assert_eq!(checked["graph"]["calls"], json!([[[1, 0], [0, 0]]]));
    assert_eq!(checked["report"]["diagnostics"], json!([]));

    fs::write(workspace.path().join("helper.zry"), "export function value(): i32 { return 8; }\n")
        .expect("edit saved dependency");
    checkout.submit(request(2, None)).expect("changed saved checkout check");
    let changed: Value =
        serde_json::from_str(&checkout.wait().expect("changed result")).expect("normalized output");
    assert_ne!(checked["graph"]["revision"], changed["graph"]["revision"]);
    assert_eq!(checked["graph"]["calls"], changed["graph"]["calls"]);
}

#[test]
fn native_checks_rapid_edits_undo_cancellation_and_invalid_input_never_replay() {
    let workspace = Workspace::new();
    let host = CheckService::start(workspace.path()).expect("service");
    let mut editor = host.connect().expect("editor");
    editor.submit(request(1, Some(MAIN))).expect("start");
    let initial = editor.wait().expect("initial");
    editor.submit(request(2, Some(INVALID))).expect("start edit");
    let invalid = editor.wait().expect("source diagnostics");
    let report: Value = serde_json::from_str(&invalid).expect("structured result");
    assert!(report["graph"].is_null());
    assert_eq!(report["report"]["diagnostics"][0]["location"]["path"], "main.zry");
    let cold_invalid =
        check_cold(workspace.path(), request(1, Some(INVALID))).expect("cold diagnostic");
    assert_eq!(invalid, cold_invalid);
    for revision in 3..12 {
        editor.submit(request(revision, Some(INVALID))).expect("supersede");
    }
    editor.submit(request(12, Some(MAIN))).expect("undo");
    assert_eq!(initial, editor.wait().expect("latest result"));
    assert_eq!(editor.submit(request(11, None)), Err(CheckError::Stale));
    let mut stale_document = request(13, Some(INVALID));
    stale_document.documents[0].version = 12;
    assert_eq!(editor.submit(stale_document), Err(CheckError::Stale));
    let mut invalid_path = request(13, None);
    invalid_path.entry = "../main.zry".to_owned();
    assert_eq!(editor.submit(invalid_path), Err(CheckError::InvalidInput));
    editor.submit(request(13, Some(INVALID))).expect("cancelled edit");
    editor.cancel();
    assert!(editor.poll().is_none());
    assert_eq!(editor.wait(), Err(CheckError::Unavailable));
}

#[test]
fn native_checks_capacity_close_timeout_shutdown_and_restart() {
    let workspace = Workspace::new();
    assert!(matches!(
        CheckService::start(&workspace.path().join("missing")),
        Err(CheckError::Unavailable)
    ));
    let short = CheckService::start_with_deadline(workspace.path(), Duration::ZERO).expect("short");
    let mut client = short.connect().expect("client");
    client.submit(request(1, None)).expect("submit");
    assert_eq!(client.wait(), Err(CheckError::Timeout));
    drop(short);
    assert_eq!(client.submit(request(2, None)), Err(CheckError::Unavailable));

    let host = CheckService::start(workspace.path()).expect("restarted");
    let mut clients = (0..MAX_CLIENTS).map(|_| host.connect().expect("slot")).collect::<Vec<_>>();
    assert!(matches!(host.connect(), Err(CheckError::Busy)));
    let mut client = clients.pop().expect("one client");
    client.submit(request(1, None)).expect("active");
    drop(client);
    let mut fresh = host.connect().expect("released slot");
    fresh.submit(request(1, None)).expect("independent generation");
    assert!(fresh.wait().is_ok());
}

#[test]
fn native_checks_evict_old_results_and_remove_all_results_of_closed_client() {
    let workspace = Workspace::new();
    let host = CheckService::start(workspace.path()).expect("host");
    let mut owner = host.connect().expect("owner");
    let mut observer = host.connect().expect("observer");
    owner.submit(request(1, None)).expect("first");
    let original = owner.wait().expect("first result");
    for revision in 2..=5 {
        let text = format!("export function main(): i32 {{ return {revision}; }}\n");
        owner.submit(request(revision, Some(&text))).expect("fill cache");
        owner.wait().expect("cache fill result");
    }
    owner.submit(request(6, None)).expect("evicted original");
    let replacement = owner.wait().expect("replacement result");
    assert_eq!(original, replacement);
    assert!(!Arc::ptr_eq(&original, &replacement), "four-entry eviction");
    observer.submit(request(1, None)).expect("observer");
    assert!(Arc::ptr_eq(&replacement, &observer.wait().expect("shared result")));
    drop(owner);
    observer.submit(request(2, None)).expect("check after owner closed");
    let after_close = observer.wait().expect("fresh result");
    assert_eq!(replacement, after_close);
    assert!(!Arc::ptr_eq(&replacement, &after_close), "closing removed owned cache state");
}
