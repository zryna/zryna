use super::*;

#[path = "priority.rs"]
mod priority;

fn frozen_cases() -> Vec<Value> {
    let ordinary = |text: &str| serde_json::from_str::<Vec<Value>>(text).expect("frozen corpus");
    let mut cases = [
        ordinary(include_str!("corpus.json")),
        ordinary(include_str!("depth-corpus.json")),
        ordinary(include_str!("project-corpus.json")),
        ordinary(include_str!("call-depth-corpus.json")),
        ordinary(include_str!("priority-corpus.json")),
        priority::frozen_projects(),
        ordinary(include_str!("count-order-corpus.json")),
        ordinary(include_str!("review-corpus.json")),
    ]
    .into_iter()
    .flatten()
    .collect::<Vec<_>>();
    restore_shared_sources(&mut cases).expect("frozen v3/v4 sources");
    // One frozen response serves the two independently retained diagnostic-limit sources.
    let response = cases
        .iter()
        .find(|case| case["name"] == "v2-parse-diagnostic-limit-256")
        .expect("frozen canonical diagnostic-limit case")
        .get("response")
        .expect("frozen canonical diagnostic-limit response")
        .clone();
    let duplicate = cases
        .iter_mut()
        .find(|case| case["name"] == "v2-parse-diagnostic-limit-257")
        .expect("frozen duplicate diagnostic-limit case");
    let reference = duplicate
        .as_object_mut()
        .expect("frozen diagnostic-limit object")
        .remove("response_ref")
        .expect("explicit frozen diagnostic-limit reference");
    assert_eq!(reference, "v2-parse-diagnostic-limit-256");
    assert!(duplicate.get("response").is_none(), "one frozen response representation");
    duplicate["response"] = response;
    let mut names = std::collections::BTreeSet::new();
    for case in &cases {
        assert!(case.get("response_ref").is_none(), "no unresolved frozen response reference");
        assert!(
            names.insert(case["name"].as_str().expect("stable case identity")),
            "duplicate corpus identity"
        );
    }
    assert_eq!(cases.len(), 428, "complete combined frozen inventory");
    cases
}

pub(super) fn pinned_provider_matches_frozen_diagnostic_corpus() {
    let cases = frozen_cases();
    assert_eq!(cases.len(), 428, "complete frozen diagnostic inventory");
    for version in 2..=4 {
        let selected = cases
            .iter()
            .filter(|case| case["version"] == version && case.get("text").is_some())
            .collect::<Vec<_>>();
        let texts = selected
            .iter()
            .map(|case| case["text"].as_str().expect("source").to_owned())
            .collect::<Vec<_>>();
        let responses = provider::responses(version, &texts);
        for (case, response) in selected.into_iter().zip(responses) {
            assert_eq!(response, case["response"], "{}: exact pinned receipt", case["name"]);
        }
    }
    for case in cases.iter().filter(|case| case.get("files").is_some()) {
        let version =
            u32::try_from(case["version"].as_u64().expect("version")).expect("version range");
        let files =
            case_sources(case).into_iter().map(|file| (file.path, file.text)).collect::<Vec<_>>();
        assert_eq!(
            provider::project_response(version, &files),
            case["response"],
            "{}: pinned multi-file receipt",
            case["name"]
        );
    }
    frozen_recovery_and_rejections_match_exact_provider_diagnostics();
}

