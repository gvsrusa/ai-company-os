//! Confirmed successor save (ADR-0233, 22c).
//!
//! In one transaction: the destination write is authorized (`task.write` and the destination the
//! request names must be the criterion's task), the source is re-resolved and re-hashed through
//! the criterion selection, the idempotent save receipt is checked (a lost reply replays the same
//! revision; the same key with other bytes is refused), and the document head is compared with
//! If-Match and swapped while the successor bytes are inserted. A stale save changes nothing and
//! returns the current head so the person's draft can be compared with it.
use super::*;
use axum::extract::Request;

const KEY_PATTERN: &str = "Idempotency-Key must be 8-128 characters of [A-Za-z0-9._:-].";

/// The head revision named by `If-Match: "<n>"` (`"0"` is the source itself).
fn if_match(headers: &HeaderMap) -> Result<i32, Problem> {
    let raw = headers
        .get(header::IF_MATCH)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .trim();
    if raw.is_empty() {
        return Err(Problem::PreconditionRequired);
    }
    raw.strip_prefix('"')
        .and_then(|s| s.strip_suffix('"'))
        .filter(|s| {
            !s.is_empty()
                && s.len() <= 6
                && s.bytes().all(|c| c.is_ascii_digit())
                && (s == &"0" || !s.starts_with('0'))
        })
        .and_then(|s| s.parse().ok())
        .ok_or(Problem::PreconditionFailed(
            "If-Match must be the quoted head revision you edited, such as \"0\" for the source.",
            None,
        ))
}

fn idempotency_key(headers: &HeaderMap) -> Result<String, Problem> {
    let key = headers
        .get("idempotency-key")
        .map(|v| v.to_str().unwrap_or(""))
        .ok_or_else(|| {
            Problem::InvalidInput(
                "Idempotency-Key is required to save a successor revision.",
                json!([{"path":"Idempotency-Key","message":"required"}]),
            )
        })?;
    if !(8..=128).contains(&key.len())
        || !key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
    {
        return Err(Problem::InvalidInput(
            KEY_PATTERN,
            json!([{"path":"Idempotency-Key","message":"invalid format"}]),
        ));
    }
    Ok(key.to_owned())
}

struct Body {
    destination: String,
    source: String,
    content: String,
}

fn body(req: &Request) -> Result<Body, Problem> {
    let obj = super::super::input::object(req)?;
    let mut errors = vec![];
    let destination = match obj.get("destinationTaskId") {
        Some(Value::String(s)) if super::super::valid_dto_uuid(s) => s.clone(),
        _ => {
            errors.push(crate::tenants::issue("destinationTaskId", "Invalid UUID"));
            String::new()
        }
    };
    let source = match obj.get("sourceSha256") {
        Some(Value::String(s)) if super::super::input::content_digest(s) => s.clone(),
        _ => {
            errors.push(crate::tenants::issue(
                "sourceSha256",
                "Invalid string: must match pattern",
            ));
            String::new()
        }
    };
    let content = match obj.get("content") {
        Some(Value::String(s)) if s.len() > CONTENT_MAX => return Err(Problem::LargeBody),
        Some(Value::String(s)) if s.contains('\0') => {
            errors.push(crate::tenants::issue("content", "Text cannot contain NUL."));
            String::new()
        }
        Some(Value::String(s)) => s.clone(),
        _ => {
            errors.push(crate::tenants::issue(
                "content",
                "Invalid input: expected string",
            ));
            String::new()
        }
    };
    super::super::input::check_keys(
        obj,
        &["destinationTaskId", "sourceSha256", "content"],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(super::super::input::invalid(errors));
    }
    Ok(Body {
        destination,
        source,
        content,
    })
}

