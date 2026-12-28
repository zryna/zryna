//! Projection of the existing v5 execution seal into bounded checkout navigation records.
use std::{collections::BTreeSet, io::Write, time::Instant};

use serde::Serialize;
use zryna_ir::generic_v1::{
    execution_v1::{VerifiedExecution, VerifiedFunction},
    keys::{self, DecodedKey, Domain},
};
use zryna_source::NormalizedSourcePath;

use crate::{CommandFailure, MAX_MODULE_DISCOVERY_WALL_TIME, WorkspaceSourceRoot, source_scope};

use super::{ClosureSyntax, VerifiedGenericClosure, with_clock_terminal};

mod definitions;
mod types;
use definitions::{DataDefinition, Definition};
use types::{ClosedType, SignatureType};

type DeclarationId = (u32, u32);
type Projection<T> = Result<T, &'static str>;
const MISMATCH: &str = "inconsistent-source-identity";

impl WorkspaceSourceRoot {
    /// Queries admitted v5 declarations and realized call specializations as bounded JSON bytes.
    ///
    /// No compiler handles escape the existing source and verification scope.
    /// # Errors
    /// The outer result carries owning compiler diagnostics. The inner result rejects invalid
    /// selections, inconsistent source identities and responses that exceed the caller's budget.
    pub fn bounded_generic_context(
        &self,
        entry: NormalizedSourcePath,
        focus: Option<(&NormalizedSourcePath, &str)>,
        revision: Option<&str>,
        max_bytes: usize,
    ) -> Result<Projection<Vec<u8>>, CommandFailure> {
        if !(256..=65_536).contains(&max_bytes) {
            return Ok(Err("invalid-arguments"));
        }
        with_clock_terminal(
            self,
            entry,
            ClosureSyntax::NativeQuery,
            &|| Ok(()),
            (Instant::now, MAX_MODULE_DISCOVERY_WALL_TIME),
            |closure, checkpoint| {
                let digest = hex(closure.graph_sha256());
                if revision.is_some_and(|prior| prior != digest) {
                    return Ok(Err("stale-revision"));
                }
                source_scope::with_execution_for_export(
                    closure,
                    None,
                    checkpoint,
                    |program, _, _| {
                        Ok(project(closure, program, focus, &digest)
                            .and_then(|graph| encode(&graph, max_bytes)))
                    },
                )
            },
            |prepared, _| Ok(prepared),
        )
    }
}

fn encode(value: &Context<'_>, max_bytes: usize) -> Projection<Vec<u8>> {
    let mut bytes = vec![0; max_bytes];
    let mut remaining = bytes.as_mut_slice();
    let oversized = |_| "response-too-large";
    serde_json::to_writer(&mut remaining, value).map_err(oversized)?;
    remaining.write_all(b"\n").map_err(|_| "response-too-large")?;
    let length = max_bytes - remaining.len();
    bytes.truncate(length);
    Ok(bytes)
}

fn hex(bytes: &[u8]) -> String {
    const HEX: &[u8] = b"0123456789abcdef";
    bytes
        .iter()
        .flat_map(|b| [char::from(HEX[usize::from(b >> 4)]), char::from(HEX[usize::from(b & 15)])])
        .collect()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Context<'a> {
    format: &'static str,
    profile: &'static str,
    revision: &'a str,
    entry: &'a str,
    focus: Option<DeclarationId>,
    modules: Vec<Module<'a>>,
    definitions: Vec<Definition<'a>>,
    data_definitions: Vec<DataDefinition<'a>>,
    instances: Vec<Instance>,
}

#[derive(Serialize)]
struct Module<'a> {
    id: u32,
    path: &'a str,
    sha256: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Instance {
    id: usize,
    definition: DeclarationId,
    type_arguments: Vec<ClosedType>,
    params: Vec<SignatureType>,
    result: SignatureType,
    entry_export: bool,
    calls: BTreeSet<usize>,
    callers: BTreeSet<usize>,
}

struct Resolution<'p, 'a> {
    function: VerifiedFunction<'p, 'a>,
    key: DecodedKey<'p>,
    definition: DeclarationId,
    calls: BTreeSet<usize>,
    callers: BTreeSet<usize>,
}

fn describe(
    resolved: Resolution<'_, '_>,
    layouts: &[&[u8]],
    exported: &BTreeSet<usize>,
) -> Projection<Instance> {
    let Resolution { function, key, definition, calls, callers } = resolved;
    Ok(Instance {
        id: function.index(),
        definition,
        type_arguments: key.arguments().map(types::closed_type).collect::<Projection<_>>()?,
        params: function
            .parameters()
            .map(|param| types::parameter(param, layouts))
            .collect::<Projection<_>>()?,
        result: types::value_type(function.result_type(), layouts)?,
        entry_export: exported.contains(&function.index()),
        calls,
        callers,
    })
}

fn project<'a>(
    closure: &'a VerifiedGenericClosure,
    program: &VerifiedExecution<'_>,
    selection: Option<(&NormalizedSourcePath, &str)>,
    revision: &'a str,
) -> Projection<Context<'a>> {
    let (mut definitions, data_definitions) = definitions::collect(closure)?;
    let focus = selection
        .map(|(path, name)| {
            let module = closure.sources().file_id(path).ok_or("unknown-function")?.index();
            definitions
                .values()
                .find(|item| item.id.0 == module && item.name == name)
                .map(|item| item.id)
                .ok_or("unknown-function")
        })
        .transpose()?;
    let mut resolved = Vec::with_capacity(program.functions().len());
    for function in program.functions() {
        let key = keys::decode(function.key(), Domain::SourceRoot)
            .or_else(|_| keys::decode(function.key(), Domain::FunctionInstance))
            .map_err(|_| MISMATCH)?;
        let definition = key.declaration().ok_or(MISMATCH)?;
        let original = definitions.get(&definition).ok_or(MISMATCH)?;
        if original.type_parameters != key.arguments().len() || function.index() != resolved.len() {
            return Err(MISMATCH);
        }
        resolved.push(Resolution {
            function,
            key,
            definition,
            calls: BTreeSet::new(),
            callers: BTreeSet::new(),
        });
    }
    for operation in program.operations() {
        if let Some(to) = operation.call_target() {
            let from = operation.site().function;
            let to = to.index();
            let caller = resolved.get(from).ok_or(MISMATCH)?.definition;
            let target = resolved.get(to).ok_or(MISMATCH)?.definition;
            if focus.is_none_or(|id| id == caller || id == target) {
                resolved[from].calls.insert(to);
                resolved[to].callers.insert(from);
            }
        }
    }
    if let Some(id) = focus {
        resolved
            .retain(|row| row.definition == id || !row.calls.is_empty() || !row.callers.is_empty());
        let mut selected = BTreeSet::from([id]);
        selected.extend(resolved.iter().map(|row| row.definition));
        definitions.retain(|id, _| selected.contains(id));
    }
    let layouts = types::type_keys(program);
    let exported: BTreeSet<_> = program.export_functions().iter().copied().collect();
    let instances = resolved
        .into_iter()
        .map(|row| describe(row, &layouts, &exported))
        .collect::<Projection<_>>()?;
    let modules = closure
        .modules()
        .iter()
        .map(|row| Module {
            id: row.id(),
            path: row.path().as_str(),
            sha256: hex(row.source_sha256()),
        })
        .collect();
    Ok(Context {
        format: "zryna.semantic-context.generics.v1",
        profile: "bounded-generics-v1",
        revision,
        entry: closure.entrypoint().as_str(),
        focus,
        modules,
        definitions: definitions.into_values().collect(),
        data_definitions,
        instances,
    })
}
