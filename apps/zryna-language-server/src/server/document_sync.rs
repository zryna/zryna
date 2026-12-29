use std::{collections::BTreeMap, time::Instant};

use serde_json::{Value, json};
use zryna_driver::diagnostic_sessions::{DiagnosticRevision, DiagnosticSession};
use zryna_source::{NormalizedSourcePath, SourceMap};

use super::{ActiveSnapshot, AnalysisProfile, RevisionCompiler, Server};
use crate::{
    diagnostics::{decode_report, standard_notifications},
    documents::{Document, source_map},
    params::{DidChangeParams, DidCloseParams, DidOpenParams, decode_params},
    protocol::{self, log_invalid, log_message, response_message},
};

impl<Compiler: RevisionCompiler> Server<Compiler> {
    pub(super) fn did_open(&mut self, params: Option<Value>) -> Vec<Value> {
        let Some(params) = decode_params::<DidOpenParams>(params) else {
            return vec![log_invalid()];
        };
        let item = params.text_document;
        let Some(path) = self.path_for_uri(&item.uri) else {
            return vec![log_invalid()];
        };
        if item.language_id != "zryna"
            || item.version < 0
            || (!matches!(
                self.profile,
                AnalysisProfile::DataOwnership | AnalysisProfile::NativeCheck
            ) && !self.documents.is_empty())
            || self.documents.contains_key(&item.uri)
        {
            return vec![log_invalid()];
        }
        let entry = self.entry_uri.clone().unwrap_or_else(|| item.uri.clone());
        let mut candidate = self.documents.clone();
        candidate.insert(item.uri, Document { path, text: item.text, version: item.version });
        self.admit_documents(entry, candidate)
    }

    pub(super) fn did_change(&mut self, params: Option<Value>) -> Vec<Value> {
        let Some(params) = decode_params::<DidChangeParams>(params) else {
            return vec![log_invalid()];
        };
        let [change] = params.content_changes.as_slice() else {
            return vec![log_invalid()];
        };
        let Some(entry) = self.entry_uri.clone() else {
            return vec![log_invalid()];
        };
        let mut candidate = self.documents.clone();
        let Some(document) = candidate.get_mut(&params.text_document.uri) else {
            return vec![log_invalid()];
        };
        if params.text_document.version <= document.version {
            return vec![log_invalid()];
        }
        document.text.clone_from(&change.text);
        document.version = params.text_document.version;
        self.admit_documents(entry, candidate)
    }

    pub(super) fn did_close(&mut self, params: Option<Value>) -> Vec<Value> {
        let Some(params) = decode_params::<DidCloseParams>(params) else {
            return vec![log_invalid()];
        };
        let Some(closed) = self.documents.remove(&params.text_document.uri) else {
            return vec![log_invalid()];
        };
        if self.entry_uri.as_deref() == Some(&params.text_document.uri) {
            self.entry_uri = self.documents.keys().next().cloned();
        }
        let mut output = vec![protocol::notification(
            "textDocument/publishDiagnostics",
            &json!({
                "uri":params.text_document.uri,"version":closed.version,"diagnostics":[]
            }),
        )];
        if let Some(native) = self.native.as_mut() {
            if let Err(error) = native.admit_after_close(self.entry_uri.as_deref(), &self.documents)
            {
                output.push(log_message(&error.to_string()));
            }
            return output;
        }
        if self.documents.is_empty() {
            match DiagnosticSession::try_new() {
                Ok(session) => self.session = session,
                Err(error) => output.push(log_message(&error.to_string())),
            }
            self.active = None;
        } else {
            output.extend(self.rebuild());
        }
        output
    }

    fn rebuild(&mut self) -> Vec<Value> {
        let sources = match source_map(&self.documents) {
            Ok(sources) => sources,
            Err(error) => {
                self.active = None;
                if let Ok(session) = DiagnosticSession::try_new() {
                    self.session = session;
                }
                return vec![log_message(&error.to_string())];
            }
        };
        self.admit_sources(sources)
    }

