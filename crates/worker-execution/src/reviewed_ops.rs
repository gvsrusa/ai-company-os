//! Frozen shared format for Cowork 10b (duplicate cleanup) and 10c (Git index changes): the
//! private-worker *reviewed operation* and its *per-path receipt* (ADR-0226 addendum, ADR-0235).
//!
//! A reviewed operation is everything a person saw before confirming: the installation, the root
//! (handle + generation), a key (the batch or attempt), the exact paths with their reviewed
//! before-states and intended after-states, and any guard that must still hold at the moment of
//! effect. Its digest is computed identically by the API and the worker; the worker refuses an
//! instruction whose digest does not match the facts it carries. Each path then ends with exactly
//! one receipt whose `outcome` is `confirmed`, `refused` or `reconciliation`.
//!
//! This module is transport-agnostic: it fixes the canonical text, the receipt shape, the
//! survivor guard and the installation-side journal key. Delivery of a guarded instruction to a
//! worker is the integrator's dispatch.
use crate::folder_roots::{Root, components, directory, openat, sha};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::Read,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
};

/// The three outcomes every reviewed path ends with.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    /// The reviewed change is on disk (or in the index) exactly as reviewed.
    Confirmed,
    /// Nothing was changed for this path: a precondition no longer held.
    Refused,
    /// The outcome is not provable from the journal and the disk: a person inspects it.
    Reconciliation,
}

impl Outcome {
    /// The outcome of an ADR-0226 file-batch receipt status.
    pub fn of_batch_status(status: &str) -> Option<Self> {
        Some(match status {
            "applied" => Self::Confirmed,
            "untouched" | "changed_source" | "changed_destination" | "refused" => Self::Refused,
            "needs_inspection" => Self::Reconciliation,
            _ => return None,
        })
    }
}

/// One reviewed path: a reference (an operation id or a Git path id), the relative path, the
/// reviewed before-state and the intended after-state (`absent`, a `sha256:` digest, or for Git a
/// mode-qualified blob such as `100644 sha1:<hex>`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReviewedPath {
    pub reference: String,
    pub path: String,
    pub before: String,
    pub after: String,
}

/// The copy that must survive every removal of a duplicate group (10b). The worker rechecks it
/// before each removal: same regular file at the reviewed digest and size, at the reviewed root
/// generation, and never the same file (hard link) as the path being removed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SurvivorGuard {
    pub handle: String,
    pub generation: i32,
    pub path: String,
    pub digest: String,
    pub size_bytes: u64,
}

impl SurvivorGuard {
    fn line(&self) -> String {
        format!(
            "survivor {} {} {} {} {}\n",
            self.handle, self.generation, self.digest, self.size_bytes, self.path
        )
    }
}

/// The reviewed operation's canonical digest:
/// `aicos reviewed operation v1\n{kind}\n{installation}\n{handle}\n{generation}\n{key}\n`, then
/// the guard line (if any), then `path {reference} {before} {after} {path}` sorted by reference.
pub fn reviewed_digest(
    kind: &str,
    installation: &str,
    handle: &str,
    generation: i32,
    key: &str,
    guard: Option<&SurvivorGuard>,
    paths: &[ReviewedPath],
) -> String {
    let mut t = format!(
        "aicos reviewed operation v1\n{kind}\n{installation}\n{handle}\n{generation}\n{key}\n"
    );
    if let Some(g) = guard {
        t += &g.line();
    }
    let mut sorted: Vec<&ReviewedPath> = paths.iter().collect();
    sorted.sort_by(|a, b| a.reference.cmp(&b.reference));
    for p in sorted {
        t += &format!("path {} {} {} {}\n", p.reference, p.before, p.after, p.path);
    }
    sha(t.as_bytes())
}

/// The selection digest of a *guarded* file-batch publication. It differs from ADR-0226's v1
/// (`aicos file batch selection v1`) on purpose: a worker that does not know the guard
/// recomputes v1, finds a mismatch and changes nothing.
pub fn guarded_selection_digest(
    batch: &str,
    manifest: &str,
    guard: &SurvivorGuard,
    selection: &[(String, Option<String>)],
) -> String {
    let mut sorted: Vec<_> = selection.iter().collect();
    sorted.sort_by(|a, b| a.0.cmp(&b.0));
    let mut t = format!("aicos file batch selection v2\n{batch}\n{manifest}\n");
    t += &guard.line();
    for (id, confirmation) in sorted {
        t += &format!("{id} {}\n", confirmation.as_deref().unwrap_or("-"));
    }
    sha(t.as_bytes())
}

