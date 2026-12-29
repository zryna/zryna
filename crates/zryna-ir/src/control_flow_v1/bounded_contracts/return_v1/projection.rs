use zryna_source::SourceMap;

use crate::{
    Type,
    control_flow_v1::{
        ValueIdentity, VerifiedInstruction, VerifiedInstructionKind as Instruction,
        VerifiedProgram, VerifiedTerminatorKind,
    },
};

use super::{Claim, Failure, Operand, Operation, Projection, Scope};
use crate::control_flow_v1::bounded_contracts::{MAX_INPUTS, Unit, Value};

pub(super) fn derive(
    program: &VerifiedProgram,
    sources: &SourceMap,
    claim: &Claim,
) -> Result<Projection, Failure> {
    let entry = program.modules().nth(program.entry_module().index() as usize);
    if entry.map(crate::control_flow_v1::VerifiedModule::source_file) != Some(claim.entry) {
        return Err(Failure::Mismatch);
    }
    let source = sources.source(claim.declaration.file()).ok_or(Failure::Mismatch)?;
    let module = program
        .modules()
        .find(|module| module.source_file() == source.id())
        .ok_or(Failure::Mismatch)?;
    let function = module
        .functions()
        .nth(claim.declaration_index)
        .filter(|function| {
            function.span() == claim.declaration && function.result() == claim.result
        })
        .ok_or(Failure::Mismatch)?;
    let name = function.public_export().map(|export| export.logical_name().as_str());
    let expected_name = claim
        .entry_export
        .map(|span| {
            source.text().get(span.start() as usize..span.end() as usize).ok_or(Failure::Mismatch)
        })
        .transpose()?;
    if name != expected_name {
        return Err(Failure::Mismatch);
    }
    let parameters = function.parameters();
    if parameters.len() != claim.parameters.len() {
        return Err(Failure::Mismatch);
    }
    if parameters.len() > MAX_INPUTS {
        return Err(Failure::Unsupported);
    }
    let parameter_type = match claim.scope {
        Scope::Whole(_) => Type::Bool,
        Scope::Sample(_) => Type::I32,
    };
    let mut values = Vec::with_capacity(parameters.len());
    for ((value, ty, span), expected) in parameters.zip(&claim.parameters) {
        if span != *expected {
            return Err(Failure::Mismatch);
        }
        if ty != parameter_type {
            return Err(Failure::Unsupported);
        }
        values.push(value);
    }
    let mut blocks = function.blocks();
    if blocks.len() != 1 {
        return Err(Failure::Unsupported);
    }
    let block = blocks.next().ok_or(Failure::Unsupported)?;
    let terminator = block.terminator();
    if terminator.span() != claim.checkpoint {
        return Err(Failure::Mismatch);
    }
    let VerifiedTerminatorKind::Return(result) = terminator.kind() else {
        return Err(Failure::Unsupported);
    };

    let instructions = block.instructions();
    if block.parameters().len() != 0 || instructions.len() > 3 {
        return Err(Failure::Unsupported);
    }
    let instructions = instructions.collect::<Vec<_>>();
    let mut used = Vec::with_capacity(instructions.len());
    let actual = project(result, &values, &instructions, &mut used)?;
    if instructions.iter().any(|instruction| !used.contains(&instruction.result())) {
        return Err(Failure::Unsupported);
    }
    Ok(actual)
}

fn project(
    result: ValueIdentity,
    parameters: &[ValueIdentity],
    instructions: &[VerifiedInstruction<'_>],
    used: &mut Vec<ValueIdentity>,
) -> Result<Projection, Failure> {
    let Some(instruction) = instructions.iter().find(|instruction| instruction.result() == result)
    else {
        return Ok(Projection::Atom(operand(result, parameters, instructions, used)?));
    };
    let (operation, left, right) = match instruction.kind() {
        Instruction::Eq(left, right) => (Operation::Equal, left, right),
        Instruction::Ne(left, right) => (Operation::NotEqual, left, right),
        Instruction::I32Add(left, right) => (Operation::Add, left, right),
        Instruction::I32Sub(left, right) => (Operation::Subtract, left, right),
        Instruction::I32Mul(left, right) => (Operation::Multiply, left, right),
        _ => return Ok(Projection::Atom(operand(result, parameters, instructions, used)?)),
    };
    used.push(result);
    let left = operand(left, parameters, instructions, used)?;
    let right = operand(right, parameters, instructions, used)?;
    Ok(Projection::Binary(operation, left, right))
}

fn operand(
    value: ValueIdentity,
    parameters: &[ValueIdentity],
    instructions: &[VerifiedInstruction<'_>],
    used: &mut Vec<ValueIdentity>,
) -> Result<Operand, Failure> {
    if let Some(index) = parameters.iter().position(|parameter| *parameter == value) {
        return Ok(Operand::Input(u8::try_from(index).map_err(|_| Failure::Unsupported)?));
    }
    let literal = match instructions.iter().find(|instruction| instruction.result() == value) {
        Some(instruction) => match instruction.kind() {
            Instruction::BoolLiteral(value) => Value::Bool(value),
            Instruction::I32Literal(value) => Value::I32(value, Unit::ONE),
            _ => return Err(Failure::Unsupported),
        },
        None => return Err(Failure::Unsupported),
    };
    used.push(value);
    Ok(Operand::Literal(literal))
}
