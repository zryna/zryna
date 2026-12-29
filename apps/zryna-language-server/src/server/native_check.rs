use std::{collections::BTreeMap, path::Path};

use serde::Deserialize;
use serde_json::{Value, json};
use zryna_driver::diagnostic_sessions::{
    DiagnosticRevision, DiagnosticSession,
    native_checks::{
        CheckClient, CheckDocument, CheckError, CheckOutput, CheckRequest, CheckService,
    },
};
use zryna_source::{NormalizedSourcePath, SourceMap};

#[cfg(test)]
mod tests;

use super::{Outgoing, RevisionCompiler, Server};
use crate::{
    diagnostics::standard_notifications,
    documents::Document,
    params::decode_params,
    protocol::{self, Incoming, RequestId, log_message},
};

pub(crate) struct NativeOnly;

impl RevisionCompiler for NativeOnly {
    type Error = CheckError;

    fn admit(
        &mut self,
        _session: &mut DiagnosticSession,
        _sources: SourceMap,
    ) -> Result<DiagnosticRevision, Self::Error> {
        Err(CheckError::Unavailable)
    }

    fn admit_control_flow(
        &mut self,
        _session: &mut DiagnosticSession,
        _sources: SourceMap,
        _entrypoint: &NormalizedSourcePath,
    ) -> Result<DiagnosticRevision, Self::Error> {
        Err(CheckError::Unavailable)
    }
}

pub(super) struct NativeChecks {
    editor: Option<CheckClient>,
    checkout: Option<CheckClient>,
    service: CheckService,
    revision: u64,
    visible: Option<u64>,
    editor_pending: bool,
    saved_pending: Option<SavedRequest>,
}

struct SavedRequest {
    id: RequestId,
    cancelled: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SavedParams {
    entry: String,
}

impl Server<NativeOnly> {
    pub(crate) fn new_native(root: &Path) -> Result<Self, String> {
        let service = CheckService::start(root).map_err(|error| error.to_string())?;
        let mut server = Self::new(NativeOnly).map_err(|error| error.to_string())?;
        server.root_path = Some(root.to_path_buf());
        server.native = Some(NativeChecks {
            editor: None,
            checkout: None,
            service,
            revision: 0,
            visible: None,
            editor_pending: false,
            saved_pending: None,
        });
        Ok(server)
    }
}

impl NativeChecks {
    pub(super) fn admit(
        &mut self,
        entry: &str,
        documents: &BTreeMap<String, Document>,
    ) -> Result<(), CheckError> {
        let entry = documents.get(entry).ok_or(CheckError::InvalidInput)?;
        let revision = self.revision.checked_add(1).ok_or(CheckError::Unavailable)?;
        let overlays = documents
            .values()
            .map(|document| {
                Ok(CheckDocument {
                    path: document.path.clone(),
                    version: u64::try_from(document.version)
                        .map_err(|_| CheckError::InvalidInput)?,
                    text: document.text.clone(),
                })
            })
            .collect::<Result<_, CheckError>>()?;
        let request = CheckRequest { revision, entry: entry.path.clone(), documents: overlays };
        if let Some(editor) = self.editor.as_mut() {
            editor.submit(request)?;
        } else {
            let mut editor = self.service.connect()?;
            editor.submit(request)?;
            self.editor = Some(editor);
        }
        self.revision = revision;
        self.visible = Some(revision);
        self.editor_pending = true;
        Ok(())
    }

    pub(super) fn admit_after_close(
        &mut self,
        entry: Option<&str>,
        documents: &BTreeMap<String, Document>,
    ) -> Result<(), CheckError> {
        let result = entry.map_or(Ok(()), |entry| self.admit(entry, documents));
        if entry.is_none() || result.is_err() {
            self.release_editor();
        }
        result
    }

    fn release_editor(&mut self) {
        self.editor = None;
        self.visible = None;
        self.editor_pending = false;
    }

    pub(super) fn has_pending(&self) -> bool {
        self.editor_pending || self.saved_pending.is_some()
    }

