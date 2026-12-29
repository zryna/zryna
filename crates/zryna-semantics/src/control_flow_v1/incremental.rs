//! Bounded reuse of successful function lowering behind whole-program verification.

use std::sync::Arc;

use zryna_source::SourceMap;

use super::{CallEdge, FunctionSymbol, ModuleSymbols, SemanticInput, SemanticResult, compose, raw};

mod entry;
mod fingerprints;
use entry::BodyEntry;
use fingerprints::{Fingerprint, declaration, project, signatures};

pub(super) use fingerprints::program_digest;

/// Maximum number of retained function bodies per incremental cache.
pub const MAX_CACHED_FUNCTIONS: usize = 512;
/// Maximum charged heap bytes retained by one function-body cache.
pub const MAX_CACHED_BYTES: usize = 4 * 1024 * 1024;

/// Opaque process-local cache of successfully lowered bodies from one accepted program.
#[derive(Default)]
pub struct BodyCache {
    topology: Option<Fingerprint>,
    bodies: Vec<Arc<BodyEntry>>,
    bytes: usize,
}

impl BodyCache {
    /// Returns the deterministically charged retained body storage.
    #[must_use]
    pub const fn retained_bytes(&self) -> usize {
        self.bytes
    }

    fn initial_slots(&self) -> usize {
        if self.bodies.is_empty() { 4 * size_of::<Arc<BodyEntry>>() } else { 0 }
    }

    fn remaining(&self) -> usize {
        if self.topology.is_none() || self.bodies.len() >= MAX_CACHED_FUNCTIONS {
            return 0;
        }
        MAX_CACHED_BYTES.saturating_sub(self.bytes + self.initial_slots())
    }

    fn remember(&mut self, entry: Arc<BodyEntry>) {
        if entry.charge <= self.remaining() {
            self.bytes += entry.charge + self.initial_slots();
            self.bodies.push(entry);
        }
    }
}

/// Observed semantic work, in canonical declaration order within each list.
#[derive(Default)]
pub struct RecheckStats {
    /// Function identities whose body lowerer ran.
    pub rechecked: Vec<raw::FunctionId>,
    /// Function identities whose body lowerer was skipped.
    pub reused: Vec<raw::FunctionId>,
    /// Candidate bodies rejected by their integrity or source-rebinding checks.
    pub invalid_cache_records: usize,
}

/// One complete semantic check with verification and optional future reuse.
pub struct IncrementalRun {
    /// Mandatory verifier result for the exact current source map.
    pub program: SemanticResult,
    /// Fresh cache from the accepted result. Failed runs supply an empty cache.
    pub cache: BodyCache,
    /// Lowering actions taken by this run.
    pub stats: RecheckStats,
    /// Fingerprint of the complete accepted IR, including source coordinates.
    pub program_digest: Option<[u8; 32]>,
}

/// Rechecks an exact protocol-v3 input while optionally retaining successful function bodies.
///
/// The compiler host owns the cache lifetime and context. A context change invalidates every
/// record. Pass no cache to request a fresh check with the same reporting surface. Every attempt
/// runs current global semantic admission and constructs verifier authority for the new source map.
#[must_use]
pub fn lower_incremental(
    input: SemanticInput<'_>,
    previous: Option<&BodyCache>,
    context: [u8; 32],
) -> IncrementalRun {
    let mut attempt = Attempt {
        previous,
        context,
        next: BodyCache::default(),
        signatures: Vec::new(),
        stats: RecheckStats::default(),
        program_digest: None,
    };
    let program = compose::lower(input, Some(&mut attempt));
    let accepted = program.is_ok();
    IncrementalRun {
        program,
        cache: if accepted { attempt.next } else { BodyCache::default() },
        stats: attempt.stats,
        program_digest: if accepted { attempt.program_digest } else { None },
    }
}

pub(super) struct Attempt<'cache> {
    previous: Option<&'cache BodyCache>,
    context: Fingerprint,
    next: BodyCache,
    signatures: Vec<Fingerprint>,
    stats: RecheckStats,
    pub(super) program_digest: Option<Fingerprint>,
}

impl Attempt<'_> {
    pub(super) fn prepare(&mut self, input: SemanticInput<'_>, modules: &[ModuleSymbols]) {
        if self.previous.is_some() {
            self.next.topology = Some(project(input, modules, &self.context));
            self.signatures = signatures(modules);
        }
    }

    pub(super) fn take_body(
        &mut self,
        sources: &SourceMap,
        symbol: &FunctionSymbol,
        calls: &mut Vec<CallEdge>,
    ) -> Option<raw::Function> {
        let previous = self.previous?;
        if self.next.topology.is_none() || previous.topology != self.next.topology {
            return None;
        }
        let index = previous.bodies.binary_search_by_key(&symbol.id, |entry| entry.id()).ok()?;
        let entry = &previous.bodies[index];
        if entry.declaration != declaration(sources, symbol)?
            || !entry.dependencies_current(&self.signatures)
            || entry.call_count() > super::MAX_CALL_EDGES.saturating_sub(calls.len())
        {
            return None;
        }
        if let Some((body, edges)) = entry.rebind(sources, symbol.declaration_span) {
            self.next.remember(Arc::clone(entry));
            calls.extend(edges);
            return Some(body);
        }
        self.stats.invalid_cache_records += 1;
        None
    }

    pub(super) fn observe(
        &mut self,
        sources: &SourceMap,
        symbol: &FunctionSymbol,
        reused: bool,
        body: Option<&raw::Function>,
        calls: &[CallEdge],
    ) {
        if reused {
            self.stats.reused.push(symbol.id);
            return;
        }
        self.stats.rechecked.push(symbol.id);
        let remaining = self.next.remaining();
        if remaining == 0 {
            return;
        }
        let Some(body) = body else { return };
        let Some(key) = declaration(sources, symbol) else { return };
        if let Some(entry) = BodyEntry::retain(key, body, calls, &self.signatures, remaining) {
            self.next.remember(Arc::new(entry));
        }
    }
}

#[cfg(test)]
mod tests;
