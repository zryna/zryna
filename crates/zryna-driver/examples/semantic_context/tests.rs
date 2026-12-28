use std::{
    fs,
    path::PathBuf,
    sync::atomic::{AtomicUsize, Ordering},
};

use serde_json::{Value, json};

use super::{Failure, Query, parse, query};

const MAIN: &str = concat!(
    "import { score as fromMath } from \"./math.zry\";\r\n",
    "// score(8) is a comment, not a call.\r\n",
    "export function total(x: i32): i32 { return fromMath(x) + fromMath(x); }\r\n",
    "function score(x: i32): i32 { return x; }\r\n",
    "export function ready(): bool { return true; }\r\n",
);
const MATH: &str = concat!(
    "export function score(x: i32): i32 { return twice(x); }\n",
    "function twice(x: i32): i32 { return x + x; }\n",
);

pub(super) struct Workspace(PathBuf);

impl Workspace {
    pub(super) fn new() -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let dir = std::env::temp_dir().join(format!(
            "zryna-graph-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&dir).expect("fresh workspace");
        let workspace = Self(dir);
        workspace.write("main.zry", MAIN);
        workspace.write("math.zry", MATH);
        workspace
    }

    pub(super) fn write(&self, file: &str, content: &str) {
        fs::write(self.0.join(file), content).expect("write fixture");
    }

    pub(super) fn bytes(&self, options: &[&str]) -> Result<Vec<u8>, Failure> {
        let request = args(&[&["main.zry"][..], options].concat())?;
        query(&self.0, &request)
    }

    pub(super) fn graph(&self, options: &[&str]) -> Value {
        serde_json::from_slice(&self.bytes(options).expect("valid query")).expect("one graph")
    }
}

impl Drop for Workspace {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).expect("remove owned fixture");
    }
}

fn args(input: &[&str]) -> Result<Query, Failure> {
    parse(input.iter().map(|arg| (*arg).to_owned()))
}

#[test]
fn aliases_and_repeated_calls_resolve_to_verified_declarations() {
    let workspace = Workspace::new();
    let full = workspace.graph(&[]);
    assert_eq!(full["format"], "zryna.semantic-context.v1");
    assert_eq!(full["entry"], "main.zry");
    assert_eq!(full["modules"][1]["path"], "math.zry");
    assert_eq!(full["functions"].as_array().expect("list").len(), 5);
    let first = &full["functions"][0];
    assert_eq!(first["id"], json!([0, 0]));
    assert_eq!(first["name"], "total");
    assert_eq!(first["params"], json!(["i32"]));
    assert_eq!(first["result"], "i32");
    assert_eq!(first["entryExport"], true);
    let start = MAIN.find("export function total").expect("declaration");
    let end = MAIN[start..].find('}').expect("end") + start + 1;
    assert_eq!(first["span"], json!([start, end]));
    assert_eq!(first["calls"], json!([[1, 0]]));
    let local = &full["functions"][1];
    assert_eq!(local["name"], "score");
    assert_eq!(local["callers"], json!([]));
    assert_eq!(full["functions"][2]["result"], "bool");
    let imported = &full["functions"][3];
    assert_eq!(imported["name"], "score");
    assert_eq!(imported["entryExport"], false);
    assert_eq!(imported["callers"], json!([[0, 0]]));
    assert_eq!(imported["calls"], json!([[1, 1]]));
    assert_eq!(full["functions"][4]["callers"], json!([[1, 0]]));
}