/// One per-path receipt of a reviewed operation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PathReceipt {
    pub reference: String,
    pub outcome: Outcome,
    /// The slice-specific status (ADR-0226 receipt status, or a Git status such as `staged`).
    pub status: String,
    /// What is there now, in the same notation as `ReviewedPath::after`.
    pub observed: Option<String>,
    pub reason: Option<String>,
}

/// The installation-side journal directory of one reviewed operation, keyed by its key (batch or
/// attempt id) and its reviewed digest, so a changed review never reuses an older journal.
pub fn journal_dir(state: &Path, area: &str, key: &str, digest: &str) -> Option<PathBuf> {
    let key = key.parse::<uuid::Uuid>().ok()?.hyphenated().to_string();
    let hex = digest.strip_prefix("sha256:")?;
    (hex.len() == 64 && hex.bytes().all(|b| b.is_ascii_hexdigit()))
        .then(|| state.join(area).join(key).join(hex))
}

/// Keep the guard a stage reviewed, beside that batch's journal.
pub fn keep_guard(dir: &Path, guard: &SurvivorGuard) -> std::io::Result<()> {
    crate::folder_batches::persist(
        &dir.join("survivor.json"),
        &serde_json::to_vec(guard).unwrap_or_default(),
    )
}

/// The guard kept at stage time; `None` when there is none (publication must then stop).
pub fn kept_guard(dir: &Path) -> Option<SurvivorGuard> {
    serde_json::from_slice(&fs::read(dir.join("survivor.json")).ok()?).ok()
}

/// The identity (device, inode) of the regular file at `rel`, without following links.
fn identity(root: &Root, rel: &str) -> std::io::Result<(fs::File, u64, u64)> {
    let parts = components(rel)
        .filter(|p| !p.is_empty())
        .ok_or_else(|| std::io::Error::from_raw_os_error(libc::EINVAL))?;
    let (name, dirs) = parts.split_last().unwrap_or((&"", &[]));
    let dir = directory(root, dirs)?;
    let file = fs::File::from(openat(
        &dir,
        name,
        libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK,
    )?);
    let meta = file.metadata()?;
    if !meta.file_type().is_file() {
        return Err(std::io::Error::from_raw_os_error(libc::EACCES));
    }
    Ok((file, meta.dev(), meta.ino()))
}