/// 412: someone saved since the head the person edited. Nothing was saved.
pub(in crate::resources) fn head_changed(id: &RequestId, head: Value, draft: String) -> Response {
    let n = head["revision"].as_i64().unwrap_or(0);
    let body = json!({"type":"urn:aicos:problem:artifact_edit_head_changed",
        "title":"Precondition Failed","status":412,"code":"artifact_edit_head_changed",
        "detail":format!("Revision {n} was saved since you opened this file. Nothing was saved; your edit is kept so you can compare it with revision {n} and decide."),
        "correlationId":id.0,"head":head,"draftSha256":draft});
    let mut res = (
        axum::http::StatusCode::PRECONDITION_FAILED,
        HEADERS,
        [(header::ETAG, format!("\"{n}\""))],
        Entity(body),
    )
        .into_response();
    res.headers_mut().insert(
        header::CONTENT_TYPE,
        axum::http::HeaderValue::from_static("application/problem+json; charset=utf-8"),
    );
    res
}

fn saved(document: &str, entry: Value, replayed: bool) -> Response {
    let n = entry["revision"].as_i64().unwrap_or(0);
    (
        axum::http::StatusCode::CREATED,
        HEADERS,
        [(header::ETAG, format!("\"{n}\""))],
        Entity(json!({"state":"saved","documentId":document,"revision":entry,"replayed":replayed})),
    )
        .into_response()
}

fn unavailable(state: &str, reason: Option<&str>) -> Problem {
    if reason == Some("denied") {
        return Problem::ForbiddenDetail(
            "You may no longer read this evidence's source, so nothing was saved.",
        );
    }
    let detail = match state {
        "stale" => {
            "The task moved to a newer version since you opened this file. Nothing was saved; reload the task."
        }
        "unsupported" => "This evidence is not editable text. Nothing was saved.",
        "oversized" => "This evidence is too large to edit here. Nothing was saved.",
        _ => "This evidence is no longer available for this criterion. Nothing was saved.",
    };
    Problem::CodedConflict("artifact_edit_unavailable", detail.into(), None)
}

