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
pub struct RevisionEntry {
    pub path: String,
    pub value: Either<String, Null>,
}
#[napi]
pub fn workspace_tree_revision(base: String, files: Vec<RevisionEntry>, contents: bool) -> String {
    let digests: Vec<_> = files
        .iter()
        .map(|f| match &f.value {
            Either::A(s) if contents => Some(std::borrow::Cow::Owned(revision(s.as_bytes()))),
            Either::A(s) => Some(std::borrow::Cow::Borrowed(s.as_str())),
            Either::B(_) => None,
        })
        .collect();
    let paths = files
        .iter()
        .zip(&digests)
        .map(|(f, d)| (f.path.as_str(), d.as_deref()))
        .collect();
    aicos_workspace::tree_revision(&base, paths)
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

#[napi]
pub fn workspace_line_diff(
    before: String,
    after: String,
    max_lines: u32,
    max_chars: u32,
    max_work: u32,
    context: u32,
) -> String {
    aicos_workspace::diff::line_diff(
        &before,
        &after,
        max_lines as usize,
        max_chars as usize,
        max_work as usize,
        context as usize,
    )
    .to_string()
}

pub struct ArchiveTask {
    bytes: Vec<u8>,
    destination: Option<PathBuf>,
    mask: u32,
}

impl Task for ArchiveTask {
    type Output = Option<String>;
    type JsValue = Option<String>;

    fn compute(&mut self) -> Result<Self::Output> {
        let result = match &self.destination {
            Some(path) => {
                aicos_workspace::archive::extract(&self.bytes, path, self.mask).map(|_| ())
            }
            None => aicos_workspace::archive::validate(&self.bytes),
        };
        match result {
            Ok(()) => Ok(None),
            Err(aicos_workspace::archive::ArchiveError::Io(e)) => {
                Err(Error::from_reason(format!("tar failed: {e}")))
            }
            // ADR-0204: limits, links, special files and interruptions are refusals.
            Err(refusal) => Ok(Some(refusal.message())),
        }
    }

    fn resolve(&mut self, _: Env, result: Self::Output) -> Result<Self::JsValue> {
        Ok(result)
    }
}

#[napi]
pub fn workspace_archive(
    bytes: Buffer,
    destination: Option<String>,
    mask: u32,
) -> AsyncTask<ArchiveTask> {
    // Own one immutable snapshot before returning to JavaScript. The preflight and the
    // unpacker must see exactly the same archive even if the caller reuses its buffer.
    AsyncTask::new(ArchiveTask {
        bytes: bytes.to_vec(),
        destination: destination.map(PathBuf::from),
        mask,
    })
}
