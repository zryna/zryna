use std::collections::BTreeMap;

use super::{
    Errors, SemanticInput, SemanticResult, collect_signatures, function_offsets,
    incremental::{self, Attempt},
    ir, lower_function, raw, resolve_imports, verify_call_graph, verify_entry_exports,
    verify_module_graph,
};

pub(super) fn lower(
    input: SemanticInput<'_>,
    mut reuse: Option<&mut Attempt<'_>>,
) -> SemanticResult {
    let sources = input.sources();
    let snapshot = input.syntax();
    let mut errors = Errors::new(sources);
    let Some(mut modules) = run_phase(&mut errors, |errors| collect_signatures(snapshot, errors))
    else {
        return Err(errors.finish());
    };
    let paths = snapshot
        .files()
        .iter()
        .enumerate()
        .map(|(index, file)| (file.path().clone(), index))
        .collect::<BTreeMap<_, _>>();
    if run_phase(&mut errors, |errors| {
        resolve_imports(snapshot, &paths, &mut modules, errors);
    })
    .is_none()
    {
        return Err(errors.finish());
    }
    if run_phase(&mut errors, |errors| {
        verify_module_graph(snapshot, input.entry(), &modules, errors);
    })
    .is_none()
    {
        return Err(errors.finish());
    }
    if run_phase(&mut errors, |errors| verify_entry_exports(input.entry(), &modules, errors))
        .is_none()
    {
        return Err(errors.finish());
    }

    if let Some(reuse) = reuse.as_mut().filter(|_| errors.is_empty()) {
        reuse.prepare(input, &modules);
    }
    let offsets = function_offsets(&modules);
    let mut call_edges = Vec::new();
    let mut raw_modules = Vec::with_capacity(snapshot.files().len());
    'modules: for (module_index, file) in snapshot.files().iter().enumerate() {
        let mut functions = Vec::with_capacity(file.functions().len());
        for (function_index, function) in file.functions().iter().enumerate() {
            let symbol = &modules[module_index].functions[function_index];
            let first_edge = call_edges.len();
            let previous = reuse
                .as_mut()
                .filter(|_| errors.is_empty())
                .and_then(|reuse| reuse.take_body(sources, symbol, &mut call_edges));
            let reused = previous.is_some();
            let lowered = previous.or_else(|| {
                lower_function(
                    function,
                    symbol,
                    &modules[module_index].callables,
                    &modules,
                    &offsets,
                    &mut call_edges,
                    &mut errors,
                    file.id() == input.entry(),
                )
            });
            if let Some(reuse) = reuse.as_mut() {
                reuse.observe(sources, symbol, reused, lowered.as_ref(), &call_edges[first_edge..]);
            }
            if let Some(lowered) = lowered {
                functions.push(lowered);
            }
            if errors.is_exhausted() {
                break 'modules;
            }
        }
        raw_modules.push(raw::Module {
            id: raw::ModuleId(u32::try_from(module_index).unwrap_or(u32::MAX)),
            source_file: file.id(),
            functions,
        });
    }
    if !errors.is_exhausted() {
        verify_call_graph(&modules, &call_edges, &mut errors);
    }
    if !errors.is_empty() {
        return Err(errors.finish());
    }

    let raw =
        raw::Program { entry_module: raw::ModuleId(input.entry().index()), modules: raw_modules };
    if let Some(reuse) = reuse {
        reuse.program_digest = incremental::program_digest(&raw);
    }
    ir::verify(raw, sources, input.entry())
}

pub(super) fn run_phase<T>(
    errors: &mut Errors<'_>,
    phase: impl FnOnce(&mut Errors<'_>) -> T,
) -> Option<T> {
    if errors.is_exhausted() {
        return None;
    }
    let result = phase(errors);
    (!errors.is_exhausted()).then_some(result)
}
