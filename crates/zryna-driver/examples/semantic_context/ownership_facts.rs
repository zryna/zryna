//! Serialized views of verified places, transfers and loans.
use serde::Serialize;
use zryna_ir::data_ownership_v1::{
    BorrowIdentity, PlaceIdentity, ValueIdentity, VerifiedBlock, VerifiedBorrowAccess,
    VerifiedFunction, VerifiedInstruction, VerifiedInstructionKind as Op, VerifiedPlace,
    VerifiedPlaceKind,
};
use zryna_layout::{TypeCategory, TypeId, VerifiedLayouts};
use zryna_source::Span;

use super::{Failure, Id, inconsistent};

#[derive(Serialize)]
pub(super) struct ValueType {
    id: u32,
    kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    declaration: Option<Id>,
    #[serde(skip_serializing_if = "Option::is_none")]
    borrow: Option<&'static str>,
}

#[derive(Serialize)]
pub(super) struct Fact {
    kind: &'static str,
    block: u32,
    span: [u32; 2],
    #[serde(skip_serializing_if = "Vec::is_empty")]
    places: Vec<u32>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    values: Vec<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    borrow: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    access: Option<&'static str>,
}

pub(super) fn range(span: Span) -> [u32; 2] {
    [span.start(), span.end()]
}

fn value_type(
    layouts: &VerifiedLayouts,
    ty: TypeId,
    borrow: Option<VerifiedBorrowAccess>,
) -> Result<ValueType, Failure> {
    let layout = layouts.type_by_id(ty).ok_or_else(inconsistent)?;
    let kind = match layout.category() {
        TypeCategory::Bool => "bool",
        TypeCategory::I32 => "i32",
        TypeCategory::Struct => "struct",
        TypeCategory::Enum => "enum",
        TypeCategory::FixedArray => "FixedArray",
        TypeCategory::String => "String",
        TypeCategory::Vec => "Vec",
        TypeCategory::Shared => "Shared",
        TypeCategory::Weak => "Weak",
    };
    Ok(ValueType {
        id: ty.index(),
        kind,
        declaration: layout.nominal_identity(),
        borrow: borrow.map(access),
    })
}

fn access(value: VerifiedBorrowAccess) -> &'static str {
    match value {
        VerifiedBorrowAccess::Shared => "shared",
        VerifiedBorrowAccess::Exclusive => "exclusive",
    }
}

pub(super) fn signature(
    layouts: &VerifiedLayouts,
    function: VerifiedFunction<'_>,
) -> Result<(Vec<ValueType>, ValueType), Failure> {
    let mut params: Vec<_> = function
        .parameters()
        .map(|p| (p.span().start(), p.ty(), None))
        .chain(
            function
                .borrow_parameters()
                .map(|p| (p.span().start(), p.referent(), Some(p.access()))),
        )
        .collect();
    params.sort_unstable_by_key(|param| param.0);
    let params = params
        .into_iter()
        .map(|(_, ty, borrow)| value_type(layouts, ty, borrow))
        .collect::<Result<Vec<_>, _>>()?;
    Ok((params, value_type(layouts, function.result_type(), None)?))
}

pub(super) fn fact(block: VerifiedBlock<'_>, instruction: VerifiedInstruction<'_>) -> Option<Fact> {
    let kind = match instruction.kind() {
        Op::MoveFromPlace | Op::GenericMoveFromPlace => "move-from-place",
        Op::InitializePlace => "initialize-place",
        Op::ReplacePlace | Op::GenericReplacePlace => "replace-place",
        Op::DropPlace => "drop-place",
        Op::BeginBorrow => "begin-borrow",
        Op::BeginIndexedBorrow => "begin-indexed-borrow",
        Op::BeginIndexedAccess => "begin-indexed-access",
        Op::BindIndexedBorrow => "bind-indexed-borrow",
        Op::EndBorrow => "end-borrow",
        Op::BorrowReplace => "replace-borrow",
        _ => return None,
    };
    Some(Fact {
        kind,
        block: block.id().index(),
        span: range(instruction.span()),
        places: instruction.place_operands().map(PlaceIdentity::index).collect(),
        values: instruction.value_operands().map(ValueIdentity::index).collect(),
        result: instruction.result().map(ValueIdentity::index),
        borrow: instruction.borrow().map(BorrowIdentity::index),
        access: instruction.borrow_access().map(access),
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Place {
    id: u32,
    span: [u32; 2],
    ty: ValueType,
    is_copy: bool,
    #[serde(flatten)]
    origin: Origin,
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
enum Origin {
    Parameter { ordinal: u32 },
    Local { ordinal: u32 },
    Temporary { value: u32 },
    StructField { base: u32, ordinal: u32 },
    EnumPayload { base: u32, variant: u32 },
    FixedArrayConstant { base: u32, index: u32 },
}

pub(super) fn place(layouts: &VerifiedLayouts, item: VerifiedPlace<'_>) -> Result<Place, Failure> {
    let origin = match item.kind() {
        VerifiedPlaceKind::Parameter(ordinal) => Origin::Parameter { ordinal },
        VerifiedPlaceKind::Local(ordinal) => Origin::Local { ordinal },
        VerifiedPlaceKind::Temporary(value) => Origin::Temporary { value: value.index() },
        VerifiedPlaceKind::StructField { base, ordinal } => {
            Origin::StructField { base: base.index(), ordinal }
        }
        VerifiedPlaceKind::EnumPayload { base, variant } => {
            Origin::EnumPayload { base: base.index(), variant }
        }
        VerifiedPlaceKind::FixedArrayConstant { base, index } => {
            Origin::FixedArrayConstant { base: base.index(), index }
        }
    };
    Ok(Place {
        id: item.id().index(),
        span: range(item.span()),
        ty: value_type(layouts, item.ty(), None)?,
        is_copy: item.is_copy(),
        origin,
    })
}
