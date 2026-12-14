//! Exercise the source rejection and a supported spelling with both syntax providers.
#![forbid(unsafe_code)]

use serde_json::{Value, json};
use std::{fs, path::PathBuf, process::Command};

#[path = "fixtures/cli_runtime.rs"]
mod cli_runtime;
#[path = "fixtures/module_rejection.rs"]
mod module_rejection;

#[test]
fn rejected_module_expressions_point_to_source_syntax_before_runtime_setup() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .canonicalize()
        .expect("workspace root");
    let snapshot = module_rejection::snapshot();
    for profile in ["control-flow-v1", "data-ownership-v1", "bounded-generics-v1"] {
        for provider in ["native", "bootstrap"] {
            let stem = format!("guidance-{}-{profile}-{provider}", std::process::id());
            let bundle = root.join(".zryna/out").join(format!("{stem}.build"));
            let build = |source: &str| {
                let mut command = Command::new(env!("CARGO_BIN_EXE_zryna"));
                command
                    .current_dir(&root)
                    .args(["build", source, "--profile", profile, "--target", "webassembly"])
                    .args(["--name", &stem, "--json"]);
                if provider == "bootstrap" {
                    command
                        .args(["--provider", "bootstrap", "--node"])
                        .arg(cli_runtime::node_executable());
                }
                command.output().expect("build a module fixture")
            };
            let rejected = build("apps/zryna/tests/fixtures/grouped.zry");
            assert_eq!(rejected.status.code(), Some(3), "{profile} {provider}: {rejected:?}");
            let response: Value = serde_json::from_slice(&rejected.stdout).expect("JSON rejection");
            assert_eq!(response["ok"], false);
            assert!(response["manifest"].is_null());
            assert_eq!(response["results"], json!([]));
            assert_eq!(response["diagnostics"], snapshot["diagnostics"], "{profile} {provider}");
            let diagnostics = response["diagnostics"].as_array().expect("diagnostic list");
            assert_eq!(diagnostics.len(), 1);
            let diagnostic = &diagnostics[0];
            assert_eq!(diagnostic["code"], "ZRYNA-F1103");
            assert_eq!(diagnostic["primary"], json!({"kind": "global"}));
            let guidance = diagnostic["guidance"].as_str().expect("guidance");
            assert!(guidance.contains("syntax"), "{profile} {provider}: {guidance}");
            assert!(guidance.contains("profile"));
            assert!(guidance.contains("named imports") && guidance.contains("typed local"));
            assert!(!guidance.contains("Node") && !guidance.contains("TypeScript"));
            assert!(!bundle.try_exists().expect("check missing output"));

            let accepted = build("apps/zryna/tests/fixtures/named.zry");
            assert!(accepted.status.success(), "{profile} {provider}: {accepted:?}");
            let success: Value = serde_json::from_slice(&accepted.stdout).expect("JSON success");
            assert_eq!(success["ok"], true);
            assert_eq!(success["diagnostics"], json!([]));
            fs::remove_dir_all(bundle).expect("remove this test's successful bundle");
        }
    }
}
