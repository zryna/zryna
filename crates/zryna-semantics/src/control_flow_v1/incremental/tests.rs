use serde_json::Value;
use zryna_source::{NormalizedSourcePath, SourceFileInput, SourceMap};
use zryna_syntax::v3::{decode_snapshot, verify_snapshot};

use super::{BodyCache, SemanticInput, lower_incremental};

fn source_map() -> SourceMap {
    let request: Value = serde_json::from_slice(include_bytes!(
        "../../../../../tests/fixtures/m2-straight-line-request.json"
    ))
    .expect("request fixture");
    let files = request["params"]["files"]
        .as_array()
        .expect("files")
        .iter()
        .map(|file| SourceFileInput {
            path: file["path"].as_str().expect("path").to_owned(),
            text: file["text"].as_str().expect("text").to_owned(),
        })
        .collect();
    SourceMap::build(files).expect("source fixture")
}

fn snapshot(map: &SourceMap) -> zryna_syntax::v3::ProjectSyntaxSnapshot {
    let raw = decode_snapshot(include_bytes!(
        "../../../../../tests/fixtures/m2-straight-line-result.json"
    ))
    .expect("syntax fixture");
    verify_snapshot(raw, map).expect("verified syntax")
}

fn input<'source>(
    map: &'source SourceMap,
    syntax: &'source zryna_syntax::v3::ProjectSyntaxSnapshot,
) -> SemanticInput<'source> {
    let entry = NormalizedSourcePath::new("src/main.zry").expect("entry path");
    SemanticInput::try_new(syntax, map, map.file_id(&entry).expect("entry source"))
        .expect("bound semantic input")
}

#[test]
fn incremental_falls_back_for_corrupt_records_and_tool_context_changes() {
    let first_map = source_map();
    let first_syntax = snapshot(&first_map);
    let initial =
        lower_incremental(input(&first_map, &first_syntax), Some(&BodyCache::default()), [1; 32]);
    assert!(initial.program.is_ok());
    let mut prior = initial.cache;
    let corrupted = prior
        .bodies
        .iter_mut()
        .find(|entry| entry.id().declaration == 1)
        .expect("literal fixture entry");
    let corrupted = std::sync::Arc::get_mut(corrupted).expect("fixture cache owns one record");
    assert!(corrupted.corrupt(), "the alternate literal would still be well-typed IR");

    let next_map = source_map();
    let next_syntax = snapshot(&next_map);
    let next = input(&next_map, &next_syntax);
    let repaired = lower_incremental(next, Some(&prior), [1; 32]);
    let cold = lower_incremental(next, None, [1; 32]);
    assert!(repaired.program.is_ok());
    assert_eq!(repaired.program_digest, cold.program_digest);
    assert_eq!(repaired.stats.invalid_cache_records, 1);
    assert_eq!(repaired.stats.rechecked.len(), 1);
    assert!(!repaired.stats.reused.is_empty());

    let different_tool = lower_incremental(next, Some(&repaired.cache), [2; 32]);
    assert_eq!(different_tool.program_digest, cold.program_digest);
    assert_eq!(different_tool.stats.rechecked, cold.stats.rechecked);
    assert!(different_tool.stats.reused.is_empty());
}
