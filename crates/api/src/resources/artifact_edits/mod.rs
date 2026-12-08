//! Cowork 22c (ADR-0233): edit text, code, Markdown and HTML evidence as successor revisions.
//!
//! The source is 22b's [`SourceRevision`], issued only by [`authorize`] for a criterion selection
//! (live task version or receipt transition, criterion position and text, evidence ID) and
//! re-resolved on every request. It is revision 0 of an edit document and is never copied or
//! changed. The editing destination is the criterion's task: the document is keyed by that task
//! and the exact source revision, so the same file name from two revisions is two documents.
//! Reading the source (`project.read` plus the artifact/run rules the 22a reader applies) and
//! writing the destination (`task.write`) are authorized independently; a reader who may not
//! write sees the document read-only. Every revision's bytes are re-hashed before they are served.
//! Saving ([`save`]) never publishes, cites, accepts or changes the reviewed bytes.
mod save;
pub(super) use save::{Commit, commit, head_changed};

use super::artifact_derivatives::{
    inert,
    source::{SourceRevision, Sourced, authorize, digest, read_bytes},
};
use super::tasks::criterion_evidence::{Selection, parse};
use super::*;
use axum::routing::{get, post};

/// Most UTF-8 bytes of an editable source and of one saved revision.
pub(super) const CONTENT_MAX: usize = 262_144;
/// Most saved revisions listed (newest first); the source is always listed after them.
const HISTORY_MAX: i64 = 100;
/// Highest revision number a path or query may name.
const REVISION_MAX: i64 = 100_000;

pub fn router() -> axum::Router<App> {
    axum::Router::new()
        .route("/v1/tasks/{task_id}/artifact-edits", get(open))
        .route(
            "/v1/tasks/{task_id}/artifact-edits/revisions",
            post(save::save),
        )
        .route(
            "/v1/tasks/{task_id}/artifact-edits/revisions/{revision}",
            get(revision),
        )
        .route("/v1/tasks/{task_id}/artifact-edits/compare", get(compare))
}

/// File text is untrusted: never cached, never rendered by a browser that is sent it directly.
const HEADERS: [(header::HeaderName, &str); 2] = [
    (header::CACHE_CONTROL, "no-store"),
    (
        header::CONTENT_SECURITY_POLICY,
        "default-src 'none'; sandbox",
    ),
];

/// The editable kind of a source, or the state (and reason) that explains why it is not editable.
fn classify(
    rev: &SourceRevision,
    bytes: &[u8],
) -> Result<&'static str, (&'static str, Option<&'static str>)> {
    let ext = inert::extension(rev.path.as_deref());
    let ext = ext.as_deref();
    let unsupported = Err(("unsupported", Some("not_text")));
    if ext.is_some_and(|e| inert::NOT_QUALIFIED.iter().any(|(x, _)| *x == e) || e == "png") {
        return unsupported;
    }
    let kind = match rev.mime.as_str() {
        "text/html; charset=utf-8" if ext.is_none_or(|e| matches!(e, "html" | "htm")) => "html",
        "text/csv; charset=utf-8" => "text",
        "text/plain; charset=utf-8" => match ext {
            Some("md" | "markdown") => "markdown",
            Some("html" | "htm") => "html",
            Some("diff" | "patch") => "code",
            Some(e) if inert::CODE.contains(&e) => "code",
            _ => "text",
        },
        _ => return unsupported,
    };
    if bytes.len() > CONTENT_MAX {
        return Err(("oversized", None));
    }
    match std::str::from_utf8(bytes) {
        Ok(text) if !text.contains('\0') => Ok(kind),
        _ => unsupported,
    }
}

/// The source as revision 0 of its document.
fn source_entry(rev: &SourceRevision, size: usize) -> Value {
    json!({"revision":0,"kind":"source","parentRevision":null,"baseSha256":null,
        "sha256":rev.sha256,"bytes":size,"authorId":null,"savedAt":null})
}