    pub(super) fn is_visible(&self, revision: u64) -> bool {
        self.visible == Some(revision)
    }

    pub(super) fn cancel_saved(&mut self, id: &RequestId) {
        if let Some(request) = self.saved_pending.as_mut()
            && &request.id == id
        {
            request.cancelled = true;
            if let Some(checkout) = self.checkout.as_mut() {
                checkout.cancel();
            }
        }
    }

    pub(super) fn shutdown(&mut self) {
        self.release_editor();
        self.checkout = None;
        if let Some(saved) = self.saved_pending.as_mut() {
            saved.cancelled = true;
        }
    }

    fn submit_saved(&mut self, entry: String) -> Result<(), CheckError> {
        if self.saved_pending.is_some() {
            return Err(CheckError::Busy);
        }
        let checkout = match self.checkout.as_mut() {
            Some(checkout) => checkout,
            None => self.checkout.insert(self.service.connect()?),
        };
        self.revision = self.revision.checked_add(1).ok_or(CheckError::Unavailable)?;
        checkout.submit(CheckRequest { revision: self.revision, entry, documents: Vec::new() })
    }

    fn finish_saved(&mut self) -> Option<Outgoing> {
        let saved = self.saved_pending.as_ref()?;
        let value = if saved.cancelled {
            protocol::error(Some(&saved.id), -32800, "Request cancelled")
        } else {
            let (_, result) = self.checkout.as_mut()?.poll()?;
            match decode(result) {
                Ok(value) => protocol::response(&saved.id, &value),
                Err(error) => protocol::error(Some(&saved.id), -32803, &error.to_string()),
            }
        };
        let saved = self.saved_pending.take()?;
        Some(Outgoing::tracked(value, saved.id.internal().to_owned()))
    }
}

fn decode(result: Result<CheckOutput, CheckError>) -> Result<Value, CheckError> {
    serde_json::from_str(&result?).map_err(|_| CheckError::Unavailable)
}

impl<Compiler: RevisionCompiler> Server<Compiler> {
    pub(super) fn check_saved(&mut self, message: Incoming) -> Vec<Value> {
        let (Some(id), Some(native)) = (message.id, self.native.as_mut()) else {
            return Vec::new();
        };
        let Some(params) = decode_params::<SavedParams>(message.params) else {
            return vec![protocol::invalid_params(Some(&id))];
        };
        match native.submit_saved(params.entry) {
            Ok(()) => {
                native.saved_pending = Some(SavedRequest { id, cancelled: false });
                Vec::new()
            }
            Err(CheckError::InvalidInput) => vec![protocol::invalid_params(Some(&id))],
            Err(error) => vec![protocol::error(Some(&id), -32803, &error.to_string())],
        }
    }

    pub(super) fn finish_native(&mut self) -> Vec<Outgoing> {
        let Some(native) = self.native.as_mut() else {
            return Vec::new();
        };
        let mut output = native.finish_saved().into_iter().collect::<Vec<_>>();
        let Some((revision, result)) = native.editor.as_mut().and_then(CheckClient::poll) else {
            return output;
        };
        native.editor_pending = false;
        if !native.is_visible(revision) {
            return output;
        }
        match decode(result) {
            Ok(value) => {
                let versions = self
                    .documents
                    .iter()
                    .map(|(uri, document)| json!({"uri": uri, "version": document.version}))
                    .collect::<Vec<_>>();
                let full = protocol::notification(
                    "zryna/publishNativeCheck",
                    &json!({
                        "revision": revision, "documents": versions, "check": value
                    }),
                );
                output.push(Outgoing::native(full, revision));
                output.extend(
                    standard_notifications(&value["report"], &self.documents, self.encoding, true)
                        .into_iter()
                        .map(|value| Outgoing::native(value, revision)),
                );
            }
            Err(error) => {
                output.push(Outgoing::native(log_message(&error.to_string()), revision));
            }
        }
        output
    }
}
