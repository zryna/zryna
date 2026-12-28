//! Original declaration records with source ranges checked against the retained v5 map.
use std::collections::BTreeMap;

use serde::Serialize;
use zryna_syntax::v5::RawDataDeclarationKind;

use super::{DeclarationId, MISMATCH, Projection, VerifiedGenericClosure};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Definition<'a> {
    pub(super) id: DeclarationId,
    pub(super) name: &'a str,
    span: [u32; 2],
    pub(super) type_parameters: usize,
    source_export: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DataDefinition<'a> {
    id: DeclarationId,
    kind: &'static str,
    name: &'a str,
    span: [u32; 2],
    type_parameters: usize,
    source_export: bool,
}

type Definitions<'a> = (BTreeMap<DeclarationId, Definition<'a>>, Vec<DataDefinition<'a>>);

pub(super) fn collect(closure: &VerifiedGenericClosure) -> Projection<Definitions<'_>> {
    let mut definitions = BTreeMap::new();
    let mut data = Vec::new();
    for (number, unit) in closure.syntax().files().iter().enumerate() {
        let module = closure.modules().get(number).ok_or(MISMATCH)?;
        let file = closure.sources().file_id(module.path()).ok_or(MISMATCH)?;
        if file.index() != module.id() || unit.path != module.path().as_str() {
            return Err(MISMATCH);
        }
        for (number, declaration) in unit.data_declarations.iter().enumerate() {
            let (kind, name) = match &declaration.kind {
                RawDataDeclarationKind::Struct { name, .. } => ("struct", &name.text),
                RawDataDeclarationKind::Enum { name, .. } => ("enum", &name.text),
            };
            let id = (file.index(), u32::try_from(number).map_err(|_| MISMATCH)?);
            let span = closure.sources().verify_span(declaration.span).map_err(|_| MISMATCH)?;
            if span.file() != file {
                return Err(MISMATCH);
            }
            data.push(DataDefinition {
                id,
                kind,
                name,
                span: [span.start(), span.end()],
                type_parameters: declaration
                    .type_parameters
                    .as_ref()
                    .map_or(0, |p| p.parameters.len()),
                source_export: declaration.export_span.is_some(),
            });
        }
        for (number, declaration) in unit.functions.iter().enumerate() {
            let id = (file.index(), u32::try_from(number).map_err(|_| MISMATCH)?);
            let span = closure.sources().verify_span(declaration.span).map_err(|_| MISMATCH)?;
            if span.file() != file {
                return Err(MISMATCH);
            }
            definitions.insert(
                id,
                Definition {
                    id,
                    name: &declaration.name.text,
                    span: [span.start(), span.end()],
                    type_parameters: declaration
                        .type_parameters
                        .as_ref()
                        .map_or(0, |p| p.parameters.len()),
                    source_export: declaration.export_span.is_some(),
                },
            );
        }
    }
    Ok((definitions, data))
}
