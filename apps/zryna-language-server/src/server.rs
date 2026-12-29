use std::{
    collections::{BTreeMap, VecDeque},
    path::{Path, PathBuf},
};

mod compiler;
mod definitions;
mod document_sync;
mod formatting;
mod native_check;
mod outgoing;
mod profiles;
use formatting::PendingFormatting;
use native_check::NativeChecks;
pub(crate) use native_check::NativeOnly;
use profiles::AnalysisProfile;

use outgoing::OutstandingRequests;
pub use outgoing::{MAX_OUTSTANDING_REQUESTS, Outgoing};

pub use compiler::RevisionCompiler;
use serde_json::Value;
use zryna_driver::WorkspaceSourceRoot;
use zryna_driver::diagnostic_sessions::{
    DiagnosticRevision, DiagnosticSession, PendingDefinitionQuery,
};
use zryna_source::SourceMap;

use crate::{
    coordinates::PositionEncoding,
    documents::Document,
    params::{CancelParams, decode_params},
    protocol::{self, Incoming, RequestId, empty_params, log_invalid},
};

#[derive(Clone, Debug)]
struct ActiveSnapshot {
    revision: DiagnosticRevision,
    sources: SourceMap,
}

struct PendingDefinition {
    id: RequestId,
    query: PendingDefinitionQuery,
    revision: DiagnosticRevision,
    sources: SourceMap,
}

/// One bounded LSP connection and its immutable compiler revisions.
pub struct Server<Compiler> {
    compiler: Compiler,
    session: DiagnosticSession,
    root_uri: Option<String>,
    root_path: Option<PathBuf>,
    source_root: Option<WorkspaceSourceRoot>,
    entry_uri: Option<String>,
    encoding: PositionEncoding,
    profile: AnalysisProfile,
    documents: BTreeMap<String, Document>,
    active: Option<ActiveSnapshot>,
    native: Option<NativeChecks>,
    pending: VecDeque<PendingDefinition>,
    pending_formatting: VecDeque<PendingFormatting>,
    outstanding: OutstandingRequests,
    initialized: bool,
    shutting_down: bool,
    exit: bool,
}

impl<Compiler: RevisionCompiler> Server<Compiler> {
    /// Creates an uninitialized connection.
    ///
    /// # Errors
    ///
    /// Returns an error only if process-local session identity is exhausted.
    pub fn new(
        compiler: Compiler,
    ) -> Result<Self, zryna_driver::diagnostic_sessions::DiagnosticSessionError> {
        Ok(Self {
            compiler,
            session: DiagnosticSession::try_new()?,
            root_uri: None,
            root_path: None,
            source_root: None,
            entry_uri: None,
            encoding: PositionEncoding::Utf16,
            profile: AnalysisProfile::Scalar,
            documents: BTreeMap::new(),
            active: None,
            native: None,
            pending: VecDeque::new(),
            pending_formatting: VecDeque::new(),
            outstanding: OutstandingRequests::new(),
            initialized: false,
            shutting_down: false,
            exit: false,
        })
    }

    /// Captures one trusted workspace root before protocol initialization.
    ///
    /// # Errors
    /// Rejects unsafe, unavailable, or late root configuration.
    pub fn configure_workspace_root(&mut self, root: &Path) -> Result<(), String> {
        if self.initialized || self.root_path.is_some() || !self.documents.is_empty() {
            return Err("workspace root must be configured before initialization".to_owned());
        }
        let source_root = WorkspaceSourceRoot::capture(root).map_err(|error| error.to_string())?;
        self.root_path = Some(root.to_path_buf());
        self.source_root = Some(source_root);
        Ok(())
    }

    /// Decodes and handles one complete JSON-RPC payload.
    #[must_use]
    pub fn handle_bytes(&mut self, bytes: &[u8]) -> Vec<Outgoing> {
        match protocol::decode(bytes) {
            Ok(message) => self.handle_reserved(message),
            Err(error) => vec![Outgoing::untracked(error)],
        }
    }

    /// Returns whether a valid `exit` notification ended this connection.
    #[must_use]
    pub const fn should_exit(&self) -> bool {
        self.exit
    }

    /// Returns whether definition work is waiting for queued cancellation or revision changes.
    #[must_use]
    pub fn has_pending(&self) -> bool {
        !self.pending.is_empty()
            || !self.pending_formatting.is_empty()
            || self.native.as_ref().is_some_and(NativeChecks::has_pending)
    }

    fn handle(&mut self, message: Incoming) -> Vec<Value> {
        if self.shutting_down && message.method != "exit" && message.method != "$/cancelRequest" {
            return message.id.as_ref().map_or_else(Vec::new, |id| {
                vec![protocol::error(Some(id), -32600, "Server is shutting down")]
            });
        }
        match message.method.as_str() {
            "initialize" => self.initialize(message),
            "initialized"
                if message.id.is_none()
                    && self.initialized
                    && empty_params(message.params.as_ref()) =>
            {
                Vec::new()
            }
            "textDocument/didOpen" if message.id.is_none() && self.initialized => {
                self.did_open(message.params)
            }
            "textDocument/didChange" if message.id.is_none() && self.initialized => {
                self.did_change(message.params)
            }
            "textDocument/didClose" if message.id.is_none() && self.initialized => {
                self.did_close(message.params)
            }
            "textDocument/definition"
                if message.id.is_some() && self.initialized && self.native.is_none() =>
            {
                self.definition(message)
            }
            "textDocument/formatting" | "textDocument/rangeFormatting"
                if message.id.is_some() && self.initialized && self.native.is_none() =>
            {
                self.formatting(message)
            }
            "zryna/checkSaved" if self.initialized && self.native.is_some() => {
                self.check_saved(message)
            }
            "$/cancelRequest" if message.id.is_none() && self.initialized => {
                self.cancel(message.params)
            }
            "shutdown" if message.id.is_some() && self.initialized => {
                let Some(id) = message.id.as_ref() else {
                    return Vec::new();
                };
                if !empty_params(message.params.as_ref()) {
                    return vec![protocol::invalid_params(Some(id))];
                }
                self.shutting_down = true;
                if let Some(native) = self.native.as_mut() {
                    native.shutdown();
                    self.documents.clear();
                }
                vec![protocol::response(id, &Value::Null)]
            }
            "exit"
                if message.id.is_none()
                    && self.shutting_down
                    && empty_params(message.params.as_ref()) =>
            {
                self.exit = true;
                Vec::new()
            }
            _ => message
                .id
                .as_ref()
                .map_or_else(Vec::new, |id| vec![protocol::method_not_found(Some(id))]),
        }
    }

    fn cancel(&mut self, params: Option<Value>) -> Vec<Value> {
        let Some(params) = decode_params::<CancelParams>(params) else {
            return vec![log_invalid()];
        };
        let Some(id) = protocol::decode_id(params.id) else {
            return vec![log_invalid()];
        };
        if let Some(native) = self.native.as_mut() {
            native.cancel_saved(&id);
        }
        self.cancel_formatting(&id);
        let _ = self.session.cancel(id.internal());
        Vec::new()
    }
}
