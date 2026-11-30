//! Read a catalog source file at a named branch or commit through its registered repository.
use super::{App, connections, github, local};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use regex::Regex;
use std::sync::LazyLock;

pub(super) const MAX_BYTES: usize = 1024 * 1024;
static SEGMENT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new("^[A-Za-z0-9_@+=,~][A-Za-z0-9._@+=,~-]{0,254}$").unwrap());
static REF: LazyLock<Regex> =
    LazyLock::new(|| Regex::new("^[A-Za-z0-9_][A-Za-z0-9._/-]{0,199}$").unwrap());

pub(in crate::resources) struct Blob {
    pub sha: String,
    pub content: Vec<u8>,
}
pub(in crate::resources) async fn read(
    app: &App,
    owner: &str,
    name: &str,
    path: &str,
    reference: &str,
    credential: Option<&str>,
) -> Result<Option<Blob>, String> {
    let length = path.encode_utf16().count();
    if !(1..=300).contains(&length) {
        return Err("invalid path: must be 1 to 300 characters".into());
    }
    for part in path.split('/') {
        if matches!(part, "" | "." | "..") {
            return Err("invalid path: must not contain empty, . or .. segments".into());
        }
        if !SEGMENT.is_match(part) {
            return Err("invalid path: segments may contain only letters, digits and . _ @ + = , ~ - (not leading . or -)".into());
        }
    }
    if !REF.is_match(reference) || reference.contains("..") {
        return Err("invalid ref".into());
    }
    let Some(token) = credential else {
        let root=app.local_git_root.as_deref().ok_or("Local git repositories are disabled on this deployment (ALLOW_LOCAL_GIT_REPOSITORIES, LOCAL_GIT_ROOT).")?;
        return local::file(root, owner, name, path, reference).await;
    };
    let client = app
        .provider_http
        .as_ref()
        .ok_or("GitHub is unavailable right now. Try again shortly.")?;
    let mut url = github::repository_url(owner, name).map_err(|e| e.message().to_owned())?;
    url.path_segments_mut()
        .map_err(|_| "invalid repository URL")?
        .pop_if_empty()
        .push("contents")
        .extend(path.split('/'));
    url.query_pairs_mut().append_pair("ref", reference);
    let file = match github::request(client, url, token).await {
        Ok(v) => v,
        Err(e) if e.status() == 404 => return Ok(None),
        Err(e) => return Err(connections::redact(e.message().to_owned(), token)),
    };
    let (Some(sha), Some(size)) = (file["sha"].as_str(), file["size"].as_u64()) else {
        return Ok(None);
    };
    if file["type"] != "file" {
        return Ok(None);
    }
    if size > MAX_BYTES as u64 {
        return Err("file exceeds 1 MB".into());
    }
    let encoded = file["content"]
        .as_str()
        .filter(|_| file["encoding"] == "base64")
        .ok_or("file content unavailable")?;
    let clean: String = encoded.chars().filter(|c| !c.is_whitespace()).collect();
    let content = STANDARD
        .decode(clean)
        .map_err(|_| "file content does not match its size")?;
    if content.len() as u64 != size {
        return Err("file content does not match its size".into());
    }
    Ok(Some(Blob {
        sha: sha.into(),
        content,
    }))
}
