use serde_json::{Value, json};

use super::tests::Workspace;

const M3_ENTRY: &str =
    include_str!("../../../../tests/m3-fixtures/conformance/owned-aggregate.zry");
const M3_BODY: &str =
    include_str!("../../../../tests/m3-fixtures/conformance/owned-aggregate-body.zry");
const M7_ENTRY: &str = include_str!("fixtures/generic/main.zry");
const M7_BODY: &str = include_str!("fixtures/generic/values.zry");
const M3: &[&str] = &["--profile", "data-ownership-v1"];
const M7: &[&str] = &["--profile", "bounded-generics-v1"];

fn ownership_fixture() -> Workspace {
    let workspace = Workspace::new();
    workspace.write(
        "main.zry",
        &M3_ENTRY
            .replace("{ aggregate }", "{ aggregate as total }")
            .replace("return aggregate()", "return total()"),
    );
    workspace.write("math.zry", M3_BODY);
    workspace
}

fn generics_fixture() -> Workspace {
    let workspace = Workspace::new();
    workspace.write("main.zry", M7_ENTRY);
    workspace.write("values.zry", M7_BODY);
    workspace
}

fn rows<'a>(document: &'a Value, key: &str) -> &'a [Value] {
    document[key].as_array().expect("verified rows")
}

#[test]
fn explicit_control_flow_keeps_original_wire_bytes() {
    let workspace = Workspace::new();
    assert_eq!(
        workspace.bytes(&[]).expect("old input"),
        workspace.bytes(&["--profile", "control-flow-v1"]).expect("explicit control flow")
    );
    assert_eq!(
        workspace.bytes(&["--profile", "i32-v1"]).expect_err("unsupported profile").error,
        "unsupported-profile"
    );
    assert_eq!(
        workspace
            .bytes(&["--profile", "control-flow-v1", "--profile", M3[1]])
            .expect_err("duplicate")
            .error,
        "invalid-arguments"
    );
}

#[test]
fn ownership_profile_reports_the_resolved_move_and_initialization() {
    let workspace = ownership_fixture();
    let graph = workspace.graph(M3);
    assert_eq!(graph["format"], "zryna.semantic-context.ownership.v1");
    assert_eq!(graph["profile"], M3[1]);
    assert_eq!(graph["modules"][1]["path"], "math.zry");
    let functions = rows(&graph, "functions");
    assert_eq!(functions.len(), 2);
    assert_eq!(functions[0]["calls"], json!([[1, 0]]));
    assert_eq!(functions[1]["name"], "aggregate");
    assert_eq!(functions[1]["callers"], json!([[0, 0]]));
    assert_eq!(functions[1]["entryExport"], false);
    assert_eq!(functions[1]["result"]["kind"], "i32");
    let facts = rows(&functions[1], "ownership");
    let transfer =
        facts.iter().find(|fact| fact["kind"] == "move-from-place").expect("verified move");
    let start = transfer["span"][0].as_u64().expect("start") as usize;
    let end = transfer["span"][1].as_u64().expect("end") as usize;
    assert_eq!(&M3_BODY[start..end], "copied");
    assert!(transfer["places"][0].is_u64());
    let destination = facts
        .iter()
        .find(|fact| fact["kind"] == "initialize-place" && fact["values"][0] == transfer["result"])
        .expect("destination initialized by the moved value");
    assert_ne!(destination["places"], transfer["places"]);
    let source = rows(&functions[1], "places")
        .iter()
        .find(|place| place["id"] == transfer["places"][0])
        .expect("source place");
    assert_eq!(source["ty"]["declaration"], json!([1, 0]));
    assert_eq!(graph["dataDefinitions"][0]["name"], "TextPair");
    assert_eq!(
        workspace
            .bytes(&[M3[0], M3[1], "--focus", "main.zry::total"])
            .expect_err("alias is not a definition")
            .error,
        "unknown-function"
    );
}

#[test]
fn ownership_reports_loans_only_after_complete_verification() {
    let workspace = Workspace::new();
    workspace
        .write("main.zry", include_str!("../../../../tests/m3-fixtures/conformance/borrow.zry"));
    let accepted = workspace.graph(M3);
    let facts = rows(&accepted["functions"][0], "ownership");
    let begin = facts.iter().find(|fact| fact["kind"] == "begin-borrow").expect("loan");
    assert_eq!(begin["access"], "exclusive");
    assert!(
        facts.iter().any(|fact| fact["kind"] == "end-borrow" && fact["borrow"] == begin["borrow"])
    );

    workspace.write(
        "main.zry",
        concat!(
            "export function score(): i32 { let root: i32 = 7; ",
            "const first: BorrowMut<i32> = borrowMut(root); ",
            "const second: Borrow<i32> = borrow(root); return second; }",
        ),
    );
    let rejected = workspace.bytes(M3).expect_err("conflicting loans");
    assert_eq!(rejected.error, "source-rejected");
    assert_eq!(rejected.diagnostic.as_deref(), Some("ZRYNA-M3017"));
}

