use std::{collections::BTreeSet, mem::size_of};

use sha2::Digest as _;
use zryna_source::{SourceMap, Span};

use super::{
    super::{CallEdge, raw},
    fingerprints::{Fingerprint, HashWriter},
};

pub(super) struct BodyEntry {
    pub(super) declaration: Fingerprint,
    pub(super) charge: usize,
    dependencies: Vec<(usize, Fingerprint)>,
    body: raw::Function,
    calls: Vec<CallEdge>,
    integrity: Fingerprint,
}

impl BodyEntry {
    pub(super) const fn id(&self) -> raw::FunctionId {
        self.body.id
    }

    pub(super) const fn call_count(&self) -> usize {
        self.calls.len()
    }

    pub(super) fn dependencies_current(&self, signatures: &[Fingerprint]) -> bool {
        self.dependencies.iter().all(|(id, prior)| signatures.get(*id) == Some(prior))
    }

    pub(super) fn retain(
        declaration: Fingerprint,
        body: &raw::Function,
        calls: &[CallEdge],
        signatures: &[Fingerprint],
        remaining: usize,
    ) -> Option<Self> {
        let charge = body_charge(body)
            + size_of_val(calls)
            + calls.len() * size_of::<(usize, Fingerprint)>();
        if charge > remaining {
            return None;
        }
        let dependencies = calls
            .iter()
            .map(|edge| edge.callee)
            .collect::<BTreeSet<_>>()
            .into_iter()
            .map(|id| Some((id, *signatures.get(id)?)))
            .collect::<Option<Vec<_>>>()?;
        let mut entry = Self {
            declaration,
            charge,
            dependencies,
            body: body.clone(),
            calls: calls.to_vec(),
            integrity: [0; 32],
        };
        entry.integrity = entry.digest()?;
        Some(entry)
    }

    pub(super) fn rebind(
        &self,
        sources: &SourceMap,
        declaration: Span,
    ) -> Option<(raw::Function, Vec<CallEdge>)> {
        if self.digest()? != self.integrity {
            return None;
        }
        let old = self.body.span;
        let new_span = |span: Span| {
            if span.file() != old.file() || span.end() > old.end() {
                return None;
            }
            let start = declaration.start().checked_add(span.start().checked_sub(old.start())?)?;
            let end = declaration.start().checked_add(span.end().checked_sub(old.start())?)?;
            if end > declaration.end() {
                return None;
            }
            sources.span(declaration.file(), start, end).ok()
        };
        let mut body = self.body.clone();
        body.span = declaration;
        for parameter in &mut body.parameters {
            parameter.span = new_span(parameter.span)?;
        }
        for block in &mut body.blocks {
            for parameter in &mut block.parameters {
                parameter.span = new_span(parameter.span)?;
            }
            for instruction in &mut block.instructions {
                instruction.result.span = new_span(instruction.result.span)?;
            }
            for terminator in &mut block.terminators {
                terminator.span = new_span(terminator.span)?;
            }
        }
        let calls = self
            .calls
            .iter()
            .map(|edge| Some(CallEdge { span: new_span(edge.span)?, ..*edge }))
            .collect::<Option<Vec<_>>>()?;
        Some((body, calls))
    }

    fn digest(&self) -> Option<Fingerprint> {
        let mut hash = HashWriter::new(b"ZRYNA-M2-RECHECK-RECORD\0");
        hash.0.update(self.declaration);
        hash.0.update((self.charge as u64).to_le_bytes());
        serde_json::to_writer(&mut hash, &(&self.body, &self.dependencies)).ok()?;
        for edge in &self.calls {
            serde_json::to_writer(&mut hash, &(edge.caller, edge.callee, edge.span)).ok()?;
        }
        Some(hash.0.finalize().into())
    }

    #[cfg(test)]
    pub(super) fn corrupt(&mut self) -> bool {
        for instruction in self.body.blocks.iter_mut().flat_map(|block| &mut block.instructions) {
            if let raw::InstructionKind::I32Literal(value) = &mut instruction.kind {
                *value = value.wrapping_add(1);
                return true;
            }
        }
        false
    }
}

fn body_charge(body: &raw::Function) -> usize {
    use raw::{InstructionKind, Terminator};
    let mut bytes = 2 * size_of::<BodyEntry>()
        + size_of_val(body.parameters.as_slice())
        + size_of_val(body.blocks.as_slice())
        + body.entry_export.as_ref().map_or(0, String::len);
    for block in &body.blocks {
        bytes += size_of_val(block.parameters.as_slice())
            + size_of_val(block.instructions.as_slice())
            + size_of_val(block.terminators.as_slice());
        for instruction in &block.instructions {
            if let InstructionKind::DirectCall { arguments, .. } = &instruction.kind {
                bytes += size_of_val(arguments.as_slice());
            }
        }
        for terminator in &block.terminators {
            bytes += match &terminator.kind {
                Terminator::Return(_) => 0,
                Terminator::Jump { arguments, .. } => size_of_val(arguments.as_slice()),
                Terminator::Branch { true_arguments, false_arguments, .. } => {
                    size_of_val(true_arguments.as_slice()) + size_of_val(false_arguments.as_slice())
                }
            };
        }
    }
    bytes
}
