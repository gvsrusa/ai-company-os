//! Cowork 10c (ADR-0235): review and change the index of one granted Git worktree. An inspection
//! (read-only) runs on the root's own installation (`git-index-v1`) and returns its worktrees,
//! HEAD, index checksum, changed paths and exact bounded diffs. A reviewed mutation stages,
//! unstages or discards exactly the selected paths of one worktree, bound to HEAD, the index
//! checksum and every working digest; the installation rechecks them under that worktree's own
//! index lock, journals its intent and reports one receipt per path.
mod attempts;
mod jobs;
use super::file_batches::{
    coded, grant_required, idempotency_key, installation_required, iso, ok_json, respond,
    string_field, unavailable, uuid_field, valid_path, write_back_available, wrong_installation,
};
use super::{Tx, input, scope, uuid_param};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    tenants::issue,
};
use axum::{
    Router,
    extract::Extension,
    http::{HeaderMap, StatusCode},
    routing::{get, post},
};
use serde_json::{Map, Value, json};
use sqlx::Row;

pub fn router() -> Router<App> {
    let job = "/v1/worker-pools/installations/{installation_id}/git-index-jobs";
    Router::new()
        .route(&format!("{job}/lease"), post(jobs::lease))
        .route(
            &format!("{job}/{{attempt_id}}/renew"),
            post(jobs::report).layer(Extension(jobs::Action::Renew)),
        )
        .route(
            &format!("{job}/{{attempt_id}}/result"),
            post(jobs::report).layer(Extension(jobs::Action::Complete)),
        )
        .route(
            &format!("{job}/{{attempt_id}}/fail"),
            post(jobs::report).layer(Extension(jobs::Action::Fail)),
        )
        .route(
            "/v1/projects/{project_id}/folder-grants/{root_handle}/git-inspections",
            post(attempts::inspect),
        )
        .route("/v1/git-index-attempts/{attempt_id}", get(attempts::get))
        .route(
            "/v1/git-index-attempts/{attempt_id}/mutation-preview",
            post(attempts::preview),
        )
        .route(
            "/v1/git-index-attempts/{attempt_id}/mutations",
            post(attempts::confirm),
        )
}

/// `absent`, a `sha256:` working digest, or a mode-qualified Git blob (ADR-0226 addendum).
pub(crate) fn valid_state(s: &str) -> bool {
    let hex = |t: &str, n: usize| {
        t.len() == n
            && t.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    };
    s == "absent"
        || s.strip_prefix("sha256:").is_some_and(|h| hex(h, 64))
        || s.split_once(" sha1:")
            .is_some_and(|(m, h)| matches!(m, "100644" | "100755" | "120000") && hex(h, 40))
}

/// The reviewed before and after of one path (identical to the worker's
/// `git_index::reviewed_path`): stage moves the index to the working bytes, unstage moves it back
/// to HEAD, discard moves the working file back to the index.
pub(crate) fn before_after<'a>(
    action: &str,
    head: &'a str,
    index: &'a str,
    working: &'a str,
) -> (&'a str, &'a str) {
    match action {
        "stage" => (index, working),
        "unstage" => (index, head),
        _ => (working, index),
    }
}

/// The reviewed-operation digest of a Git index change: kind `git-index-{action}`, key
/// `{worktreeId}:{head}:{indexChecksum}`; `paths` are `(reference, path, head, index, working)`.
pub(crate) fn change_digest(
    action: &str,
    installation: &str,
    handle: &str,
    generation: i32,
    worktree: &str,
    head: &str,
    checksum: &str,
    paths: &[(String, String, String, String, String)],
) -> String {
    let lines: Vec<(String, String, String, String)> = paths
        .iter()
        .map(|(r, p, h, i, w)| {
            let (b, a) = before_after(action, h, i, w);
            (r.clone(), b.to_owned(), a.to_owned(), p.clone())
        })
        .collect();
    super::file_batches::duplicates::reviewed_digest(
        &format!("git-index-{action}"),
        installation,
        handle,
        generation,
        &format!("{worktree}:{head}:{checksum}"),
        None,
        &lines,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn states_are_absent_digests_or_mode_qualified_blobs() {
        for ok in [
            "absent".to_owned(),
            format!("sha256:{}", "a".repeat(64)),
            format!("100755 sha1:{}", "0".repeat(40)),
        ] {
            assert!(valid_state(&ok), "{ok}");
        }
        for bad in ["", "sha256:AB", "160000 sha1:0000", "100644 sha1:xyz"] {
            assert!(!valid_state(bad), "{bad}");
        }
    }

    /// Pinned against `aicos_worker_execution::git_index::review_digest`: the API and the worker
    /// compute the same text, so a forged or stale instruction changes nothing.
    #[test]
    fn digest_binds_action_worktree_head_index_and_every_path() {
        let blob = format!("100644 sha1:{}", "1".repeat(40));
        let paths = vec![(
            "0001".to_owned(),
            "a.txt".to_owned(),
            blob.clone(),
            blob.clone(),
            format!("sha256:{}", "2".repeat(64)),
        )];
        let d = change_digest("stage", "inst", "h", 1, "w", "unborn", "absent", &paths);
        let text = format!(
            "aicos reviewed operation v1\ngit-index-stage\ninst\nh\n1\nw:unborn:absent\npath 0001 {blob} sha256:{} a.txt\n",
            "2".repeat(64)
        );
        assert_eq!(
            d,
            format!(
                "sha256:{}",
                hex::encode(ring::digest::digest(&ring::digest::SHA256, text.as_bytes()))
            )
        );
        assert_ne!(
            d,
            change_digest("discard", "inst", "h", 1, "w", "unborn", "absent", &paths)
        );
    }
}
