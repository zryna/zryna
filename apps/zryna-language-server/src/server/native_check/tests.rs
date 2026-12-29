use std::{
    fs,
    path::PathBuf,
    thread,
    time::{Duration, Instant},
};

use serde_json::{Value, json};
use zryna_driver::diagnostic_sessions::native_checks::MAX_OVERLAY_BYTES;

use super::*;

#[test]
fn native_outgoing_revision_is_checked_at_write_and_checkout_can_cancel() {
    let (root, mut server) = editor_fixture("publication");
    let uri = "file:///workspace/main.zry";
    message(&mut server, &open(uri, SOURCE));
    let superseded = wait_for_editor(&mut server);
    message(
        &mut server,
        &json!({"jsonrpc":"2.0","method":"textDocument/didChange","params":{
            "textDocument":{"uri":uri,"version":2},"contentChanges":[{"text":SOURCE}]
        }}),
    );
    let mut bytes = Vec::new();
    for outgoing in superseded {
        server.write_outgoing(&mut bytes, outgoing).expect("suppressed stale notification");
    }
    assert!(bytes.is_empty());

    message(
        &mut server,
        &json!({"jsonrpc":"2.0","id":7,"method":"zryna/checkSaved",
        "params":{"entry":"main.zry"}}),
    );
    message(&mut server, &json!({"jsonrpc":"2.0","method":"$/cancelRequest","params":{"id":7}}));
    let output = server.finish_pending();
    let cancelled = output.iter().find(|item| item.value()["id"] == 7).expect("terminal response");
    assert_eq!(cancelled.value()["error"]["code"], -32800);
    drop(server);
    fs::remove_dir_all(root).expect("release all source authority");
}

#[test]
fn rejected_editor_update_preserves_admitted_publication() {
    let (root, mut server) = editor_fixture("admitted");
    let uri = "file:///workspace/main.zry";
    message(&mut server, &open(uri, SOURCE));
    let admitted = wait_for_editor(&mut server);
    let oversized = "x".repeat(MAX_OVERLAY_BYTES + 1);
    let rejected = dispatch(
        &mut server,
        &json!({"jsonrpc":"2.0","method":"textDocument/didChange","params":{
            "textDocument":{"uri":uri,"version":2},"contentChanges":[{"text":oversized}]
        }}),
    );
    assert_eq!(rejected[0].value()["params"]["message"], "invalid native check input");
    assert_eq!(server.documents[uri].version, 1);
    let rejected_uri = "file:///workspace/rejected.zry";
    let rejected = dispatch(&mut server, &open(rejected_uri, &oversized));
    assert_eq!(rejected[0].value()["params"]["message"], "invalid native check input");
    assert!(!server.documents.contains_key(rejected_uri));
    assert_eq!(server.entry_uri.as_deref(), Some(uri));

    let mut bytes = Vec::new();
    for output in admitted {
        server.write_outgoing(&mut bytes, output).expect("write admitted diagnostics");
    }
    let mut input = bytes.as_slice();
    let frame = crate::framing::read_frame(&mut input)
        .expect("valid frame")
        .expect("admitted revision remains visible");
    let published: Value = serde_json::from_slice(&frame).expect("notification");
    assert_eq!(published["method"], "zryna/publishNativeCheck");
    assert_eq!(published["params"]["documents"], json!([{"uri":uri,"version":1}]));
    drop(server);
    fs::remove_dir_all(root).expect("release all source authority");
}

#[test]
fn rejected_initial_open_does_not_hold_an_entry_or_connection() {
    let (root, mut server) = editor_fixture("rejected-open");
    let oversized = "x".repeat(MAX_OVERLAY_BYTES + 1);
    let rejected = dispatch(&mut server, &open("file:///workspace/rejected.zry", &oversized));
    assert_eq!(rejected[0].value()["params"]["message"], "invalid native check input");
    assert!(server.entry_uri.is_none());
    assert!(server.documents.is_empty());
    assert!(server.native.as_ref().expect("native checks").editor.is_none());

    let uri = "file:///workspace/main.zry";
    message(&mut server, &open(uri, SOURCE));
    let admitted = wait_for_editor(&mut server);
    assert_eq!(admitted[0].value()["params"]["check"]["graph"]["entry"], "main.zry");
    assert_eq!(server.entry_uri.as_deref(), Some(uri));
    drop(server);
    fs::remove_dir_all(root).expect("release all source authority");
}

