use std::{collections::VecDeque, sync::Arc};

use serde::Serialize;
use zryna_diagnostics::{Diagnostic, protocol_v2};
use zryna_source::SourceMap;

use crate::{
    ModuleClosureError, VerifiedModuleClosure, WorkspaceSourceRoot,
    module_closure::native_sources::capture_workspace_check,
};
use zryna_semantics::control_flow_v1::SemanticResult;

use super::{CheckError, CheckInput, CheckOutput, MAX_RESULT_BYTES, graph};

type Key = [u8; 32];
const CACHE_ENTRIES: usize = 4;

pub(super) struct Checked {
    pub(super) output: CheckOutput,
    pub(super) cache_key: Option<Key>,
    pub(super) source_revision: Option<Key>,
}

#[derive(Default)]
pub(super) struct Cache {
    entries: VecDeque<(u64, Key, CheckOutput)>,
}

impl Cache {
    pub(super) fn lookup(&mut self, key: &Key) -> Option<CheckOutput> {
        let index = self.entries.iter().position(|(_, saved, _)| saved == key)?;
        let saved = self.entries.remove(index)?;
        let output = Arc::clone(&saved.2);
        self.entries.push_back(saved);
        Some(output)
    }

    pub(super) fn insert(&mut self, owner: u64, key: Key, output: CheckOutput) {
        if self.entries.iter().any(|(_, saved, _)| *saved == key) {
            return;
        }
        if self.entries.len() == CACHE_ENTRIES {
            self.entries.pop_front();
        }
        self.entries.push_back((owner, key, output));
    }

    pub(super) fn remove_owner(&mut self, owner: u64) {
        self.entries.retain(|(saved, _, _)| *saved != owner);
    }

    pub(super) fn clear(&mut self) {
        self.entries.clear();
    }
}

pub(super) fn check(
    root: &WorkspaceSourceRoot,
    request: &CheckInput,
    guard: &impl Fn() -> Result<(), CheckError>,
    cached: impl FnOnce(&Key) -> Option<CheckOutput>,
) -> Result<Checked, CheckError> {
    check_with(root, request, guard, cached, |closure| (closure.lower_control_flow_v1(), ()))
        .map(|(output, ())| output)
}

pub(super) fn check_with<T: Default>(
    root: &WorkspaceSourceRoot,
    request: &CheckInput,
    guard: &impl Fn() -> Result<(), CheckError>,
    cached: impl FnOnce(&Key) -> Option<CheckOutput>,
    lower: impl FnOnce(&VerifiedModuleClosure) -> (SemanticResult, T),
) -> Result<(Checked, T), CheckError> {
    guard()?;
    let checkpoint = || guard().map_err(|_| ModuleClosureError::Rejected(Vec::new()));
    let mut failed_sources = None;
    let captured = capture_workspace_check(
        root,
        request.entry.clone(),
        &request.overlays,
        &checkpoint,
        &mut failed_sources,
    );
    guard()?;
    let snapshot = match captured {
        Ok(snapshot) => snapshot,
        Err(error) => {
            return rejected(
                error.diagnostics(),
                failed_sources.as_ref().unwrap_or(&request.overlays),
                None,
            )
            .map(|checked| (checked, T::default()));
        }
    };
    let key = *snapshot.graph_sha256_v3();
    if let Some(output) = cached(&key) {
        snapshot.revalidate().map_err(|_| CheckError::Unavailable)?;
        return Ok((Checked { output, cache_key: None, source_revision: Some(key) }, T::default()));
    }
    let closure = match snapshot.verify_v3_closure() {
        Ok(closure) => closure,
        Err(error) => {
            guard()?;
            snapshot.revalidate().map_err(|_| CheckError::Unavailable)?;
            return rejected(error.diagnostics(), snapshot.sources(), Some(key))
                .map(|checked| (checked, T::default()));
        }
    };
    guard()?;
    let (lowered, evidence) = lower(&closure);
    let (diagnostics, graph) = match lowered {
        Ok(program) => {
            guard()?;
            (closure.syntax().diagnostics().to_vec(), Some(graph::project(&closure, &program)?))
        }
        Err(diagnostics) => (diagnostics, None),
    };
    let output = encode(&diagnostics, closure.sources(), graph)?;
    guard()?;
    snapshot.revalidate().map_err(|_| CheckError::Unavailable)?;
    Ok((Checked { output, cache_key: Some(key), source_revision: Some(key) }, evidence))
}

fn rejected(
    diagnostics: &[Diagnostic],
    sources: &SourceMap,
    source_revision: Option<Key>,
) -> Result<Checked, CheckError> {
    let output = encode(diagnostics, sources, None)?;
    Ok(Checked { output, cache_key: None, source_revision })
}

#[derive(Serialize)]
struct ResultBody<'source> {
    format: &'static str,
    profile: &'static str,
    report: serde_json::Value,
    graph: Option<graph::Graph<'source>>,
}

fn encode(
    diagnostics: &[Diagnostic],
    sources: &SourceMap,
    graph: Option<graph::Graph<'_>>,
) -> Result<CheckOutput, CheckError> {
    let report =
        protocol_v2::render_json(diagnostics, sources).map_err(|_| CheckError::Unavailable)?;
    let report = serde_json::from_str(&report).map_err(|_| CheckError::Unavailable)?;
    let body =
        ResultBody { format: "zryna.native-check.v1", profile: "control-flow-v1", report, graph };
    let mut bytes = vec![0; MAX_RESULT_BYTES];
    let mut target = bytes.as_mut_slice();
    serde_json::to_writer(&mut target, &body).map_err(|_| CheckError::ResultLimit)?;
    let used = MAX_RESULT_BYTES - target.len();
    bytes.truncate(used);
    String::from_utf8(bytes).map(Arc::from).map_err(|_| CheckError::Unavailable)
}