pub(super) async fn save(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    RawQuery(raw): RawQuery,
    req: Request,
) -> Response {
    inner(&app, &id, key, raw, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn inner(
    app: &App,
    id: &RequestId,
    key: String,
    raw: Option<String>,
    req: Request,
) -> Result<Response, Problem> {
    // The destination write, authorized on its own: auditors and readers stop here.
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let task = uuid_param("taskId", &key)?;
    let sel = parse(raw.as_deref().unwrap_or(""), false)?;
    let expected = if_match(req.headers())?;
    let idem = idempotency_key(req.headers())?;
    let b = body(&req)?;
    if b.destination != task {
        return Err(Problem::CodedConflict(
            "artifact_edit_destination_mismatch",
            "A successor is saved only to the task whose criterion cites this evidence. Nothing was saved.".into(),
            Some(json!([{"path":"destinationTaskId","message":"Not the task of this criterion."}])),
        ));
    }
    // The source read, authorized again and its bytes re-hashed.
    let opened = locate(&mut ctx, &task, &sel).await?;
    let Some(e) = opened.editable else {
        let state = opened.dto["state"].as_str().unwrap_or("inaccessible");
        return Err(unavailable(state, opened.dto["reason"].as_str()));
    };
    if b.source != e.rev.sha256 {
        return Err(Problem::CodedConflict(
            "artifact_edit_unavailable",
            "This criterion's evidence is not the source revision you opened. Nothing was saved; reload the task.".into(),
            Some(json!([{"path":"sourceSha256","message":"Not the source revision of this selection."}])),
        ));
    }
    let scope = (
        opened.sourced.company.clone(),
        opened.sourced.project.clone(),
    );
    match commit(&mut ctx, &task, e, &scope, expected, &idem, &b.content).await? {
        Commit::Saved {
            document,
            entry,
            replayed,
        } => {
            ctx.tx.commit().await?;
            Ok(saved(&document, entry, replayed))
        }
        // Nothing is kept: a document created by this request is rolled back with it.
        Commit::HeadChanged { head, draft } => Ok(head_changed(id, head, draft)),
        Commit::Unchanged { head, .. } => Err(Problem::CodedConflict(
            "artifact_edit_unchanged",
            format!(
                "The text is the same as revision {}. Nothing was saved.",
                head["revision"]
            ),
            None,
        )),
    }
}

/// The outcome of submitting text as the successor of a checked head.
pub(in crate::resources) enum Commit {
    /// Saved now, or replayed from the same key and request (`replayed`).
    Saved {
        document: String,
        entry: Value,
        replayed: bool,
    },
    /// Someone saved since `expected`: nothing was written (the caller rolls back).
    HeadChanged { head: Value, draft: String },
    /// The text equals the head: nothing was written.
    Unchanged {
        document: Option<String>,
        head: Value,
    },
}

/// The 22c save path, shared with 22d restore: in the caller's transaction, take the per-caller key
/// lock, check the idempotent save receipt, create (or find) and lock the document of this
/// destination and source revision, compare its head with `expected` and insert the successor.
/// The caller has already authorized the destination write and resolved `e` through the criterion
/// selection; on `HeadChanged`/`Unchanged` it must not commit.
pub(in crate::resources) async fn commit(
    ctx: &mut TenantScope,
    task: &str,
    e: Editable,
    (company, project): &(String, String),
    expected: i32,
    idem: &str,
    text: &str,
) -> Result<Commit, Problem> {
    // One save per caller and key at a time: the receipt check and the insert agree.
    sqlx::query(
        "SELECT pg_advisory_xact_lock(hashtextextended('artifact_edit:' || $1 || ':' || $2, 0))",
    )
    .bind(&ctx.user)
    .bind(idem)
    .execute(&mut *ctx.tx)
    .await?;
    let content = digest(text.as_bytes());
    let request = digest(
        format!(
            "{task}\n{}:{}:{}:{}\n{expected}\n{content}",
            e.rev.kind,
            e.rev.artifact,
            e.rev.seq.unwrap_or(-1),
            e.rev.sha256
        )
        .as_bytes(),
    );
    // The save receipt: a lost reply replays; the same key with other bytes is refused.
    let receipt: Option<(String, String, i32)> = sqlx::query_as(
        "SELECT document_id::text,request_sha256,revision FROM artifact_edit_revisions
          WHERE tenant_id=$1::text::uuid AND author_id=$2::text::uuid AND idempotency_key=$3",
    )
    .bind(&ctx.tenant)
    .bind(&ctx.user)
    .bind(idem)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    if let Some((document, hash, n)) = receipt {
        if hash != request {
            return Err(Problem::KeyReuse);
        }
        let doc = Editable {
            document: Some(document.clone()),
            ..e
        };
        let (entry, _) = content_of(ctx, &doc, n).await?;
        return Ok(Commit::Saved {
            document,
            entry,
            replayed: true,
        });
    }
    sqlx::query(
        "INSERT INTO artifact_edit_documents
                (tenant_id,company_id,project_id,task_id,source_kind,artifact_id,run_id,event_seq,path,
                 source_sha256,source_mime,editable_kind,head_sha256,created_by)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6::text::uuid,
                 $7::text::uuid,$8,$9,$10,$11,$12,$10,$13::text::uuid)
         ON CONFLICT (tenant_id,task_id,source_kind,artifact_id,(coalesce(event_seq,-1)),source_sha256)
         DO NOTHING",
    )
    .bind(&ctx.tenant)
    .bind(company)
    .bind(project)
    .bind(task)
    .bind(e.rev.kind)
    .bind(&e.rev.artifact)
    .bind(&e.rev.run)
    .bind(e.rev.seq)
    .bind(&e.rev.path)
    .bind(&e.rev.sha256)
    .bind(&e.rev.mime)
    .bind(e.kind)
    .bind(&ctx.user)
    .execute(&mut *ctx.tx)
    .await?;
    // Compare-and-swap the head: concurrent saves of one document queue on this row.
    let (document, company, head, head_sha): (String, String, i32, String) = sqlx::query_as(
        "SELECT id::text,company_id::text,head_revision,head_sha256 FROM artifact_edit_documents
          WHERE tenant_id=$1::text::uuid AND task_id=$2::text::uuid AND source_kind=$3
            AND artifact_id=$4::text::uuid AND coalesce(event_seq,-1)=$5 AND source_sha256=$6
          FOR UPDATE",
    )
    .bind(&ctx.tenant)
    .bind(task)
    .bind(e.rev.kind)
    .bind(&e.rev.artifact)
    .bind(e.rev.seq.unwrap_or(-1))
    .bind(&e.rev.sha256)
    .fetch_one(&mut *ctx.tx)
    .await?;
    let e = Editable {
        document: Some(document.clone()),
        ..e
    };
    if head != expected {
        let (entry, _) = content_of(ctx, &e, head).await?;
        return Ok(Commit::HeadChanged {
            head: entry,
            draft: content,
        });
    }
    if content == head_sha {
        let (entry, _) = content_of(ctx, &e, head).await?;
        return Ok(Commit::Unchanged {
            document: (head > 0).then_some(document),
            head: entry,
        });
    }
    let next = head + 1;
    let row = sqlx::query(concat!(
        "INSERT INTO artifact_edit_revisions
                (tenant_id,company_id,document_id,revision,parent_revision,base_sha256,sha256,
                 size_bytes,bytes,author_id,idempotency_key,request_sha256)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6,$7,$8,$9,$10::text::uuid,$11,$12)
         RETURNING ",
        revision_columns!()
    ))
    .bind(&ctx.tenant)
    .bind(&company)
    .bind(&document)
    .bind(next)
    .bind(head)
    .bind(&head_sha)
    .bind(&content)
    .bind(text.len() as i32)
    .bind(text.as_bytes())
    .bind(&ctx.user)
    .bind(idem)
    .bind(&request)
    .fetch_one(&mut *ctx.tx)
    .await?;
    let entry = revision_entry(&row)?;
    sqlx::query(
        "UPDATE artifact_edit_documents SET head_revision=$3,head_sha256=$4,updated_at=now()
          WHERE tenant_id=$1::text::uuid AND id=$2::text::uuid AND head_revision=$5",
    )
    .bind(&ctx.tenant)
    .bind(&document)
    .bind(next)
    .bind(&content)
    .bind(head)
    .execute(&mut *ctx.tx)
    .await?;
    Ok(Commit::Saved {
        document,
        entry,
        replayed: false,
    })
}