    fn admit_documents(
        &mut self,
        entry: String,
        documents: BTreeMap<String, Document>,
    ) -> Vec<Value> {
        if let Some(native) = self.native.as_mut() {
            return match native.admit(&entry, &documents) {
                Ok(()) => {
                    self.entry_uri = Some(entry);
                    self.documents = documents;
                    Vec::new()
                }
                Err(error) => vec![log_message(&error.to_string())],
            };
        }
        let sources = match source_map(&documents) {
            Ok(sources) => sources,
            Err(error) => return vec![log_message(&error.to_string())],
        };
        self.entry_uri = Some(entry);
        self.documents = documents;
        self.admit_sources(sources)
    }

    fn admit_sources(&mut self, sources: SourceMap) -> Vec<Value> {
        let admitted = match self.profile {
            AnalysisProfile::NativeCheck => {
                return vec![log_message("native check is unavailable")];
            }
            AnalysisProfile::Scalar => self.compiler.admit(&mut self.session, sources.clone()),
            AnalysisProfile::ControlFlow => {
                let Some(path) = self.documents.values().next().map(|document| &document.path)
                else {
                    return vec![log_message("missing M2 entrypoint")];
                };
                let Ok(entrypoint) = NormalizedSourcePath::new(path.clone()) else {
                    return vec![log_message("invalid M2 entrypoint")];
                };
                self.compiler.admit_control_flow(&mut self.session, sources.clone(), &entrypoint)
            }
            AnalysisProfile::DataOwnership => {
                let Some(root) = self.source_root.as_ref() else {
                    return vec![log_message("missing M3 workspace root")];
                };
                let Some(path) = self
                    .entry_uri
                    .as_ref()
                    .and_then(|uri| self.documents.get(uri))
                    .map(|document| &document.path)
                else {
                    return vec![log_message("missing M3 entrypoint")];
                };
                let Ok(entrypoint) = NormalizedSourcePath::new(path.clone()) else {
                    return vec![log_message("invalid M3 entrypoint")];
                };
                self.compiler.admit_data_ownership_workspace(
                    &mut self.session,
                    root,
                    sources.clone(),
                    &entrypoint,
                )
            }
        };
        match admitted {
            Ok(revision) => {
                let retained = self.session.active_sources(revision).cloned().unwrap_or(sources);
                self.active = Some(ActiveSnapshot { revision, sources: retained });
                self.publish_diagnostics(revision)
            }
            Err(error) => {
                let fallback = self.session.admit_unready(sources.clone());
                self.active = fallback.ok().map(|revision| ActiveSnapshot { revision, sources });
                vec![log_message(&error.to_string())]
            }
        }
    }

    fn publish_diagnostics(&mut self, revision: DiagnosticRevision) -> Vec<Value> {
        let request = json!({
            "query_version":1,"request_id":format!("diagnostics:{}", revision.revision()),
            "snapshot":revision.handle().to_string(),"revision":revision.revision(),
            "method":"diagnostics","params":{},"limits":{"work":100_000,"results":10_000}
        });
        let Ok(bytes) = serde_json::to_vec(&request) else {
            return vec![log_message("diagnostic request encoding failed")];
        };
        let pending = match self.session.begin_diagnostics(&bytes, Instant::now()) {
            Ok(pending) => pending,
            Err(response) => return vec![log_message(response_message(&response))],
        };
        let response = self.session.finish_diagnostics(pending, Instant::now());
        let Some(encoded) =
            response.encoded().and_then(|value| serde_json::from_str::<Value>(value).ok())
        else {
            return vec![log_message(response_message(&response))];
        };
        let Some(report) = decode_report(&encoded) else {
            return vec![log_message("diagnostic response validation failed")];
        };
        let versions = self
            .documents
            .iter()
            .map(|(uri, document)| json!({"uri":uri,"version":document.version}))
            .collect::<Vec<_>>();
        let mut output = vec![protocol::notification(
            "zryna/publishDiagnostics",
            &json!({
                "snapshot":revision.handle().to_string(),"revision":revision.revision(),"documents":versions,"report":report
            }),
        )];
        output.extend(standard_notifications(&report, &self.documents, self.encoding, false));
        output
    }
}
