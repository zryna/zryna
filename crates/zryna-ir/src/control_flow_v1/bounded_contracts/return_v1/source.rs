use zryna_source::FileId;
use zryna_syntax::v3::{
    ExpressionId, ExpressionKind, ExpressionSyntax, FunctionSyntax, StatementKind, TypeSyntaxKind,
};

use super::{Claim, Failure, IntegerSlice, Operand, Operation, Projection, Scope};
use crate::{
    Type,
    control_flow_v1::bounded_contracts::{MAX_INPUTS, Unit, Value},
};

pub(super) fn describe(
    function: &FunctionSyntax,
    entry: FileId,
    declaration_index: usize,
    scope: Scope,
) -> Result<Claim, Failure> {
    let parameters = function.parameters();
    let input = match scope {
        Scope::Whole(_) => "bool",
        Scope::Sample(IntegerSlice::Nonnegative { .. }) if parameters.len() == 2 => "i32",
        Scope::Sample(IntegerSlice::Index { .. }) if parameters.len() == 1 => "i32",
        Scope::Sample(_) => return Err(Failure::Unsupported),
    };
    if parameters.len() > MAX_INPUTS
        || parameters
            .iter()
            .any(|parameter| !matches!(parameter.type_syntax().kind(), TypeSyntaxKind::Named { name } if name == input))
    {
        return Err(Failure::Unsupported);
    }

    let result = match function.result_type().kind() {
        TypeSyntaxKind::Named { name } if name == "bool" => Type::Bool,
        TypeSyntaxKind::Named { name } if name == "i32" => Type::I32,
        _ => return Err(Failure::Unsupported),
    };
    let body = function.body();
    let ([block], [statement]) = (body.blocks(), body.statements()) else {
        return Err(Failure::Unsupported);
    };
    if block.statements().len() != 1 {
        return Err(Failure::Unsupported);
    }
    let StatementKind::Return { value, .. } = statement.kind() else {
        return Err(Failure::Unsupported);
    };
    let expressions = body.expressions();
    let kind =
        |value: ExpressionId| expressions.get(value.index() as usize).map(ExpressionSyntax::kind);
    let atom = |value| match kind(value).ok_or(Failure::Unsupported)? {
        ExpressionKind::Reference { name } => {
            let index = parameters
                .iter()
                .position(|parameter| parameter.name().text() == name.text())
                .ok_or(Failure::Unsupported)?;
            Ok(Operand::Input(u8::try_from(index).map_err(|_| Failure::Unsupported)?))
        }
        ExpressionKind::BoolLiteral { value } => Ok(Operand::Literal(Value::Bool(*value))),
        ExpressionKind::I32Literal { spelling } => spelling
            .parse()
            .map(|value| Operand::Literal(Value::I32(value, Unit::ONE)))
            .map_err(|_| Failure::Unsupported),
        _ => Err(Failure::Unsupported),
    };
    let binary =
        |operation, left, right| Ok(Projection::Binary(operation, atom(left)?, atom(right)?));
    let projection = match kind(*value).ok_or(Failure::Unsupported)? {
        ExpressionKind::Equal { lhs, rhs, .. } => binary(Operation::Equal, *lhs, *rhs),
        ExpressionKind::NotEqual { lhs, rhs, .. } => binary(Operation::NotEqual, *lhs, *rhs),
        ExpressionKind::Addition { lhs, rhs, .. } => binary(Operation::Add, *lhs, *rhs),
        ExpressionKind::Subtraction { lhs, rhs, .. } => binary(Operation::Subtract, *lhs, *rhs),
        ExpressionKind::Multiplication { lhs, rhs, .. } => binary(Operation::Multiply, *lhs, *rhs),
        _ => atom(*value).map(Projection::Atom),
    }?;
    let entry_export = (function.span().file() == entry && function.export_span().is_some())
        .then(|| function.name().span());
    Ok(Claim {
        entry,
        entry_export,
        declaration: function.span(),
        declaration_index,
        parameters: parameters.iter().map(|parameter| parameter.name().span()).collect(),
        result,
        checkpoint: statement.span(),
        projection,
        scope,
    })
}
