//! ADR-0233: the source-revision identity shared by derivatives (22b) and successor edits (22c).
//!
//! A source revision is one immutable set of bytes a reviewer saw: an artifact, or the one
//! run-file write (run, event sequence, path) that artifact holds, with the SHA-256 its evidence
//! recorded and the MIME type observed when it was read. It is only ever produced by
//! [`authorize`], which resolves a criterion selection through the 22a reader in the caller's
//! transaction: tenant membership, the task, the criterion position **and** text, the evidence
//! edge (admissible citation or receipt record), the artifact or run's own read rule and the
//! digest are all checked afresh. The criterion context travels with the identity so every later
//! read can be reauthorized the same way; nothing is ever looked up by digest alone.
use super::super::tasks::criterion_evidence::{Selection, project};
use super::*;

#[derive(Clone)]
#[cfg_attr(test, derive(Debug))]
pub(in crate::resources) struct SourceRevision {
    /// `artifact` or `run_file`.
    pub kind: &'static str,
    pub artifact: String,
    pub run: Option<String>,
    /// run_file only: the event sequence of the write and its path.
    pub seq: Option<i32>,
    pub path: Option<String>,
    /// The digest the evidence recorded, which the stored bytes were verified against.
    pub sha256: String,
    pub mime: String,
}

impl SourceRevision {
    pub(in crate::resources) fn dto(&self) -> Value {
        json!({"kind":self.kind,"artifactId":self.artifact,"runId":self.run,"seq":self.seq,
            "path":self.path,"sha256":self.sha256,"mime":self.mime})
    }
}

/// A selection resolved to its source, or the state that explains why there is none.
pub(in crate::resources) struct Sourced {
    /// The criterion context (`CriterionSourceContext`) the source was authorized under.
    pub context: Value,
    pub company: String,
    pub project: String,
    /// A recorded (receipt) citation: what is derived from it is pinned to the receipt.
    pub recorded: bool,
    pub source: Result<SourceRevision, (&'static str, Option<&'static str>)>,
}

/// Resolve and authorize the source of one criterion's evidence (see the module docs).
pub(in crate::resources) async fn authorize(
    ctx: &mut TenantScope,
    task: &str,
    sel: &Selection,
) -> Result<Sourced, Problem> {
    let (dto, _) = project(ctx, task, sel).await?;
    let (company, project): (String, String) = sqlx::query_as(
        "SELECT company_id::text,project_id::text FROM tasks WHERE id=$1::text::uuid AND tenant_id=$2::text::uuid",
    )
    .bind(task)
    .bind(&ctx.tenant)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    let context = json!({"taskId":task,"taskVersion":dto["taskVersion"],
        "currentTaskVersion":dto["currentTaskVersion"],"citation":dto["citation"],
        "transitionId":dto["transitionId"],"position":sel.position,"criterion":sel.criterion,
        "evidenceId":sel.evidence});
    let preview = &dto["preview"];
    let s = &dto["source"];
    let refusal = match preview["disposition"].as_str() {
        Some("none_recorded") => Some(("none_recorded", None)),
        Some("missing_bytes") => Some(("missing", None)),
        Some("stale_selection") => Some(("stale", None)),
        Some("digest_mismatch") => Some(("mismatched", None)),
        Some("access_lost") => Some(("denied", Some("access_lost"))),
        _ if s["kind"] == "external" => Some(("unsupported", Some("external_source"))),
        _ if !matches!(s["kind"].as_str(), Some("artifact" | "run_file")) => {
            Some(("missing", None))
        }
        _ => None,
    };
    let source = match refusal {
        Some(r) => Err(r),
        None => Ok(SourceRevision {
            kind: if s["kind"] == "run_file" {
                "run_file"
            } else {
                "artifact"
            },
            artifact: s["artifactId"]
                .as_str()
                .ok_or(Problem::Internal)?
                .to_owned(),
            run: s["runId"].as_str().map(str::to_owned),
            seq: s["seq"].as_i64().map(|n| n as i32),
            path: s["path"].as_str().map(str::to_owned),
            sha256: preview["observedSha256"]
                .as_str()
                .ok_or(Problem::Internal)?
                .to_owned(),
            mime: preview["observedMime"]
                .as_str()
                .ok_or(Problem::Internal)?
                .to_owned(),
        }),
    };
    Ok(Sourced {
        context,
        company,
        project,
        recorded: dto["citation"] == "recorded",
        source,
    })
}

/// The source's bytes, read again and hashed again; `None` when they no longer match.
pub(in crate::resources) async fn read_bytes(
    ctx: &mut TenantScope,
    rev: &SourceRevision,
) -> Result<Option<Vec<u8>>, Problem> {
    let row: Option<Vec<u8>> = sqlx::query_scalar(
        "SELECT bytes FROM artifacts WHERE id=$1::text::uuid AND tenant_id=$2::text::uuid",
    )
    .bind(&rev.artifact)
    .bind(&ctx.tenant)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    Ok(row.filter(|b| digest(b) == rev.sha256))
}

pub(in crate::resources) fn digest(bytes: &[u8]) -> String {
    format!(
        "sha256:{}",
        hex::encode(ring::digest::digest(&ring::digest::SHA256, bytes))
    )
}
