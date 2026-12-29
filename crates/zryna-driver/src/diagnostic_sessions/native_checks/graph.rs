use std::collections::BTreeSet;

use serde::Serialize;
use zryna_ir::control_flow_v1::{
    FunctionIdentity, VerifiedBlock, VerifiedInstructionKind, VerifiedProgram,
};

use crate::VerifiedModuleClosure;

use super::CheckError;

const MAX_GRAPH_FACTS: usize = 4_096;
type Id = (u32, u32);

#[derive(Serialize)]
pub(super) struct Graph<'source> {
    entry: &'source str,
    revision: String,
    modules: Vec<&'source str>,
    functions: Vec<Function<'source>>,
    calls: BTreeSet<(Id, Id)>,
}

#[derive(Serialize)]
struct Function<'source> {
    id: Id,
    name: &'source str,
    span: [u32; 2],
}

pub(super) fn project<'source>(
    closure: &'source VerifiedModuleClosure,
    program: &VerifiedProgram,
) -> Result<Graph<'source>, CheckError> {
    let modules = closure.modules().iter().map(|module| module.path().as_str()).collect::<Vec<_>>();
    let mut functions = Vec::new();
    let mut calls = BTreeSet::new();
    let check_limit = |functions: usize, calls: usize| {
        if modules.len() + functions + calls > MAX_GRAPH_FACTS {
            Err(CheckError::ResultLimit)
        } else {
            Ok(())
        }
    };
    for module in program.modules() {
        let unit = closure
            .syntax()
            .files()
            .get(module.id().index() as usize)
            .ok_or(CheckError::Unavailable)?;
        if unit.id() != module.source_file() || unit.functions().len() != module.functions().len() {
            return Err(CheckError::Unavailable);
        }
        for function in module.functions() {
            let caller = id(function.id());
            let declaration =
                unit.functions().get(caller.1 as usize).ok_or(CheckError::Unavailable)?;
            let span = function.span();
            if caller.0 != module.id().index()
                || declaration.span() != span
                || span.file() != unit.id()
            {
                return Err(CheckError::Unavailable);
            }
            functions.push(Function {
                id: caller,
                name: declaration.name().text(),
                span: [span.start(), span.end()],
            });
            check_limit(functions.len(), calls.len())?;
            for instruction in function.blocks().flat_map(VerifiedBlock::instructions) {
                if let VerifiedInstructionKind::DirectCall { callee, .. } = instruction.kind() {
                    calls.insert((caller, id(callee)));
                    check_limit(functions.len(), calls.len())?;
                }
            }
        }
    }
    Ok(Graph {
        entry: closure.entrypoint().as_str(),
        revision: digest(closure.graph_sha256()),
        modules,
        functions,
        calls,
    })
}

fn id(function: FunctionIdentity) -> Id {
    (function.module().index(), function.declaration())
}

pub(super) fn digest(bytes: &[u8; 32]) -> String {
    const HEX: &[u8] = b"0123456789abcdef";
    bytes
        .iter()
        .flat_map(|byte| {
            [char::from(HEX[usize::from(byte >> 4)]), char::from(HEX[usize::from(byte & 15)])]
        })
        .collect()
}
