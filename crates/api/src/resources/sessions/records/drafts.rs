//! The caller's recoverable draft for one session, and deleting a session.
use super::*;
use crate::http::Entity;
use crate::resources::write;

/// The caller's draft for session `id`, its references resolved under the caller's access, or
/// null.
static DRAFT: LazyLock<String> = LazyLock::new(|| {
    format!(
        "SELECT json_build_object('body',d.body,'clientMessageId',d.client_message_id,
            'baseRevision',d.base_revision,'revision',d.revision,'updatedAt',{},
            'references',coalesce((SELECT json_agg({} ORDER BY e.n)
                FROM jsonb_array_elements(d.references_json) WITH ORDINALITY AS e(r, n)),'[]'::json))::text
           FROM cowork_session_drafts d
           JOIN cowork_sessions s ON s.tenant_id=d.tenant_id AND s.id=d.session_id
          WHERE d.session_id=$1::text::uuid AND d.user_id=auth.current_user_id()",
        iso!("d.updated_at"),
        reference_json(
            "(e.r->>'kind')",
            "(e.r->>'id')::uuid",
            "s.company_id",
            "s.project_id"
        ),
    )
});

pub(super) async fn draft_json(tx: &mut Tx, id: &str) -> Result<Value, Problem> {
    let raw: Option<String> = sqlx::query_scalar(DRAFT.as_str())
        .bind(id)
        .fetch_optional(&mut **tx)
        .await?;
    raw.map_or(Ok(Value::Null), |r| parse(&r))
}

/// `PUT /v1/cowork-sessions/{session_id}/draft` (task.write, If-Match: the draft's revision,
/// `"0"` when there is none): `{body, clientMessageId, baseRevision, references?}`. A draft is
/// the person's own; references are checked when the message is sent, not here.
pub(super) async fn save(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(session): Path<String>,
    req: Request,
) -> Response {
    put(&app, &session, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn put(app: &App, session: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let sid = uuid_param("sessionId", session)?;
    let expected = write::expected_or_zero(req.headers())?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let body = body_text(obj, 0, &mut errors);
    let client = uuid_field(obj, "clientMessageId", &mut errors);
    let base = revision_field(obj, "baseRevision", &mut errors);
    let refs = references(obj.get("references"), &mut errors);
    input::check_keys(
        obj,
        &["body", "clientMessageId", "baseRevision", "references"],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let (Some(body), Some(client), Some(base)) = (body, client, base) else {
        return Err(Problem::Internal);
    };
    let s = super::session(&mut ctx.tx, &sid, true).await?;
    if base > s.revision {
        return Err(input::invalid(vec![issue(
            "baseRevision",
            "is newer than the session",
        )]));
    }
    let current: Option<i32> = sqlx::query_scalar(
        "SELECT revision FROM cowork_session_drafts
          WHERE session_id=$1::text::uuid AND user_id=$2::text::uuid FOR UPDATE",
    )
    .bind(&sid)
    .bind(&ctx.user)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    let revision = current.unwrap_or(0);
    if i64::from(revision) != expected {
        return Err(Problem::PreconditionFailed(
            "Your draft for this session was saved from another tab. Reload it before saving.",
            Some(revision),
        ));
    }
    sqlx::query(
        "INSERT INTO cowork_session_drafts
           (tenant_id,session_id,user_id,body,references_json,client_message_id,base_revision,revision)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5::jsonb,$6::text::uuid,$7,1)
         ON CONFLICT (tenant_id,session_id,user_id) DO UPDATE SET
           body=EXCLUDED.body,references_json=EXCLUDED.references_json,
           client_message_id=EXCLUDED.client_message_id,base_revision=EXCLUDED.base_revision,
           revision=cowork_session_drafts.revision+1,updated_at=now()",
    )
    .bind(&ctx.tenant)
    .bind(&sid)
    .bind(&ctx.user)
    .bind(body)
    .bind(refs_json(&refs).to_string())
    .bind(&client)
    .bind(base)
    .execute(&mut *ctx.tx)
    .await?;
    let draft = draft_json(&mut ctx.tx, &sid).await?;
    ctx.tx.commit().await?;
    Ok((
        [(
            axum::http::header::ETAG,
            format!("\"{}\"", draft["revision"]),
        )],
        Entity(draft),
    )
        .into_response())
}

/// `DELETE /v1/cowork-sessions/{session_id}/draft` (task.write): discard the caller's draft.
pub(super) async fn discard(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(session): Path<String>,
    headers: HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "task.write").await?;
        let sid = uuid_param("sessionId", &session)?;
        super::session(&mut ctx.tx, &sid, false).await?;
        sqlx::query(
            "DELETE FROM cowork_session_drafts WHERE session_id=$1::text::uuid AND user_id=$2::text::uuid",
        )
        .bind(&sid)
        .bind(&ctx.user)
        .execute(&mut *ctx.tx)
        .await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(StatusCode::NO_CONTENT.into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// `DELETE /v1/cowork-sessions/{session_id}` (task.write): the owner deletes a session. It is
/// hidden from every read at once (a content-free marker); its primary data is purged by the
/// retention purge unless a hold applies.
pub(super) async fn remove_session(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(session): Path<String>,
    headers: HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "task.write").await?;
        let sid = uuid_param("sessionId", &session)?;
        super::session(&mut ctx.tx, &sid, true).await?;
        sqlx::query(
            "INSERT INTO cowork_session_deletions (tenant_id,session_id,deleted_by)
             VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid)",
        )
        .bind(&ctx.tenant)
        .bind(&sid)
        .bind(&ctx.user)
        .execute(&mut *ctx.tx)
        .await
        // Cowork 14b: a participant without management sees a shared session but cannot delete it.
        .map_err(
            |e| match e.as_database_error().and_then(|d| d.code()).as_deref() {
                Some("42501") => Problem::ForbiddenDetail(
                    "Only this session's owner or one of its managers can delete it.",
                ),
                _ => e.into(),
            },
        )?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(StatusCode::NO_CONTENT.into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}