#[test]
fn frozen_recovery_and_rejections_match_exact_provider_diagnostics() {
    let cases = frozen_cases();
    let mut failures = Vec::new();
    for case in &cases {
        let name = case["name"].as_str().expect("case identity");
        let sources = SourceMap::build(case_sources(case)).expect("source authority");
        let lexed = lex(&sources).expect("bounded tokens");
        let version =
            u32::try_from(case["version"].as_u64().expect("protocol")).expect("version range");
        let native = candidate(version, &sources, &lexed);
        if native != case["response"] {
            failures.push(format!("{name}:\nnative {native}\nworker {}", case["response"]));
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

fn case_sources(case: &Value) -> Vec<SourceFileInput> {
    if let Some(files) = case.get("files") {
        files
            .as_array()
            .expect("case file inventory")
            .iter()
            .map(|file| SourceFileInput {
                path: file["path"].as_str().expect("file path").to_owned(),
                text: file["text"].as_str().expect("file source").to_owned(),
            })
            .collect()
    } else {
        vec![SourceFileInput {
            path: "src/main.zry".to_owned(),
            text: case["text"].as_str().expect("case source").to_owned(),
        }]
    }
}

// These pairs share only their exact input. Each protocol retains its own expected response.
const SHARED_INPUTS: [&str; 21] = [
    "binary-depth-before-invalid-call-arity",
    "call-argument-depth-before-inventory",
    "call-arity-before-later-depth",
    "call-count-before-first-child-depth",
    "call-depth-before-inventory-1024",
    "call-depth-before-inventory-8193",
    "depth-before-inventory-addition-1024",
    "depth-before-inventory-addition-8193",
    "depth-before-inventory-multiplication-1024",
    "depth-before-inventory-multiplication-8193",
    "depth-before-prior-arena",
    "depth-true-127",
    "depth-true-128",
    "depth-true-129",
    "earlier-file-budget-before-later-parse",
    "import-count-before-type-only-binding",
    "literal-error-before-later-depth",
    "parameter-count-before-annotation",
    "parse-before-function-first-extra",
    "parse-before-parameter-first-extra",
    "prior-arena-before-depth",
];

fn restore_shared_sources(cases: &mut [Value]) -> Result<(), &'static str> {
    for name in SHARED_INPUTS {
        let source_name = format!("v3-{name}");
        let target_name = format!("v4-{name}");
        let source =
            cases.iter().find(|case| case["name"] == source_name).ok_or("missing v3 source")?;
        if source["version"] != 3 || source.get("source_ref").is_some() {
            return Err("invalid v3 source");
        }
        let (key, input) = match (source.get("text"), source.get("files")) {
            (Some(text), None) if text.is_string() => ("text", text.clone()),
            (None, Some(files)) if files.is_array() => ("files", files.clone()),
            _ => return Err("invalid source shape"),
        };
        let target = cases
            .iter_mut()
            .find(|case| case["name"] == target_name)
            .and_then(Value::as_object_mut)
            .ok_or("missing v4 target")?;
        if target.get("version") != Some(&json!(4))
            || target.contains_key("text")
            || target.contains_key("files")
            || target.remove("source_ref") != Some(Value::String(source_name))
        {
            return Err("invalid v4 reference");
        }
        target.insert(key.into(), input);
    }
    if cases.iter().any(|case| case.get("source_ref").is_some()) {
        return Err("unexpected source reference");
    }
    Ok(())
}

#[test]
fn shared_inputs_reject_missing_ambiguous_or_unrelated_sources() {
    let mut cases = Vec::new();
    for name in SHARED_INPUTS {
        let source = format!("v3-{name}");
        cases.push(json!({"name":source, "version":3, "text":"example"}));
        cases.push(json!({"name":format!("v4-{name}"), "version":4, "source_ref":source}));
    }
    let mut valid = cases.clone();
    restore_shared_sources(&mut valid).expect("valid source references");
    assert!(valid.iter().all(|case| case["text"] == "example"));
    for (index, key, value) in [
        (0, "name", json!("missing")),
        (0, "version", json!(2)),
        (0, "source_ref", json!("chained")),
        (0, "files", json!([])),
        (0, "text", Value::Null),
        (1, "source_ref", cases[2]["name"].clone()),
        (1, "source_ref", Value::Null),
        (1, "version", json!(3)),
        (1, "text", json!("duplicate")),
        (1, "files", json!([])),
    ] {
        let mut invalid = cases.clone();
        invalid[index][key] = value;
        assert!(restore_shared_sources(&mut invalid).is_err(), "case {index} {key}");
    }
    cases.push(json!({"name":"unlisted", "source_ref":"other"}));
    assert!(restore_shared_sources(&mut cases).is_err());
}