#[test]
fn focus_keeps_only_incident_edges_and_their_endpoints() {
    let workspace = Workspace::new();
    let full = workspace.bytes(&[]).expect("full graph");
    let options = ["--focus", "main.zry::total"];
    let focused = workspace.bytes(&options).expect("focus");
    assert!(focused.len() < full.len());
    let graph = workspace.graph(&options);
    let nodes = graph["functions"].as_array().expect("functions");
    assert_eq!(graph["focus"], json!([0, 0]));
    assert_eq!(nodes.len(), 2);
    assert_eq!(nodes[1]["id"], json!([1, 0]));
    assert_eq!(nodes[1]["calls"], json!([]));
    assert_eq!(nodes[1]["callers"], json!([[0, 0]]));
    let middle = workspace.graph(&["--focus", "math.zry::score"]);
    assert_eq!(middle["functions"].as_array().expect("functions").len(), 3);
    let isolated = workspace.graph(&["--focus", "main.zry::score"]);
    assert_eq!(isolated["modules"].as_array().expect("modules").len(), 1);
    assert_eq!(isolated["functions"].as_array().expect("functions").len(), 1);
    assert_eq!(
        workspace.bytes(&["--focus", "main.zry::fromMath"]).expect_err("alias").error,
        "unknown-function"
    );
}

#[test]
fn revision_tracks_unshown_dependencies_and_excludes_unrelated_files() {
    let workspace = Workspace::new();
    let initial = workspace.bytes(&[]).expect("full graph");
    let original = workspace.graph(&[]);
    let hash = original["revision"].as_str().expect("digest");
    assert_eq!(hash.len(), 64);
    workspace.write("other.zry", "invalid unselected file");
    assert_eq!(workspace.bytes(&["--revision", hash]).expect("same snapshot"), initial);
    workspace.write("math.zry", &MATH.replace("x + x", "x - x"));
    let focused = ["--focus", "main.zry::ready"];
    assert_ne!(workspace.graph(&focused)["revision"], hash);
    let error = workspace
        .bytes(&["--revision", hash, "--focus", "main.zry::ready"])
        .expect_err("stale selection");
    assert_eq!(error.error, "stale-revision");
}

#[test]
fn exact_wire_budget_includes_newline_and_never_truncates() {
    let workspace = Workspace::new();
    let full = workspace.bytes(&[]).expect("complete");
    assert_eq!(full.last(), Some(&b'\n'));
    let exact = full.len().to_string();
    assert_eq!(workspace.bytes(&["--max-bytes", &exact]).expect("exact"), full);
    let small = (full.len() - 1).to_string();
    assert_eq!(
        workspace.bytes(&["--max-bytes", &small]).expect_err("small").error,
        "response-too-large"
    );
}

#[test]
fn invalid_paths_and_options_reject_before_querying() {
    for input in [
        vec![],
        vec!["../main.zry"],
        vec!["/outside.zry"],
        vec!["file.txt"],
        vec!["main.zry", "--focus", "unqualified"],
        vec!["main.zry", "--focus", "../main.zry::x"],
        vec!["main.zry", "--revision", "bad"],
        vec!["main.zry", "--max-bytes", "255"],
        vec!["main.zry", "--max-bytes", "65537"],
        vec!["main.zry", "--max-bytes", "512", "--max-bytes", "512"],
        vec!["main.zry", "--target", "native"],
    ] {
        assert!(args(&input).is_err(), "{input:?}");
    }
}

#[test]
fn invalid_source_or_hidden_semantic_error_is_never_a_graph() {
    let workspace = Workspace::new();
    for invalid in [
        "export function score(",
        "export function score(x: i32): i32 { return true; }",
        "export function score(x: i32): i32 { return score(x); }",
        "export function renamed(x: i32): i32 { return x; }",
    ] {
        workspace.write("math.zry", invalid);
        let failure = workspace.bytes(&["--focus", "main.zry::ready"]).expect_err("invalid");
        assert_eq!(failure.error, "source-rejected");
        assert!(failure.diagnostic.is_some());
    }
}

#[cfg(unix)]
#[test]
fn linked_dependencies_are_denied() {
    let workspace = Workspace::new();
    let dep = workspace.0.join("math.zry");
    fs::rename(&dep, workspace.0.join("original.zry")).expect("move fixture");
    std::os::unix::fs::symlink("original.zry", dep).expect("fixture link");
    assert_eq!(workspace.bytes(&[]).expect_err("linked source").error, "source-rejected");
}
