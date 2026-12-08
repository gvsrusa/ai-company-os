//! The authorized source of a file return (ADR-0232 addendum).
//!
//! A returnable source is one immutable artifact of the binding's company that is either a
//! company-level artifact or one a run of the binding's own project produced, is not a data export,
//! is a PNG image, plain text or CSV, and whose stored bytes still match the recorded digest. It
//! is read under RLS as the person the query runs as: the reviewer at preview and confirmation, and
//! the bound person at preview, confirmation and immediately before sending. Nothing is looked up
//! by digest alone.
use super::Tx;
use crate::http::Problem;
use serde_json::{Value, json};
use sqlx::Row;

/// MIME types that may be returned, and how: a PNG is sent as an image, text and CSV as documents.
pub(super) const MIMES: [&str; 3] = [
    "image/png",
    "text/plain; charset=utf-8",
    "text/csv; charset=utf-8",
];

/// Most candidates one listing returns (newest first).
pub(super) const CANDIDATES: i64 = 50;

#[derive(Clone, PartialEq)]
#[cfg_attr(test, derive(Debug))]
pub(super) struct Source {
    pub artifact: String,
    pub sha256: String,
    pub mime: String,
    pub size: i32,
    pub run: Option<String>,
    pub created_at: String,
}

impl Source {
    pub(super) fn image(&self) -> bool {
        self.mime == "image/png"
    }
    pub(super) fn file_kind(&self) -> &'static str {
        if self.image() { "image" } else { "document" }
    }
    /// A plain file name for the provider: the artifact's short id and an extension.
    pub(super) fn file_name(&self) -> String {
        file_name(&self.artifact, &self.mime)
    }
    pub(super) fn dto(&self) -> Value {
        json!({
            "kind": "artifact",
            "artifactId": self.artifact,
            "sha256": self.sha256,
            "mime": self.mime,
            "sizeBytes": self.size,
            "fileKind": self.file_kind(),
            "fileName": self.file_name(),
            "runId": self.run,
            "createdAt": self.created_at,
        })
    }
}

pub(super) fn file_name(artifact: &str, mime: &str) -> String {
    let ext = match mime {
        "image/png" => "png",
        "text/csv; charset=utf-8" => "csv",
        _ => "txt",
    };
    let short: String = artifact.chars().filter(|c| *c != '-').take(12).collect();
    format!("artifact-{short}.{ext}")
}

macro_rules! rule_sql {
    () => {
        concat!(
    r#"SELECT a.id::text AS id, a.sha256, a.content_type, a.size_bytes, a.run_id::text AS run_id, "#,
    "to_char(a.created_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')",
    r#" AS created_at
  FROM artifacts a
  LEFT JOIN agent_runs r ON r.tenant_id=a.tenant_id AND r.id=a.run_id
 WHERE a.company_id=$1::text::uuid AND a.kind <> 'data_export' AND a.size_bytes > 0
   AND a.content_type = ANY($3::text[])
   AND (a.run_id IS NULL OR r.project_id=$2::text::uuid)
   AND EXISTS (SELECT 1 FROM projects p WHERE p.id=$2::text::uuid AND p.company_id=a.company_id
                 AND p.status <> 'archived')"#
        )
    };
}

fn row_source(r: &sqlx::postgres::PgRow) -> Result<Source, Problem> {
    Ok(Source {
        artifact: r.try_get("id")?,
        sha256: r.try_get("sha256")?,
        mime: r.try_get("content_type")?,
        size: r.try_get("size_bytes")?,
        run: r.try_get("run_id")?,
        created_at: r.try_get("created_at")?,
    })
}

/// Returnable artifacts the current person may disclose to this binding's chat.
pub(super) async fn candidates(
    tx: &mut Tx,
    company: &str,
    project: &str,
) -> Result<Vec<Source>, Problem> {
    let rows = sqlx::query(concat!(
        rule_sql!(),
        " ORDER BY a.created_at DESC, a.id DESC LIMIT 50"
    ))
    .bind(company)
    .bind(project)
    .bind(&MIMES[..])
    .fetch_all(&mut **tx)
    .await?;
    rows.iter().map(row_source).collect()
}

/// One artifact, if the current person may disclose it to this binding's chat now.
pub(super) async fn authorized(
    tx: &mut Tx,
    company: &str,
    project: &str,
    artifact: &str,
) -> Result<Option<Source>, Problem> {
    let row = sqlx::query(concat!(rule_sql!(), " AND a.id=$4::text::uuid"))
        .bind(company)
        .bind(project)
        .bind(&MIMES[..])
        .bind(artifact)
        .fetch_optional(&mut **tx)
        .await?;
    row.as_ref().map(row_source).transpose()
}

/// The artifact's bytes, only when they still match the recorded digest.
pub(super) async fn intact_bytes(
    tx: &mut Tx,
    artifact: &str,
    sha256: &str,
) -> Result<Option<Vec<u8>>, Problem> {
    let bytes: Option<Vec<u8>> =
        sqlx::query_scalar("SELECT bytes FROM artifacts WHERE id=$1::text::uuid AND sha256=$2")
            .bind(artifact)
            .bind(sha256)
            .fetch_optional(&mut **tx)
            .await?;
    Ok(bytes.filter(|b| {
        format!(
            "sha256:{}",
            hex::encode(ring::digest::digest(&ring::digest::SHA256, b))
        ) == sha256
    }))
}

/// Whether the person may disclose company files to their own chat now: an active owner, admin
/// or member (the roles that may bind a chat).
pub(super) async fn person_eligible(tx: &mut Tx, tenant: &str) -> Result<bool, Problem> {
    let role: Option<String> = sqlx::query_scalar("SELECT auth.membership_role($1::text::uuid)")
        .bind(tenant)
        .fetch_one(&mut **tx)
        .await?;
    Ok(matches!(
        role.as_deref(),
        Some("owner" | "admin" | "member")
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_names_are_plain_and_typed() {
        let id = "0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b";
        assert_eq!(file_name(id, "image/png"), "artifact-0b9e6a3c1d2e.png");
        assert_eq!(
            file_name(id, "text/csv; charset=utf-8"),
            "artifact-0b9e6a3c1d2e.csv"
        );
        assert_eq!(
            file_name(id, "text/plain; charset=utf-8"),
            "artifact-0b9e6a3c1d2e.txt"
        );
    }

    #[test]
    fn png_is_an_image_and_text_a_document() {
        let s = Source {
            artifact: "a".into(),
            sha256: "s".into(),
            mime: "image/png".into(),
            size: 1,
            run: None,
            created_at: "t".into(),
        };
        assert_eq!(s.file_kind(), "image");
        let doc = Source {
            mime: "text/plain; charset=utf-8".into(),
            ..s
        };
        assert_eq!(doc.file_kind(), "document");
        assert!(!MIMES.contains(&"text/html; charset=utf-8"));
    }
}