/// Recheck the survivor immediately before removing `target` (relative to `target_root`).
/// `Err` carries the ADR-0226 receipt status and a reason naming no host path.
pub fn check_survivor(
    roots: &[Root],
    guard: &SurvivorGuard,
    target_root: &Root,
    target: &str,
) -> Result<(), (&'static str, String)> {
    let refuse = |why: &str| Err(("refused", why.to_owned()));
    let Some(root) = roots
        .iter()
        .find(|r| r.handle == guard.handle && r.generation == guard.generation)
    else {
        return refuse("The copy to keep is in a folder this installation no longer serves.");
    };
    if root.handle == target_root.handle && guard.path == target {
        return refuse("The copy to keep cannot also be removed.");
    }
    let Ok((file, dev, ino)) = identity(root, &guard.path) else {
        return refuse("The copy to keep is missing or is no longer a regular file.");
    };
    if let Ok((_, tdev, tino)) = identity(target_root, target)
        && (tdev, tino) == (dev, ino)
    {
        return refuse("The path is another name of the copy to keep (a hard link).");
    }
    let mut bytes = Vec::new();
    if (&file)
        .take(guard.size_bytes + 1)
        .read_to_end(&mut bytes)
        .is_err()
        || bytes.len() as u64 != guard.size_bytes
        || sha(&bytes) != guard.digest
    {
        return refuse("The copy to keep changed since review; nothing was removed.");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn root(dir: &Path, handle: &str) -> Root {
        Root {
            handle: handle.into(),
            label: "r".into(),
            path: dir.to_path_buf(),
            generation: 1,
            write: true,
        }
    }

    const H1: &str = "11111111-1111-4111-8111-111111111111";
    const H2: &str = "22222222-2222-4222-8222-222222222222";

    fn guard(path: &str, bytes: &[u8]) -> SurvivorGuard {
        SurvivorGuard {
            handle: H1.into(),
            generation: 1,
            path: path.into(),
            digest: sha(bytes),
            size_bytes: bytes.len() as u64,
        }
    }

    #[test]
    fn outcomes_cover_every_batch_receipt_status() {
        for (s, o) in [
            ("applied", Outcome::Confirmed),
            ("untouched", Outcome::Refused),
            ("changed_source", Outcome::Refused),
            ("changed_destination", Outcome::Refused),
            ("refused", Outcome::Refused),
            ("needs_inspection", Outcome::Reconciliation),
        ] {
            assert_eq!(Outcome::of_batch_status(s), Some(o));
        }
        assert_eq!(Outcome::of_batch_status("pending"), None);
    }

    #[test]
    fn the_reviewed_digest_is_order_free_and_binds_every_fact() {
        let p = |r: &str, b: &str| ReviewedPath {
            reference: r.into(),
            path: format!("{r}.txt"),
            before: b.into(),
            after: "absent".into(),
        };
        let g = guard("keep.txt", b"x");
        let a = reviewed_digest(
            "k",
            "i",
            H1,
            1,
            "key",
            Some(&g),
            &[p("a", "x"), p("b", "y")],
        );
        let b = reviewed_digest(
            "k",
            "i",
            H1,
            1,
            "key",
            Some(&g),
            &[p("b", "y"), p("a", "x")],
        );
        assert_eq!(a, b);
        assert_ne!(
            a,
            reviewed_digest(
                "k",
                "i",
                H1,
                2,
                "key",
                Some(&g),
                &[p("a", "x"), p("b", "y")]
            )
        );
        assert_ne!(
            a,
            reviewed_digest("k", "i", H1, 1, "key", None, &[p("a", "x"), p("b", "y")])
        );
        assert_ne!(
            a,
            reviewed_digest(
                "k",
                "i",
                H1,
                1,
                "key",
                Some(&g),
                &[p("a", "z"), p("b", "y")]
            )
        );
        // Pinned text so the API and the worker can never drift apart silently.
        assert_eq!(
            reviewed_digest("k", "i", H1, 1, "key", None, &[]),
            sha(format!("aicos reviewed operation v1\nk\ni\n{H1}\n1\nkey\n").as_bytes())
        );
    }

    #[test]
    fn a_guarded_selection_never_equals_the_unguarded_one() {
        let sel = vec![("op".to_owned(), Some("a.txt".to_owned()))];
        let g = guard("keep.txt", b"x");
        let v2 = guarded_selection_digest("b", "m", &g, &sel);
        assert_ne!(v2, crate::folder_batches::selection_digest("b", "m", &sel));
        let mut other = g.clone();
        other.path = "elsewhere.txt".into();
        assert_ne!(v2, guarded_selection_digest("b", "m", &other, &sel));
    }

    #[test]
    fn journal_keys_reject_anything_but_a_uuid_and_a_digest() {
        let s = Path::new("/state");
        let d = format!("sha256:{}", "a".repeat(64));
        assert!(journal_dir(s, "x", H1, &d).is_some());
        assert!(journal_dir(s, "x", "../evil", &d).is_none());
        assert!(journal_dir(s, "x", H1, "sha256:../../").is_none());
        let kept = tempfile::tempdir().unwrap();
        assert_eq!(kept_guard(kept.path()), None);
        let g = guard("keep.txt", b"x");
        keep_guard(kept.path(), &g).unwrap();
        assert_eq!(kept_guard(kept.path()), Some(g));
    }

    #[test]
    fn the_survivor_must_hold_and_never_be_the_removed_file() {
        let one = tempfile::tempdir().unwrap();
        let two = tempfile::tempdir().unwrap();
        let roots = vec![root(one.path(), H1), root(two.path(), H2)];
        fs::write(one.path().join("keep.txt"), b"same").unwrap();
        fs::write(two.path().join("copy.txt"), b"same").unwrap();
        fs::hard_link(one.path().join("keep.txt"), one.path().join("alias.txt")).unwrap();
        let g = guard("keep.txt", b"same");
        assert_eq!(check_survivor(&roots, &g, &roots[1], "copy.txt"), Ok(()));
        let hard_link = check_survivor(&roots, &g, &roots[0], "alias.txt").unwrap_err();
        assert!(hard_link.1.contains("hard link"), "{hard_link:?}");
        assert!(check_survivor(&roots, &g, &roots[0], "keep.txt").is_err());
        // A changed survivor blocks the removal.
        fs::write(one.path().join("keep.txt"), b"diff").unwrap();
        assert!(check_survivor(&roots, &g, &roots[1], "copy.txt").is_err());
        // A survivor replaced by a link is refused, never followed.
        fs::remove_file(one.path().join("keep.txt")).unwrap();
        std::os::unix::fs::symlink(two.path().join("copy.txt"), one.path().join("keep.txt"))
            .unwrap();
        assert!(check_survivor(&roots, &g, &roots[1], "copy.txt").is_err());
        // A root at another generation is not the reviewed root.
        let mut stale = g.clone();
        stale.generation = 2;
        assert!(check_survivor(&roots, &stale, &roots[1], "copy.txt").is_err());
    }
}