#[test]
fn generics_preserve_specialization_identity_and_original_declaration() {
    let workspace = generics_fixture();
    let graph = workspace.graph(&[M7[0], M7[1], "--max-bytes", "65536"]);
    assert_eq!(graph["format"], "zryna.semantic-context.generics.v1");
    assert_eq!(graph["profile"], M7[1]);
    assert_eq!(graph["modules"][1]["path"], "values.zry");
    let definitions = rows(&graph, "definitions");
    let original = definitions.iter().find(|row| row["id"] == json!([1, 0])).expect("template");
    assert_eq!(original["name"], "identity");
    assert!(definitions.iter().any(|row| row["id"][0] == 0 && row["name"] == "identity"));
    assert_eq!(original["typeParameters"], 1);
    assert_eq!(original["sourceExport"], true);
    let instances = rows(&graph, "instances");
    let i32_row = instances
        .iter()
        .find(|row| row["definition"] == original["id"] && row["typeArguments"][0]["kind"] == "i32")
        .expect("closed i32 instance");
    let bool_row = instances
        .iter()
        .find(|row| {
            row["definition"] == original["id"] && row["typeArguments"][0]["kind"] == "bool"
        })
        .expect("closed bool instance");
    assert_ne!(i32_row["id"], bool_row["id"]);
    for (kind, row) in [("bool", bool_row), ("i32", i32_row)] {
        assert_eq!(row["params"][0]["kind"], kind);
        assert_eq!(row["result"]["kind"], kind);
        assert_eq!(row["entryExport"], false);
        assert!(!rows(row, "callers").is_empty());
        for caller in rows(row, "callers") {
            let caller =
                instances.iter().find(|candidate| candidate["id"] == *caller).expect("caller");
            assert!(rows(caller, "calls").contains(&row["id"]));
        }
    }
    let focused = workspace.graph(&[M7[0], M7[1], "--focus", "values.zry::identity"]);
    assert_eq!(focused["focus"], original["id"]);
    assert!(rows(&focused, "instances").len() < instances.len());
    assert_eq!(
        workspace
            .bytes(&[M7[0], M7[1], "--focus", "main.zry::relay"])
            .expect_err("alias is not a definition")
            .error,
        "unknown-function"
    );
}

#[test]
fn generic_rejection_is_not_a_partial_graph() {
    let workspace = generics_fixture();
    workspace.write("main.zry", &M7_ENTRY.replace("relay<bool>", "relay<bool, i32>"));
    let rejected = workspace.bytes(M7).expect_err("wrong type arity");
    assert_eq!(rejected.error, "source-rejected");
    assert!(rejected.diagnostic.is_some());

    workspace
        .write("main.zry", "export function expose(): Option<i32> { return Option.none<i32>(); }");
    assert_eq!(workspace.bytes(M7).expect_err("aggregate host export").error, "source-rejected");
}

#[test]
fn a_checked_unused_template_does_not_invent_an_instance() {
    let workspace = Workspace::new();
    workspace.write(
        "main.zry",
        "export function unused<T extends ZrynaValue>(value: T): T { return value; }",
    );
    let selected = workspace.graph(&[M7[0], M7[1], "--focus", "main.zry::unused"]);
    assert_eq!(selected["focus"], json!([0, 0]));
    assert_eq!(selected["definitions"][0]["name"], "unused");
    assert!(rows(&selected, "instances").is_empty());
}

#[test]
fn a_revision_does_not_transfer_between_profiles() {
    let workspace = Workspace::new();
    workspace.write("main.zry", "export function score(value: i32): i32 { return value; }");
    let m2 = workspace.graph(&[]);
    let m3 = workspace.graph(M3);
    let m7 = workspace.graph(M7);
    assert_ne!(m2["revision"], m3["revision"]);
    assert_ne!(m3["revision"], m7["revision"]);
    assert_ne!(m2["revision"], m7["revision"]);
    let other = m3["revision"].as_str().expect("M3 revision");
    assert_eq!(
        workspace
            .bytes(&[M7[0], M7[1], "--revision", other])
            .expect_err("foreign profile revision")
            .error,
        "stale-revision"
    );
}

#[test]
fn profile_revisions_and_output_budgets_are_exact() {
    for (workspace, profile, dependency, contents, edit) in [
        (ownership_fixture(), M3, "math.zry", M3_BODY, ("29", "30")),
        (
            generics_fixture(),
            M7,
            "values.zry",
            M7_BODY,
            ("return value;", "return value; // edited\n"),
        ),
    ] {
        let normal = [profile[0], profile[1], "--max-bytes", "65536"];
        let full = workspace.bytes(&normal).expect("full");
        assert_eq!(full.last(), Some(&b'\n'));
        assert_eq!(workspace.bytes(&normal).expect("repeated"), full);
        let exact = full.len().to_string();
        assert_eq!(
            workspace.bytes(&[profile[0], profile[1], "--max-bytes", &exact]).expect("exact"),
            full
        );
        let short = (full.len() - 1).to_string();
        assert_eq!(
            workspace
                .bytes(&[profile[0], profile[1], "--max-bytes", &short])
                .expect_err("short")
                .error,
            "response-too-large"
        );
        let document: Value = serde_json::from_slice(&full).expect("graph");
        let hash = document["revision"].as_str().expect("revision");
        workspace.write(dependency, &contents.replace(edit.0, edit.1));
        assert_eq!(
            workspace
                .bytes(&[profile[0], profile[1], "--revision", hash])
                .expect_err("dependency changed")
                .error,
            "stale-revision"
        );
    }
}
