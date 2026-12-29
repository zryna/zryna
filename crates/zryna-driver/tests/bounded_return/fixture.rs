use zryna_frontend::{native_lexer, native_parser};
use zryna_ir::{
    Type,
    control_flow_v1::{self as ir, raw},
};
use zryna_semantics::control_flow_v1::SemanticInput;
use zryna_source::{SourceFileInput, SourceMap, Span};
use zryna_syntax::v3::{ProjectSyntaxSnapshot, verify_snapshot};

pub(super) struct Fixture {
    pub(super) sources: SourceMap,
    pub(super) syntax: ProjectSyntaxSnapshot,
}

impl Fixture {
    pub(super) fn binary(
        param_ty: Option<&str>,
        result_ty: &str,
        left: &str,
        op: &str,
        right: &str,
    ) -> Self {
        let param = param_ty.map_or(String::new(), |ty| format!("flag: {ty}"));
        let source =
            format!("export function test({param}): {result_ty} {{ return {left} {op} {right}; }}");
        Self::from_sources(&[("main.zry", &source)])
    }

    pub(super) fn from_sources(files: &[(&str, &str)]) -> Self {
        let inputs = files
            .iter()
            .map(|(path, text)| SourceFileInput {
                path: (*path).to_owned(),
                text: (*text).to_owned(),
            })
            .collect();
        let sources = SourceMap::build(inputs).expect("source map");
        let lexed = native_lexer::lex(&sources).expect("source tokens");
        let snapshot = native_parser::v3::parse_v3_straight_line_candidate(&sources, &lexed)
            .expect("native v3 candidate");
        let syntax = verify_snapshot(snapshot, &sources).unwrap_or_else(|errors| {
            panic!("fixture must authenticate against source: {errors:?}")
        });
        Self { sources, syntax }
    }

    pub(super) fn input(&self) -> SemanticInput<'_> {
        SemanticInput::try_new(&self.syntax, &self.sources, self.syntax.files()[0].id())
            .expect("authenticated syntax and source")
    }

    pub(super) fn function(&self) -> Span {
        self.syntax.files()[0].functions()[0].span()
    }

    pub(super) fn checkpoint(&self) -> Span {
        self.syntax.files()[0].functions()[0].body().statements()[0].span()
    }

    pub(super) fn altered_program(
        &self,
        checkpoint: Span,
        export: Option<&str>,
        operation: raw::InstructionKind,
    ) -> ir::VerifiedProgram {
        let unit = &self.syntax.files()[0];
        let source = &unit.functions()[0];
        let module = raw::ModuleId(0);
        let result = raw::ValueId(1);
        let function = raw::Function {
            id: raw::FunctionId { module, declaration: 0 },
            entry_export: export.map(str::to_owned),
            span: source.span(),
            parameters: vec![raw::ValueDefinition {
                id: raw::ValueId(0),
                ty: Type::Bool,
                span: source.parameters()[0].name().span(),
            }],
            result: Type::Bool,
            blocks: vec![raw::Block {
                id: raw::BlockId(0),
                parameters: vec![],
                instructions: vec![raw::Instruction {
                    result: raw::ValueDefinition {
                        id: result,
                        ty: Type::Bool,
                        span: source.body().expressions()[2].span(),
                    },
                    kind: operation,
                }],
                terminators: vec![raw::SpannedTerminator {
                    span: checkpoint,
                    kind: raw::Terminator::Return(result),
                }],
            }],
        };
        self.verify_hostile_function(function)
    }

    pub(super) fn aliased_operands_with_unused_definition(&self) -> ir::VerifiedProgram {
        let source = &self.syntax.files()[0].functions()[0];
        let expressions = source.body().expressions();
        let value = raw::ValueId(0);
        let result = raw::ValueId(2);
        let instruction = |id, span, kind| raw::Instruction {
            result: raw::ValueDefinition { id, ty: Type::I32, span },
            kind,
        };
        self.verify_hostile_function(raw::Function {
            id: raw::FunctionId { module: raw::ModuleId(0), declaration: 0 },
            entry_export: Some("test".to_owned()),
            span: source.span(),
            parameters: vec![],
            result: Type::I32,
            blocks: vec![raw::Block {
                id: raw::BlockId(0),
                parameters: vec![],
                instructions: vec![
                    instruction(value, expressions[0].span(), raw::InstructionKind::I32Literal(2)),
                    instruction(
                        raw::ValueId(1),
                        expressions[1].span(),
                        raw::InstructionKind::I32Literal(99),
                    ),
                    instruction(
                        result,
                        expressions[2].span(),
                        raw::InstructionKind::I32Add { lhs: value, rhs: value },
                    ),
                ],
                terminators: vec![raw::SpannedTerminator {
                    span: self.checkpoint(),
                    kind: raw::Terminator::Return(result),
                }],
            }],
        })
    }

    fn verify_hostile_function(&self, function: raw::Function) -> ir::VerifiedProgram {
        let unit = &self.syntax.files()[0];
        let module = raw::ModuleId(0);
        let program = raw::Program {
            entry_module: module,
            modules: vec![raw::Module {
                id: module,
                source_file: unit.id(),
                functions: vec![function],
            }],
        };
        ir::verify(program, &self.sources, unit.id())
            .expect("hostile body passes ordinary IR verification")
    }
}