async fn content_of(
    ctx: &mut TenantScope,
    e: &Editable,
    n: i32,
) -> Result<(Value, String), Problem> {
    super::content(ctx, e, i64::from(n)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn h(v: &str) -> HeaderMap {
        let mut m = HeaderMap::new();
        m.insert(header::IF_MATCH, v.parse().unwrap());
        m
    }

    #[test]
    fn if_match_names_a_head_revision() {
        assert_eq!(if_match(&h("\"0\"")).ok(), Some(0));
        assert_eq!(if_match(&h(" \"12\" ")).ok(), Some(12));
        assert!(matches!(
            if_match(&HeaderMap::new()),
            Err(Problem::PreconditionRequired)
        ));
        for bad in ["0", "\"01\"", "\"-1\"", "\"\"", "W/\"1\"", "\"1234567\""] {
            assert!(
                matches!(if_match(&h(bad)), Err(Problem::PreconditionFailed(..))),
                "{bad}"
            );
        }
    }

    #[test]
    fn idempotency_key_is_required_and_bounded() {
        assert!(idempotency_key(&HeaderMap::new()).is_err());
        let mut m = HeaderMap::new();
        m.insert("idempotency-key", "short".parse().unwrap());
        assert!(idempotency_key(&m).is_err());
        m.insert("idempotency-key", "save-0001:ok".parse().unwrap());
        assert_eq!(idempotency_key(&m).ok().as_deref(), Some("save-0001:ok"));
    }
}
