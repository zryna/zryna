use std::collections::{BTreeMap, BTreeSet};

use serde::Serialize;
use zryna_driver::VerifiedModuleClosure;
use zryna_ir::{
    Type,
    control_flow_v1::{FunctionIdentity, VerifiedBlock, VerifiedInstructionKind, VerifiedModule},
};

use super::{FORMAT, Failure, Query};

type Id = (u32, u32);

fn id(function: FunctionIdentity) -> Id {
    (function.module().index(), function.declaration())
}

pub(super) fn digest(bytes: &[u8; 32]) -> String {
    const HEX: &[u8] = b"0123456789abcdef";
    bytes
        .iter()
        .flat_map(|b| [char::from(HEX[usize::from(b >> 4)]), char::from(HEX[usize::from(b & 15)])])
        .collect()
}

#[derive(Serialize)]
pub(super) struct Context<'a> {
    format: &'static str,
    profile: &'static str,
    revision: &'a str,
    entry: &'a str,
    focus: Option<Id>,
    modules: Vec<Module<'a>>,
    functions: Vec<Function<'a>>,
}

#[derive(Serialize)]
struct Module<'a> {
    id: u32,
    path: &'a str,
    sha256: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Function<'a> {
    id: Id,
    name: &'a str,
    span: [u32; 2],
    params: Vec<Type>,
    result: Type,
    entry_export: bool,
    calls: Vec<Id>,
    callers: Vec<Id>,
}

pub(super) fn project<'a>(
    closure: &'a VerifiedModuleClosure,
    request: &Query,
    revision: &'a str,
) -> Result<Context<'a>, Failure> {
    let program = closure.lower_control_flow_v1().map_err(|errors| Failure::rejected(&errors))?;
    let mismatch = || Failure::new("inconsistent-source-identity");
    let mut nodes = BTreeMap::new();
    let mut focus = None;
    for module in program.modules() {
        let unit =
            closure.syntax().files().get(module.id().index() as usize).ok_or_else(mismatch)?;
        if unit.id() != module.source_file() || unit.functions().len() != module.functions().len() {
            return Err(mismatch());
        }
        for function in module.functions() {
            let key = id(function.id());
            let decl = unit.functions().get(key.1 as usize).ok_or_else(mismatch)?;
            let span = function.span();
            if key.0 != module.id().index() || decl.span() != span || span.file() != unit.id() {
                return Err(mismatch());
            }
            let name = decl.name().text();
            if request
                .focus
                .as_ref()
                .is_some_and(|(path, symbol)| path == unit.path() && symbol == name)
                && focus.replace(key).is_some()
            {
                return Err(mismatch());
            }
            let node = Function {
                id: key,
                name,
                span: [span.start(), span.end()],
                params: function.parameters().map(|(_, ty, _)| ty).collect(),
                result: function.result(),
                entry_export: function.public_export().is_some(),
                calls: Vec::new(),
                callers: Vec::new(),
            };
            if nodes.insert(key, node).is_some() {
                return Err(mismatch());
            }
        }
    }
    if request.focus.is_some() && focus.is_none() {
        return Err(Failure::new("unknown-function"));
    }
    // Read resolved calls only. Deduplicate repeated sites in the same caller.
    for function in program.modules().flat_map(VerifiedModule::functions) {
        let caller = id(function.id());
        let mut calls = BTreeSet::new();
        for instruction in function.blocks().flat_map(VerifiedBlock::instructions) {
            if let VerifiedInstructionKind::DirectCall { callee, .. } = instruction.kind() {
                let target = id(callee);
                if focus.is_none_or(|key| key == caller || key == target) {
                    calls.insert(target);
                }
            }
        }
        for target in calls {
            nodes.get_mut(&caller).ok_or_else(mismatch)?.calls.push(target);
            nodes.get_mut(&target).ok_or_else(mismatch)?.callers.push(caller);
        }
    }
    if let Some(key) = focus {
        nodes.retain(|id, node| *id == key || !node.calls.is_empty() || !node.callers.is_empty());
    }
    let modules = closure
        .modules()
        .iter()
        .filter(|m| {
            focus.is_none() || nodes.range((m.id(), 0)..=(m.id(), u32::MAX)).next().is_some()
        })
        .map(|m| Module { id: m.id(), path: m.path().as_str(), sha256: digest(m.source_sha256()) })
        .collect();
    Ok(Context {
        format: FORMAT,
        profile: "control-flow-v1",
        revision,
        entry: closure.entrypoint().as_str(),
        focus,
        modules,
        functions: nodes.into_values().collect(),
    })
}
