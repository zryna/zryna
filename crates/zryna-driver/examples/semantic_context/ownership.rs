//! Checkout projection of source-bound v4 definitions and verified ownership operations.
use std::collections::{BTreeMap, BTreeSet};

use serde::Serialize;
use zryna_driver::{
    VerifiedOwnershipModuleClosure, WorkspaceSourceRoot, capture_native_workspace_sources,
};
use zryna_ir::data_ownership_v1::{
    FunctionIdentity, VerifiedBlock, VerifiedFunction, VerifiedInstruction, VerifiedModule,
};
use zryna_layout::VerifiedLayouts;
use zryna_source::SourceMap;
use zryna_syntax::v4::{RawDataDeclarationKind, SourceUnit};

#[path = "ownership_facts.rs"]
mod facts;
use facts::{Fact, Place, ValueType, fact, place, range, signature};

use super::{Failure, Query, check_revision, encode, graph::digest};

type Id = (u32, u32);

fn id(function: FunctionIdentity) -> Id {
    (function.module(), function.declaration())
}

fn inconsistent() -> Failure {
    Failure::new("inconsistent-source-identity")
}

pub(super) fn query(workspace: &WorkspaceSourceRoot, request: &Query) -> Result<Vec<u8>, Failure> {
    let snapshot = capture_native_workspace_sources(workspace, request.entry.clone())
        .and_then(zryna_driver::NativeSourceSnapshot::verify_v4)
        .map_err(|error| Failure::source(&error))?;
    let closure = snapshot.closure();
    let revision = digest(closure.graph_sha256());
    check_revision(request, &revision)?;
    let context = project(closure, request, &revision)?;
    let bytes = encode(&context, request.max_bytes)?;
    snapshot.revalidate().map_err(|error| Failure::source(&error))?;
    Ok(bytes)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Context<'a> {
    format: &'static str,
    profile: &'static str,
    revision: &'a str,
    entry: &'a str,
    focus: Option<Id>,
    modules: Vec<Module<'a>>,
    data_definitions: Vec<DataDefinition<'a>>,
    functions: Vec<Function<'a>>,
}

#[derive(Serialize)]
struct Module<'a> {
    id: u32,
    path: &'a str,
    sha256: String,
}

#[derive(Serialize)]
struct DataDefinition<'a> {
    id: Id,
    kind: &'static str,
    name: &'a str,
    span: [u32; 2],
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Function<'a> {
    id: Id,
    name: &'a str,
    span: [u32; 2],
    params: Vec<ValueType>,
    result: ValueType,
    entry_export: bool,
    calls: BTreeSet<Id>,
    callers: BTreeSet<Id>,
    places: Vec<Place>,
    ownership: Vec<Fact>,
}

#[derive(Default)]
struct Edges {
    calls: BTreeSet<Id>,
    callers: BTreeSet<Id>,
}

fn collect_data_definitions<'a>(
    sources: &SourceMap,
    unit: &'a SourceUnit,
    data_definitions: &mut Vec<DataDefinition<'a>>,
) -> Result<(), Failure> {
    for (ordinal, data) in unit.data_declarations().iter().enumerate() {
        let (kind, name) = match &data.kind {
            RawDataDeclarationKind::Struct { name, .. } => ("struct", &name.text),
            RawDataDeclarationKind::Enum { name, .. } => ("enum", &name.text),
        };
        let span = sources.verify_span(data.span).map_err(|_| inconsistent())?;
        if span.file() != unit.id() {
            return Err(inconsistent());
        }
        data_definitions.push(DataDefinition {
            id: (unit.id().index(), u32::try_from(ordinal).map_err(|_| inconsistent())?),
            kind,
            name,
            span: range(span),
        });
    }
    Ok(())
}

fn describe<'a>(
    id: Id,
    name: &'a str,
    span: [u32; 2],
    function: VerifiedFunction<'_>,
    layouts: &VerifiedLayouts,
    Edges { calls, callers }: Edges,
) -> Result<Function<'a>, Failure> {
    let (params, result) = signature(layouts, function)?;
    Ok(Function {
        id,
        name,
        span,
        params,
        result,
        entry_export: function.public_export().is_some(),
        calls,
        callers,
        places: function.places().map(|item| place(layouts, item)).collect::<Result<_, _>>()?,
        ownership: function
            .blocks()
            .flat_map(|block| {
                block.instructions().filter_map(move |instruction| fact(block, instruction))
            })
            .collect(),
    })
}

fn project<'a>(
    closure: &'a VerifiedOwnershipModuleClosure,
    request: &Query,
    revision: &'a str,
) -> Result<Context<'a>, Failure> {
    let program = closure.lower_data_ownership_v1().map_err(|errors| Failure::rejected(&errors))?;
    let layouts = program.verified_ir().linear32_layouts();
    let mut nodes = BTreeMap::new();
    let mut data_definitions = Vec::new();
    let mut focus = None;
    for module in program.modules() {
        let unit =
            closure.syntax().files().get(module.id().index() as usize).ok_or_else(inconsistent)?;
        if unit.id() != module.source_file()
            || unit.functions().len() != module.functions().len()
            || u32::try_from(unit.data_declarations().len()).ok()
                != Some(module.data_declarations())
        {
            return Err(inconsistent());
        }
        collect_data_definitions(closure.sources(), unit, &mut data_definitions)?;
        for function in module.functions() {
            let key = id(function.id());
            let declaration = unit.functions().get(key.1 as usize).ok_or_else(inconsistent)?;
            let span =
                closure.sources().verify_span(declaration.span).map_err(|_| inconsistent())?;
            if key.0 != module.id().index() || span.file() != unit.id() {
                return Err(inconsistent());
            }
            let name = &declaration.name.text;
            if request
                .focus
                .as_ref()
                .is_some_and(|(path, symbol)| path == unit.path() && symbol == name)
                && focus.replace(key).is_some()
            {
                return Err(inconsistent());
            }
            if nodes.insert(key, (name.as_str(), range(span), function)).is_some() {
                return Err(inconsistent());
            }
        }
    }
    if request.focus.is_some() && focus.is_none() {
        return Err(Failure::new("unknown-function"));
    }
    let mut edges: BTreeMap<Id, Edges> = BTreeMap::new();
    for function in program.modules().flat_map(VerifiedModule::functions) {
        let caller = id(function.id());
        for target in function
            .blocks()
            .flat_map(VerifiedBlock::instructions)
            .filter_map(VerifiedInstruction::callee)
            .map(id)
        {
            if !nodes.contains_key(&target) {
                return Err(inconsistent());
            }
            if focus.is_none_or(|key| key == caller || key == target) {
                edges.entry(caller).or_default().calls.insert(target);
                edges.entry(target).or_default().callers.insert(caller);
            }
        }
    }
    let mut functions = Vec::new();
    for (id, (name, span, function)) in nodes {
        if focus.is_some_and(|key| id != key && !edges.contains_key(&id)) {
            continue;
        }
        let links = edges.remove(&id).unwrap_or_default();
        functions.push(describe(id, name, span, function, layouts, links)?);
    }
    let modules = closure
        .modules()
        .iter()
        .map(|module| Module {
            id: module.id(),
            path: module.path().as_str(),
            sha256: digest(module.source_sha256()),
        })
        .collect();
    Ok(Context {
        format: "zryna.semantic-context.ownership.v1",
        profile: "data-ownership-v1",
        revision,
        entry: closure.entrypoint().as_str(),
        focus,
        modules,
        data_definitions,
        functions,
    })
}
