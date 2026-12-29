use std::io::{self, Write};

use sha2::{Digest as _, Sha256};
use zryna_ir::Type;
use zryna_source::SourceMap;

use super::super::{FunctionSymbol, ModuleSymbols, SemanticInput, raw};

pub(super) type Fingerprint = [u8; 32];

pub(super) fn declaration(sources: &SourceMap, symbol: &FunctionSymbol) -> Option<Fingerprint> {
    let span = symbol.declaration_span;
    let text = sources.source(span.file())?.text();
    Some(Sha256::digest(text.get(span.start() as usize..span.end() as usize)?).into())
}

pub(super) fn project(
    input: SemanticInput<'_>,
    modules: &[ModuleSymbols],
    context: &Fingerprint,
) -> Fingerprint {
    let mut hash = HashWriter::new(b"ZRYNA-M2-RECHECK-TOPOLOGY\0");
    hash.0.update(context);
    hash.blob(env!("CARGO_PKG_VERSION").as_bytes());
    hash.0.update(input.entry().index().to_le_bytes());
    hash.count(modules.len());
    for (file, module) in input.syntax().files().iter().zip(modules) {
        hash.blob(file.path().as_str().as_bytes());
        hash.count(module.functions.len());
        for function in &module.functions {
            hash.blob(function.name.as_bytes());
            hash.0.update([u8::from(function.exported)]);
        }
        hash.count(file.imports().len());
        for import in file.imports() {
            hash.blob(import.specifier().text().as_bytes());
            hash.count(import.bindings().len());
            for binding in import.bindings() {
                hash.blob(binding.imported().text().as_bytes());
                hash.blob(binding.local().text().as_bytes());
            }
        }
        hash.count(module.callables.len());
        for (name, target) in &module.callables {
            hash.blob(name.as_bytes());
            hash.0.update(target.module.0.to_le_bytes());
            hash.0.update(target.declaration.to_le_bytes());
        }
    }
    hash.0.finalize().into()
}

pub(super) fn signatures(modules: &[ModuleSymbols]) -> Vec<Fingerprint> {
    modules
        .iter()
        .flat_map(|module| &module.functions)
        .map(|function| {
            let mut hash = HashWriter::new(b"ZRYNA-M2-RECHECK-SIGNATURE\0");
            hash.count(function.signature.parameters.len());
            for &ty in &function.signature.parameters {
                hash.0.update([scalar(ty)]);
            }
            hash.0.update([scalar(function.signature.result)]);
            hash.0.finalize().into()
        })
        .collect()
}

fn scalar(ty: Option<Type>) -> u8 {
    match ty {
        None => 0,
        Some(Type::Bool) => 1,
        Some(Type::I32) => 2,
        Some(Type::Unit) => 3,
    }
}

pub(in super::super) fn program_digest(program: &raw::Program) -> Option<Fingerprint> {
    let mut hash = HashWriter::new(b"ZRYNA-M2-RECHECK-VERIFIED-IR\0");
    serde_json::to_writer(&mut hash, program).ok()?;
    Some(hash.0.finalize().into())
}

pub(super) struct HashWriter(pub(super) Sha256);

impl HashWriter {
    pub(super) fn new(domain: &[u8]) -> Self {
        Self(Sha256::new_with_prefix(domain))
    }

    fn count(&mut self, count: usize) {
        self.0.update((count as u64).to_le_bytes());
    }

    fn blob(&mut self, bytes: &[u8]) {
        self.count(bytes.len());
        self.0.update(bytes);
    }
}

impl Write for HashWriter {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.0.update(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