/// The columns [`revision_entry`] reads, in order.
macro_rules! revision_columns {
    () => {
        "revision,parent_revision,base_sha256,sha256,size_bytes,author_id::text,
         to_char(saved_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')"
    };
}
pub(super) use revision_columns;

pub(super) fn revision_entry(r: &sqlx::postgres::PgRow) -> Result<Value, sqlx::Error> {
    Ok(json!({"revision":r.try_get::<i32,_>(0)?,"kind":"successor",
        "parentRevision":r.try_get::<i32,_>(1)?,"baseSha256":r.try_get::<String,_>(2)?,
        "sha256":r.try_get::<String,_>(3)?,"bytes":r.try_get::<i32,_>(4)?,
        "authorId":r.try_get::<String,_>(5)?,"savedAt":r.try_get::<String,_>(6)?}))
}

/// A selection opened for editing: the projection plus what later reads and saves need.
pub(super) struct Opened {
    pub dto: Value,
    pub sourced: Sourced,
    /// Present when the source is editable text the caller may read.
    pub editable: Option<Editable>,
}

pub(super) struct Editable {
    pub rev: SourceRevision,
    pub kind: &'static str,
    pub text: String,
    /// The document of this destination and source revision, once a successor was saved.
    pub document: Option<String>,
}

/// Resolve and authorize the selection's source and describe its edit document.
pub(super) async fn locate(
    ctx: &mut TenantScope,
    task: &str,
    sel: &Selection,
) -> Result<Opened, Problem> {
    let s = authorize(ctx, task, sel).await?;
    let mut dto = json!({"state":"inaccessible","reason":null,"context":s.context,"source":null,
        "editableKind":null,"name":null,"destination":{"taskId":task,"projectId":s.project},
        "documentId":null,"head":null,"revisions":[],"canSave":false});
    let refuse = |mut dto: Value, state: &str, reason: Option<&str>, s: Sourced| {
        dto["state"] = json!(state);
        dto["reason"] = json!(reason);
        Ok(Opened {
            dto,
            sourced: s,
            editable: None,
        })
    };
    let rev = match &s.source {
        Err(("stale", _)) => return refuse(dto, "stale", None, s),
        Err(("unsupported", reason)) => return refuse(dto, "unsupported", *reason, s),
        Err((state, _)) => {
            let state = *state;
            return refuse(dto, "inaccessible", Some(state), s);
        }
        Ok(rev) => rev.clone(),
    };
    dto["source"] = rev.dto();
    dto["name"] = json!(rev.path);
    // Read the bytes again and hash them again: the edit starts from the reviewed bytes only.
    let Some(bytes) = read_bytes(ctx, &rev).await? else {
        return refuse(dto, "inaccessible", Some("mismatched"), s);
    };
    let kind = match classify(&rev, &bytes) {
        Ok(kind) => kind,
        Err((state, reason)) => return refuse(dto, state, reason, s),
    };
    dto["editableKind"] = json!(kind);
    let document: Option<String> = sqlx::query_scalar(
        "SELECT id::text FROM artifact_edit_documents
          WHERE tenant_id=$1::text::uuid AND task_id=$2::text::uuid AND source_kind=$3
            AND artifact_id=$4::text::uuid AND coalesce(event_seq,-1)=$5 AND source_sha256=$6",
    )
    .bind(&ctx.tenant)
    .bind(task)
    .bind(rev.kind)
    .bind(&rev.artifact)
    .bind(rev.seq.unwrap_or(-1))
    .bind(&rev.sha256)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    let mut revisions = match &document {
        None => vec![],
        Some(doc) => sqlx::query(concat!(
            "SELECT ",
            revision_columns!(),
            " FROM artifact_edit_revisions
              WHERE tenant_id=$1::text::uuid AND document_id=$2::text::uuid
              ORDER BY revision DESC LIMIT $3"
        ))
        .bind(&ctx.tenant)
        .bind(doc)
        .bind(HISTORY_MAX)
        .fetch_all(&mut *ctx.tx)
        .await?
        .iter()
        .map(revision_entry)
        .collect::<Result<Vec<_>, _>>()?,
    };
    revisions.push(source_entry(&rev, bytes.len()));
    let can = aicos_authz::can(&ctx.role, "task.write");
    dto["state"] = json!(if can { "editable" } else { "read_only" });
    dto["reason"] = json!((!can).then_some("destination_read_only"));
    dto["canSave"] = json!(can);
    dto["documentId"] = json!(document);
    dto["head"] = revisions[0].clone();
    dto["revisions"] = json!(revisions);
    let text = String::from_utf8(bytes).map_err(|_| Problem::Internal)?;
    Ok(Opened {
        dto,
        sourced: s,
        editable: Some(Editable {
            rev,
            kind,
            text,
            document,
        }),
    })
}

/// Revision `n` of an opened document (0 is the source), its bytes re-hashed against its digest.
pub(super) async fn content(
    ctx: &mut TenantScope,
    e: &Editable,
    n: i64,
) -> Result<(Value, String), Problem> {
    if n == 0 {
        return Ok((source_entry(&e.rev, e.text.len()), e.text.clone()));
    }
    let doc = e.document.as_deref().ok_or(Problem::Missing)?;
    let row = sqlx::query(concat!(
        "SELECT ",
        revision_columns!(),
        ",bytes FROM artifact_edit_revisions
          WHERE tenant_id=$1::text::uuid AND document_id=$2::text::uuid AND revision=$3"
    ))
    .bind(&ctx.tenant)
    .bind(doc)
    .bind(n as i32)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    let entry = revision_entry(&row)?;
    let bytes: Vec<u8> = row.try_get(7)?;
    if entry["sha256"].as_str() != Some(digest(&bytes).as_str()) {
        return Err(Problem::Missing);
    }
    let text = String::from_utf8(bytes).map_err(|_| Problem::Internal)?;
    Ok((entry, text))
}

/// Split the selection from the extra query fields a route takes.
fn split(raw: &str, extra: &[&str]) -> (String, serde_json::Map<String, Value>) {
    let mut selection = url::form_urlencoded::Serializer::new(String::new());
    let mut rest = String::new();
    let mut tail = url::form_urlencoded::Serializer::new(&mut rest);
    for (k, v) in url::form_urlencoded::parse(raw.as_bytes()) {
        if extra.contains(&k.as_ref()) {
            tail.append_pair(&k, &v);
        } else {
            selection.append_pair(&k, &v);
        }
    }
    tail.finish();
    (selection.finish(), super::query::fields(&rest))
}

fn revision_number(name: &str, raw: Option<&Value>, errors: &mut Vec<Value>) -> i64 {
    let Some(Value::String(s)) = raw else {
        errors.push(crate::tenants::issue(
            name,
            "Invalid input: expected number, received NaN",
        ));
        return 0;
    };
    match s.parse::<i64>() {
        Ok(n) if (0..=REVISION_MAX).contains(&n) && (n == 0 || !s.starts_with('0')) => n,
        _ => {
            errors.push(crate::tenants::issue(
                name,
                &format!("Expected a revision number from 0 to {REVISION_MAX}."),
            ));
            0
        }
    }
}

/// The opened document, or 404 when it has nothing the caller may read as editable text.
fn readable(opened: Opened) -> Result<Editable, Problem> {
    opened.editable.ok_or(Problem::MissingDetail(
        "This evidence cannot be opened for editing: it is not readable text, or not readable by you now.",
    ))
}

async fn open(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let key = uuid_param("taskId", &key)?;
        let sel = parse(raw.as_deref().unwrap_or(""), false)?;
        let opened = locate(&mut ctx, &key, &sel).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>((HEADERS, Entity(opened.dto)).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

async fn revision(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((key, n)): Path<(String, String)>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let key = uuid_param("taskId", &key)?;
        let mut errors = vec![];
        let n = revision_number("revision", Some(&json!(n)), &mut errors);
        if !errors.is_empty() {
            return Err(super::input::invalid(errors));
        }
        let sel = parse(raw.as_deref().unwrap_or(""), false)?;
        let e = readable(locate(&mut ctx, &key, &sel).await?)?;
        let (entry, text) = content(&mut ctx, &e, n).await?;
        ctx.tx.commit().await?;
        let dto =
            json!({"documentId":e.document,"editableKind":e.kind,"revision":entry,"text":text});
        Ok::<_, Problem>((HEADERS, Entity(dto)).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

async fn compare(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let key = uuid_param("taskId", &key)?;
        let (selection, extra) = split(raw.as_deref().unwrap_or(""), &["base", "head"]);
        let mut errors = vec![];
        let base = revision_number("base", extra.get("base"), &mut errors);
        let head = revision_number("head", extra.get("head"), &mut errors);
        let sel = parse(&selection, false);
        if let Err(Problem::InvalidInput(_, Value::Array(more))) = &sel {
            errors.extend(more.iter().cloned());
        }
        if !errors.is_empty() {
            return Err(super::input::invalid(errors));
        }
        let sel = sel?;
        let e = readable(locate(&mut ctx, &key, &sel).await?)?;
        let (a, a_text) = content(&mut ctx, &e, base).await?;
        let (b, b_text) = content(&mut ctx, &e, head).await?;
        ctx.tx.commit().await?;
        let identical = a["sha256"] == b["sha256"];
        let diff = if identical {
            Value::Null
        } else {
            tokio::task::spawn_blocking(move || {
                aicos_workspace::diff::line_diff(&a_text, &b_text, 400, 500, 1_000_000, 3)
            })
            .await
            .map_err(|_| Problem::Internal)?
        };
        let dto = json!({"base":a,"head":b,"identical":identical,"diff":diff});
        Ok::<_, Problem>((HEADERS, Entity(dto)).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rev(mime: &str, path: Option<&str>) -> SourceRevision {
        SourceRevision {
            kind: if path.is_some() {
                "run_file"
            } else {
                "artifact"
            },
            artifact: "a".into(),
            run: None,
            seq: path.map(|_| 1),
            path: path.map(str::to_owned),
            sha256: "sha256:x".into(),
            mime: mime.into(),
        }
    }
    const TEXT: &str = "text/plain; charset=utf-8";

    #[test]
    fn editable_kinds_by_type_and_name() {
        let k = |mime: &str, path: Option<&str>| classify(&rev(mime, path), b"x\n");
        assert_eq!(k(TEXT, Some("notes.txt")), Ok("text"));
        assert_eq!(k(TEXT, None), Ok("text"));
        assert_eq!(k(TEXT, Some("docs/report.md")), Ok("markdown"));
        assert_eq!(k(TEXT, Some("src/main.rs")), Ok("code"));
        assert_eq!(k(TEXT, Some("fix.patch")), Ok("code"));
        assert_eq!(k(TEXT, Some("site/index.html")), Ok("html"));
        assert_eq!(k("text/html; charset=utf-8", None), Ok("html"));
        assert_eq!(k("text/csv; charset=utf-8", None), Ok("text"));
        assert_eq!(
            k("text/html; charset=utf-8", Some("a.txt")),
            Err(("unsupported", Some("not_text")))
        );
        assert_eq!(k("image/png", None), Err(("unsupported", Some("not_text"))));
        assert_eq!(
            k(TEXT, Some("report.pdf")),
            Err(("unsupported", Some("not_text")))
        );
        assert_eq!(
            k(TEXT, Some("a.png")),
            Err(("unsupported", Some("not_text")))
        );
    }

    #[test]
    fn only_bounded_utf8_text_is_editable() {
        let r = rev(TEXT, Some("a.txt"));
        assert_eq!(
            classify(&r, b"a\0b"),
            Err(("unsupported", Some("not_text")))
        );
        assert_eq!(
            classify(&r, &[0xff, 0xfe]),
            Err(("unsupported", Some("not_text")))
        );
        assert_eq!(classify(&r, &vec![b'a'; CONTENT_MAX]), Ok("text"));
        assert_eq!(
            classify(&r, &vec![b'a'; CONTENT_MAX + 1]),
            Err(("oversized", None))
        );
    }

    #[test]
    fn extra_query_fields_are_split_from_the_selection() {
        let (sel, extra) = split(
            "position=0&criterion=a%20b&base=0&head=2",
            &["base", "head"],
        );
        assert_eq!(sel, "position=0&criterion=a+b");
        assert_eq!(extra.get("head"), Some(&json!("2")));
        let mut errors = vec![];
        assert_eq!(revision_number("head", extra.get("head"), &mut errors), 2);
        assert_eq!(revision_number("x", Some(&json!("01")), &mut errors), 0);
        assert_eq!(revision_number("x", Some(&json!("-1")), &mut errors), 0);
        assert_eq!(revision_number("x", None, &mut errors), 0);
        assert_eq!(errors.len(), 3);
    }
}
