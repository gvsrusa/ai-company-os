//! Cowork 10b (ADR-0226 addendum): find identical files under a project's granted roots and
//! remove duplicates only against a surviving copy. A scan is hashed on each root's own
//! installation (`dedup-guard-v1`); a reviewed cleanup stages one guarded slice-10 delete batch
//! per destination root, each carrying an immutable survivor guard the worker rechecks before
//! every removal, including retries and direct batch publication.
mod jobs;
mod scans;
use super::*;
use axum::routing::{get, post};

pub fn router() -> Router<App> {
    let job = "/v1/worker-pools/installations/{installation_id}/file-duplicate-jobs";
    Router::new()
        .route(&format!("{job}/lease"), post(jobs::lease))
        .route(
            &format!("{job}/{{scan_id}}/renew"),
            post(jobs::report).layer(Extension(jobs::Action::Renew)),
        )
        .route(
            &format!("{job}/{{scan_id}}/result"),
            post(jobs::report).layer(Extension(jobs::Action::Complete)),
        )
        .route(
            &format!("{job}/{{scan_id}}/fail"),
            post(jobs::report).layer(Extension(jobs::Action::Fail)),
        )
        .route(
            "/v1/projects/{project_id}/file-duplicate-scans",
            post(scans::create),
        )
        .route("/v1/file-duplicate-scans/{scan_id}", get(scans::get))
        .route(
            "/v1/file-duplicate-scans/{scan_id}/cleanup-preview",
            post(scans::preview),
        )
        .route(
            "/v1/file-duplicate-scans/{scan_id}/cleanups",
            post(scans::confirm),
        )
}

fn sha(text: &str) -> String {
    format!(
        "sha256:{}",
        hex::encode(ring::digest::digest(&ring::digest::SHA256, text.as_bytes()))
    )
}

/// The survivor a duplicate cleanup keeps (`reviewed_ops::SurvivorGuard` on the worker).
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Guard {
    pub handle: String,
    pub generation: i32,
    pub path: String,
    pub digest: String,
    pub size: i64,
}

impl Guard {
    fn line(&self) -> String {
        format!(
            "survivor {} {} {} {} {}\n",
            self.handle, self.generation, self.digest, self.size, self.path
        )
    }
}

/// The ADR-0226 addendum reviewed-operation digest (identical to the worker's
/// `reviewed_ops::reviewed_digest`); `paths` are `(reference, before, after, path)`.
pub(crate) fn reviewed_digest(
    kind: &str,
    installation: &str,
    handle: &str,
    generation: i32,
    key: &str,
    guard: Option<&Guard>,
    paths: &[(String, String, String, String)],
) -> String {
    let mut t = format!(
        "aicos reviewed operation v1\n{kind}\n{installation}\n{handle}\n{generation}\n{key}\n"
    );
    if let Some(g) = guard {
        t += &g.line();
    }
    let mut sorted: Vec<_> = paths.iter().collect();
    sorted.sort_by(|a, b| a.0.cmp(&b.0));
    for (reference, before, after, path) in sorted {
        t += &format!("path {reference} {before} {after} {path}\n");
    }
    sha(&t)
}

/// The selection digest of a guarded publication, `aicos file batch selection v2` (identical to
/// the worker's `reviewed_ops::guarded_selection_digest`). An older worker recomputes v1, finds
/// a mismatch and changes nothing.
pub(crate) fn guarded_selection_digest(
    batch: &str,
    manifest: &str,
    guard: &Guard,
    selection: &[(String, Option<String>)],
) -> String {
    let mut sorted: Vec<_> = selection.iter().collect();
    sorted.sort_by(|a, b| a.0.cmp(&b.0));
    let mut t = format!("aicos file batch selection v2\n{batch}\n{manifest}\n");
    t += &guard.line();
    for (id, confirmation) in sorted {
        t += &format!("{id} {}\n", confirmation.as_deref().unwrap_or("-"));
    }
    sha(&t)
}

/// The survivor guard of a batch, if it is a duplicate removal: the guard, the manifest it was
/// bound to when staged, and whether the batch's installation still reports `dedup-guard-v1`.
pub(crate) async fn batch_guard(
    tx: &mut Tx,
    batch: &str,
) -> Result<Option<(Guard, Option<String>, bool)>, Problem> {
    let row = sqlx::query(
        "SELECT f.handle::text, g.survivor_generation, g.survivor_path, g.survivor_digest,
                g.survivor_size, g.manifest_digest,
                coalesce((SELECT 'dedup-guard-v1' = ANY (c.capabilities)
                            FROM folder_installation_capabilities c
                           WHERE c.tenant_id = g.tenant_id AND c.installation_id = g.installation_id),
                         false) AS capable
           FROM file_batch_survivor_guards g
           JOIN folder_roots f ON f.tenant_id = g.tenant_id AND f.id = g.survivor_root_id
          WHERE g.batch_id = $1::text::uuid",
    )
    .bind(batch)
    .fetch_optional(&mut **tx)
    .await?;
    row.map(|r| {
        Ok((
            Guard {
                handle: r.try_get("handle")?,
                generation: r.try_get("survivor_generation")?,
                path: r.try_get("survivor_path")?,
                digest: r.try_get("survivor_digest")?,
                size: r.try_get("survivor_size")?,
            },
            r.try_get("manifest_digest")?,
            r.try_get("capable")?,
        ))
    })
    .transpose()
}

pub(crate) fn guard_unavailable() -> Problem {
    coded(
        "file_duplicate_guard_unavailable",
        "This batch removes duplicates and its installation no longer proves the survivor guard (dedup-guard-v1); nothing was published.",
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    const H: &str = "11111111-1111-4111-8111-111111111111";

    fn guard() -> Guard {
        Guard {
            handle: H.into(),
            generation: 1,
            path: "keep.txt".into(),
            digest: sha("x"),
            size: 1,
        }
    }

    /// Pinned against `aicos_worker_execution::reviewed_ops` (the same inputs give the same text):
    /// the API and the worker can never drift apart silently.
    #[test]
    fn digests_match_the_frozen_worker_format() {
        assert_eq!(
            reviewed_digest("k", "i", H, 1, "key", None, &[]),
            sha(&format!("aicos reviewed operation v1\nk\ni\n{H}\n1\nkey\n"))
        );
        let sel = vec![("op".to_owned(), Some("a.txt".to_owned()))];
        let g = guard();
        assert_eq!(
            guarded_selection_digest("b", "m", &g, &sel),
            sha(&format!(
                "aicos file batch selection v2\nb\nm\nsurvivor {H} 1 {} 1 keep.txt\nop a.txt\n",
                sha("x")
            ))
        );
        assert_ne!(
            guarded_selection_digest("b", "m", &g, &sel),
            super::super::batches::selection_digest("b", "m", &sel)
        );
        let p = |r: &str| {
            (
                r.to_owned(),
                sha("x"),
                "absent".to_owned(),
                format!("{r}.txt"),
            )
        };
        assert_eq!(
            reviewed_digest("k", "i", H, 1, "key", Some(&g), &[p("a"), p("b")]),
            reviewed_digest("k", "i", H, 1, "key", Some(&g), &[p("b"), p("a")])
        );
        assert_ne!(
            reviewed_digest("k", "i", H, 1, "key", Some(&g), &[p("a")]),
            reviewed_digest("k", "i", H, 1, "key", None, &[p("a")])
        );
    }
}