#[test]
fn close_invalidates_old_publication_even_when_the_next_check_is_rejected() {
    let (root, mut server) = editor_fixture("close-rejected");
    let closed = "file:///workspace/main.zry";
    let remaining = "file:///workspace/other.zry";
    message(&mut server, &open(closed, SOURCE));
    message(&mut server, &open(remaining, SOURCE));
    let admitted = wait_for_editor(&mut server);
    assert_eq!(admitted[0].value()["params"]["documents"].as_array().expect("documents").len(), 2);
    server.native.as_mut().expect("native checks").revision = u64::MAX;

    let close = dispatch(
        &mut server,
        &json!({"jsonrpc":"2.0","method":"textDocument/didClose","params":{
            "textDocument":{"uri":closed}
        }}),
    );
    assert_eq!(close.len(), 2);
    assert_eq!(close[0].value()["params"], json!({"uri":closed,"version":1,"diagnostics":[]}));
    assert_eq!(close[1].value()["params"]["message"], "native check service is unavailable");
    assert!(!server.documents.contains_key(closed));
    assert_eq!(server.entry_uri.as_deref(), Some(remaining));
    assert!(server.native.as_ref().expect("native checks").editor.is_none());

    let mut bytes = Vec::new();
    for output in admitted {
        server.write_outgoing(&mut bytes, output).expect("suppress closed-document diagnostics");
    }
    assert!(bytes.is_empty());
    assert!(server.finish_pending().is_empty());
    drop(server);
    fs::remove_dir_all(root).expect("release all source authority");
}

const SOURCE: &str = "export function main(): i32 { return 1; }\n";

fn editor_fixture(label: &str) -> (PathBuf, Server<NativeOnly>) {
    let root = std::env::temp_dir()
        .canonicalize()
        .expect("temp root")
        .join(format!("zryna-check-{label}-{}", std::process::id()));
    fs::create_dir(&root).expect("fixture root");
    let mut server = Server::<NativeOnly>::new_native(&root).expect("native server");
    // The stdio process suite covers initialization and native workspace URI admission.
    server.initialized = true;
    server.profile = crate::server::AnalysisProfile::NativeCheck;
    server.root_uri = Some("file:///workspace".to_owned());
    (root, server)
}

fn open(uri: &str, text: &str) -> Value {
    json!({"jsonrpc":"2.0","method":"textDocument/didOpen","params":{
        "textDocument":{"uri":uri,"languageId":"zryna","version":1,"text":text}
    }})
}

fn wait_for_editor(server: &mut Server<NativeOnly>) -> Vec<Outgoing> {
    let started = Instant::now();
    loop {
        let output = server.finish_pending();
        if !output.is_empty() {
            return output;
        }
        assert!(started.elapsed() < Duration::from_secs(5));
        thread::sleep(Duration::from_millis(1));
    }
}

fn dispatch(server: &mut Server<NativeOnly>, value: &Value) -> Vec<Outgoing> {
    server.handle_bytes(value.to_string().as_bytes())
}

fn message(server: &mut Server<NativeOnly>, value: &Value) {
    assert!(server.handle_bytes(value.to_string().as_bytes()).is_empty());
}

#[test]
fn native_shutdown_replies_to_the_saved_check_before_acknowledging_shutdown() {
    let root = std::env::temp_dir()
        .canonicalize()
        .expect("temp root")
        .join(format!("zryna-check-shutdown-{}", std::process::id()));
    fs::create_dir(&root).expect("fixture root");
    let mut server = Server::<NativeOnly>::new_native(&root).expect("native server");
    server.initialized = true;
    server.profile = crate::server::AnalysisProfile::NativeCheck;
    message(
        &mut server,
        &json!({"jsonrpc":"2.0","id":7,"method":"zryna/checkSaved",
            "params":{"entry":"main.zry"}}),
    );

    let shutdown = json!({"jsonrpc":"2.0","id":8,"method":"shutdown"});
    let output = server.handle_bytes(shutdown.to_string().as_bytes());
    assert_eq!(output.len(), 2);
    assert_eq!(output[0].value()["id"], 7);
    assert_eq!(output[0].value()["error"]["code"], -32800);
    assert_eq!(output[1].value()["id"], 8);
    assert!(output[1].value().get("result").is_some_and(Value::is_null));
    let mut bytes = Vec::new();
    for outgoing in output {
        server.write_outgoing(&mut bytes, outgoing).expect("write terminal response");
    }
    message(&mut server, &json!({"jsonrpc":"2.0","method":"exit"}));
    assert!(server.should_exit());
    assert!(server.finish_pending().is_empty());

    drop(server);
    fs::remove_dir_all(root).expect("release all source authority");
}
