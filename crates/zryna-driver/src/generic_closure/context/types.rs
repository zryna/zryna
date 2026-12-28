//! Descriptive type shapes from the exact verified key and signature inventories.
use serde::Serialize;
use sha2::{Digest, Sha256};
use zryna_ir::generic_v1::{
    execution_v1::{
        VerifiedExecution, VerifiedParameter,
        raw::{Access, ValueType},
    },
    keys::{self, Domain, Kind},
};
use zryna_layout::{StorageTarget, generic_v1::TypeView};

use super::{DeclarationId, MISMATCH, Projection, hex};

#[derive(Serialize)]
pub(super) struct BorrowedType {
    access: &'static str,
    referent: ClosedType,
}

#[derive(Serialize)]
#[serde(untagged)]
pub(super) enum SignatureType {
    Unit(&'static str),
    Stored(ClosedType),
    Borrow { borrow: BorrowedType },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ClosedType {
    kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    declaration: Option<DeclarationId>,
    #[serde(skip_serializing_if = "Option::is_none")]
    length: Option<u32>,
    key_sha256: String,
}

pub(super) fn closed_type(key: &[u8]) -> Projection<ClosedType> {
    let shape = keys::decode(key, Domain::Type).map_err(|_| MISMATCH)?;
    let (kind, length) = match shape.kind() {
        Kind::Bool => ("bool", None),
        Kind::I32 => ("i32", None),
        Kind::String => ("String", None),
        Kind::Struct => ("struct", None),
        Kind::Enum => ("enum", None),
        Kind::GenericStruct => ("generic-struct", None),
        Kind::GenericEnum => ("generic-enum", None),
        Kind::Option => ("Option", None),
        Kind::Result => ("Result", None),
        Kind::FixedArray(length) => ("FixedArray", Some(length)),
        Kind::Vec => ("Vec", None),
        Kind::Shared => ("Shared", None),
        Kind::Weak => ("Weak", None),
        Kind::FunctionInstance | Kind::SourceRoot => return Err(MISMATCH),
    };
    Ok(ClosedType {
        kind,
        declaration: shape.declaration(),
        length,
        key_sha256: hex(&Sha256::digest(key)),
    })
}

pub(super) fn type_keys<'p>(program: &'p VerifiedExecution<'_>) -> Vec<&'p [u8]> {
    program.layouts(StorageTarget::Linear32V1).types().map(TypeView::key).collect()
}

pub(super) fn value_type(ty: ValueType, layout: &[&[u8]]) -> Projection<SignatureType> {
    match ty {
        ValueType::Unit => Ok(SignatureType::Unit("unit")),
        ValueType::Stored(id) => Ok(SignatureType::Stored(stored(id, layout)?)),
    }
}

pub(super) fn parameter(
    param: VerifiedParameter<'_, '_>,
    layout: &[&[u8]],
) -> Projection<SignatureType> {
    match param {
        VerifiedParameter::Value(value) => value_type(value.ty(), layout),
        VerifiedParameter::Loan(loan) => Ok(SignatureType::Borrow {
            borrow: BorrowedType {
                access: match loan.access() {
                    Access::Shared => "shared",
                    Access::Exclusive => "exclusive",
                },
                referent: stored(loan.referent(), layout)?,
            },
        }),
    }
}

fn stored(id: u32, layout: &[&[u8]]) -> Projection<ClosedType> {
    closed_type(layout.get(id as usize).ok_or(MISMATCH)?)
}
