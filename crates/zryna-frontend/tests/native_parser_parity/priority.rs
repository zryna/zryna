//! The first four modules are identical across these six boundary projects.
//! Only the last module and the expected diagnostic vary with the precedence case.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use zryna_source::{SourceFileInput, UntrustedSpan};

const PRIORITY_PROJECTS: &str = include_str!("priority-project-corpus.json");

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Projects {
    shared_files: [SourceFileInput; 4],
    cases: [Case; 6],
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Case {
    name: String,
    version: u32,
    files: [SourceFileInput; 1],
    response: Response,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Response {
    error: Rejection,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Rejection {
    code: String,
    message: String,
    span: Option<UntrustedSpan>,
}

pub(super) fn frozen_projects() -> Vec<Value> {
    priority_projects(PRIORITY_PROJECTS).expect("frozen project boundaries")
}

fn priority_projects(text: &str) -> Result<Vec<Value>, &'static str> {
    let projects: Projects = serde_json::from_str(text).map_err(|_| "invalid project shape")?;
    // Reject positional encodings and omitted null spans that the typed reader also accepts.
    let input: Value = serde_json::from_str(text).map_err(|_| "invalid project data")?;
    if json!(projects) != input {
        return Err("noncanonical project shape");
    }
    for (index, file) in projects.shared_files.iter().enumerate() {
        if file.path != format!("src/p{index:02}.zry") || file.text.is_empty() {
            return Err("invalid shared module");
        }
    }
    let names = [
        "v4-project-aggregate-before-later-depth",
        "v4-project-child-depth-before-aggregate",
        "v4-project-struct-aggregate-before-child-depth",
        "v4-project-enum-aggregate-before-later-depth",
        "v4-project-enum-child-depth-before-aggregate",
        "v4-project-struct-generic-field-aggregate-before-child-depth",
    ];
    let mut expanded = Vec::new();
    for (case, name) in projects.cases.into_iter().zip(names) {
        let [last] = case.files;
        let error = &case.response.error;
        if case.name != name
            || case.version != 4
            || error.code.is_empty()
            || error.message.is_empty()
        {
            return Err("invalid priority project");
        }
        if last.path != "src/p04.zry" || last.text.is_empty() {
            return Err("invalid final module");
        }
        let files = projects.shared_files.iter().chain([&last]).collect::<Vec<_>>();
        expanded.push(json!({
            "name": case.name, "version": case.version, "files": files, "response": case.response
        }));
    }
    Ok(expanded)
}

#[test]
fn priority_projects_reject_missing_reordered_or_ambiguous_inputs() {
    let original: Value = serde_json::from_str(PRIORITY_PROJECTS).expect("project fixture");
    let expanded = priority_projects(PRIORITY_PROJECTS).expect("complete projects");
    for (index, case) in expanded.iter().enumerate() {
        let files = case["files"].as_array().expect("expanded files");
        assert_eq!(&files[..4], original["shared_files"].as_array().expect("shared files"));
        assert_eq!(files[4], original["cases"][index]["files"][0]);
        assert_eq!(case["response"], original["cases"][index]["response"]);
    }
    let mut extra = original.clone();
    extra["cases"][0]["text"] = json!("ambiguous");
    assert!(priority_projects(&extra.to_string()).is_err());
    for (path, value) in [
        ("/shared_files", json!([])),
        ("/shared_files/1/path", json!("src/p00.zry")),
        ("/shared_files/2/text", Value::Null),
        ("/shared_files/0", json!(["src/p00.zry", "source"])),
        ("/cases/0/name", original["cases"][1]["name"].clone()),
        ("/cases/0/version", json!(3)),
        ("/cases/0/files/0/path", json!("src/p03.zry")),
        ("/cases/0/files", json!([])),
        ("/cases/0/files", original["shared_files"].clone()),
        ("/cases/0/response", Value::Null),
        ("/cases/0/response", json!({"error": {}})),
        ("/cases/0/response/error", json!({"code":"x","message":"x"})),
        ("/cases/0/response/error/message", json!("")),
        ("/cases/1/response/error/span", json!({"file":4})),
        ("/cases/1/response/error/span", json!([4, 40, 24242])),
    ] {
        let mut invalid = original.clone();
        *invalid.pointer_mut(path).expect("known input field") = value;
        assert!(priority_projects(&invalid.to_string()).is_err(), "{path}");
    }
}
