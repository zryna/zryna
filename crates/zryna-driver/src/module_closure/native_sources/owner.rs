use std::cell::RefCell;

use sha2::{Digest as _, Sha256};
use zryna_source::{NormalizedSourcePath, SourceMap};

use crate::{
    AuthenticatedPackageSources,
    module_closure::{ModuleClosureError, invariant_rejection, rejected},
    package_resolution::CapturedProject,
    workspace_source::{StableSource, WorkspaceSourceSession},
};

use super::graph;

pub(super) enum SourceOwner<'root> {
    Workspace {
        session: RefCell<WorkspaceSourceSession<'root>>,
        overlays: Option<&'root SourceMap>,
    },
    Package {
        capture: Box<CapturedProject>,
        sources: AuthenticatedPackageSources,
        lock_sha256: String,
    },
}

impl SourceOwner<'_> {
    pub(super) fn read(
        &self,
        path: &NormalizedSourcePath,
    ) -> Result<StableSource, ModuleClosureError> {
        match self {
            Self::Workspace { session, overlays } => {
                if let Some(source) =
                    overlays.and_then(|map| map.file_id(path).and_then(|id| map.source(id)))
                {
                    let text = source.text();
                    return Ok(StableSource {
                        text: text.to_owned(),
                        sha256: Sha256::digest(text.as_bytes()).into(),
                    });
                }
                session
                    .try_borrow_mut()
                    .map_err(|_| invariant_rejection())?
                    .read_source(path)
                    .map_err(rejected)
            }
            Self::Package { sources, .. } => {
                let file =
                    sources.files().iter().find(|file| file.path() == path.as_str()).ok_or_else(
                        || {
                            graph::failure(
                                "ZRYNA-P4004",
                                "source is absent from the admitted package inventory",
                            )
                        },
                    )?;
                let sha256: [u8; 32] = Sha256::digest(file.bytes()).into();
                if format!("{:x}", Sha256::digest(file.bytes())) != file.sha256() {
                    return Err(graph::failure(
                        "ZRYNA-P4004",
                        "admitted package source hash differs",
                    ));
                }
                let text = String::from_utf8(file.bytes().to_vec())
                    .map_err(|_| graph::failure("ZRYNA-D3003", "source is not valid UTF-8"))?;
                Ok(StableSource { text, sha256 })
            }
        }
    }

    pub(super) fn revalidate(&self) -> Result<(), ModuleClosureError> {
        match self {
            Self::Workspace { session, .. } => session
                .try_borrow_mut()
                .map_err(|_| invariant_rejection())?
                .revalidate_all()
                .map_err(rejected),
            Self::Package { capture, .. } => capture.revalidate().map_err(|error| {
                graph::failure(error.code(), "retained package capability changed")
            }),
        }
    }
}
