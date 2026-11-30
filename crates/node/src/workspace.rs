use aicos_workspace::{Edit, edit, revision};
use napi::{
    Error, Result,
    bindgen_prelude::{Buffer, Either, Null},
};
use napi_derive::napi;

#[napi]
pub fn workspace_revision(bytes: Buffer) -> String {
    revision(&bytes)
}

#[napi(object)]
pub struct WorkspaceEdit {
    pub revision: String,
    pub old_text: String,
    pub new_text: String,
    pub start: Either<f64, Null>,
}

#[napi(object)]
pub struct WorkspaceEditResult {
    pub content: String,
    pub bytes: u32,
    pub sha256: String,
    pub revision: String,
    pub start: u32,
    pub removed_bytes: u32,
    pub inserted_bytes: u32,
}

#[napi]
pub fn edit_workspace_text(
    bytes: Buffer,
    input: WorkspaceEdit,
    max_bytes: f64,
    max_serialized_bytes: Option<f64>,
) -> Result<WorkspaceEditResult> {
    let e = edit(
        &bytes,
        Edit {
            revision: &input.revision,
            old_text: &input.old_text,
            new_text: &input.new_text,
            start: match input.start {
                Either::A(value) => Some(value),
                Either::B(_) => None,
            },
        },
        max_bytes,
        max_serialized_bytes,
    )
    .map_err(Error::from_reason)?;
    Ok(WorkspaceEditResult {
        bytes: e.content.len() as u32,
        content: e.content,
        sha256: e.sha256,
        revision: e.revision,
        start: e.start as u32,
        removed_bytes: e.removed as u32,
        inserted_bytes: e.inserted as u32,
    })
}

use aicos_workspace::file::{FileRevision, Operation, file_revision};
use napi::{Env, Task, bindgen_prelude::AsyncTask};
use std::path::PathBuf;
pub struct FileRevisionTask {
    root: PathBuf,
    relative: PathBuf,
    label: String,
    operation: Operation,
}

#[napi(object)]
pub struct FileRevisionResult {
    pub revision: Option<String>,
    pub refusal: Option<String>,
}
impl Task for FileRevisionTask {
    type Output = FileRevision;
    type JsValue = FileRevisionResult;
    fn compute(&mut self) -> Result<Self::Output> {
        file_revision(&self.root, &self.relative, &self.label, self.operation)
            .map_err(|e| Error::from_reason(e.to_string()))
    }
    fn resolve(&mut self, _: Env, value: FileRevision) -> Result<FileRevisionResult> {
        let (revision, refusal) = match value {
            FileRevision::Missing => (None, None),
            FileRevision::Digest(s) => (Some(s), None),
            FileRevision::Refused(s) => (None, Some(s)),
        };
        Ok(FileRevisionResult { revision, refusal })
    }
}
#[napi]
pub fn workspace_file_revision(
    root: String,
    relative: String,
    label: String,
    deleting: bool,
) -> AsyncTask<FileRevisionTask> {
    AsyncTask::new(FileRevisionTask {
        root: root.into(),
        relative: relative.into(),
        label,
        operation: if deleting {
            Operation::Delete
        } else {
            Operation::Write
        },
    })
}
