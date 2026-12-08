//! A session's shared details: its title, archive state and explicit participants. Every change
//! needs `task.write`, the owner or a manager, and the shared metadata revision the person saw.
use super::*;
use crate::resources::write;

static SHARING: LazyLock<String> = LazyLock::new(|| {
    format!(
        "SELECT json_build_object('sessionId',s.id,'title',s.title,
           'metadataRevision',s.metadata_revision,'archivedAt',{},'ownerId',s.owner_id,
           'myRole',auth.cowork_session_role(s.tenant_id,s.id),
           'participants',coalesce((SELECT json_agg(json_build_object('userId',pa.user_id,
                 'canManage',pa.can_manage,'addedAt',{}) ORDER BY pa.added_at,pa.user_id)
               FROM cowork_session_participants pa
              WHERE pa.tenant_id=s.tenant_id AND pa.session_id=s.id),'[]'::json))::text
           FROM cowork_sessions s WHERE s.id=$1::text::uuid",
        iso!("s.archived_at"),
        iso!("pa.added_at"),
    )
});

async fn sharing_json(tx: &mut Tx, sid: &str) -> Result<Value, Problem> {
    let raw: String = sqlx::query_scalar(SHARING.as_str())
        .bind(sid)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)?;
    parse(&raw)
}

fn versioned(body: Value) -> Response {
    let revision = body["metadataRevision"].as_i64().unwrap_or(0);
    (etag(revision), Entity(body)).into_response()
}

const NOT_MANAGER: &str = "Only this session's owner or one of its managers can change who is in it or what it is called.";
const STALE: &str = "This session's shared details changed since you opened them. Nothing changed: review them and try again.";

/// Locks the session for a shared change and checks authority, then the revision.
async fn authorize(tx: &mut Tx, sid: &str, expected: i64) -> Result<Shared, Problem> {
    let s = shared(tx, sid, true).await?;
    if !s.manages() {
        return Err(Problem::ForbiddenDetail(NOT_MANAGER));
    }
    if i64::from(s.metadata_revision) != expected {
        return Err(Problem::PreconditionFailed(
            STALE,
            Some(s.metadata_revision),
        ));
    }
    Ok(s)
}

async fn bump(tx: &mut Tx, sid: &str) -> Result<(), Problem> {
    sqlx::query(
        "UPDATE cowork_sessions SET metadata_revision=metadata_revision+1 WHERE id=$1::text::uuid",
    )
    .bind(sid)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// `GET /v1/cowork-sessions/{session_id}/sharing` (project.read): title, archive state, owner,
/// participants and the caller's role. ETag: the shared metadata revision.
pub(super) async fn read(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(session): Path<String>,
    headers: HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let sid = uuid_param("sessionId", &session)?;
        let body = sharing_json(&mut ctx.tx, &sid).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(versioned(body))
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// `PATCH /v1/cowork-sessions/{session_id}/sharing` (task.write, If-Match: metadata revision):
/// `{title}`. Renames the session for everybody in it.
pub(super) async fn rename(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(session): Path<String>,
    req: Request,
) -> Response {
    put_title(&app, &session, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn put_title(app: &App, session: &str, req: Request) -> Result<Response, Problem> {
    {
        let mut ctx = scope(app, req.headers(), None, "task.write").await?;
        let sid = uuid_param("sessionId", session)?;
        let expected = write::expected_or_zero(req.headers())?;
        let obj = input::object(&req)?;
        let mut errors = Vec::new();
        let title = input::text(
            obj.get("title"),
            "title",
            1,
            records::TITLE_MAX,
            &mut errors,
        );
        input::check_keys(obj, &["title"], &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        let title = title.ok_or(Problem::Internal)?;
        authorize(&mut ctx.tx, &sid, expected).await?;
        sqlx::query(
            "UPDATE cowork_sessions SET title=$2,metadata_revision=metadata_revision+1
              WHERE id=$1::text::uuid",
        )
        .bind(&sid)
        .bind(title)
        .execute(&mut *ctx.tx)
        .await?;
        let body = sharing_json(&mut ctx.tx, &sid).await?;
        ctx.tx.commit().await?;
        Ok(versioned(body))
    }
}

/// `PUT /v1/cowork-sessions/{session_id}/participants/{user_id}` (task.write, If-Match: metadata
/// revision): `{canManage}`. Adds an active member of the tenant to the session (or changes whether
/// they manage it). The owner is never a participant.
pub(super) async fn put_participant(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((session, user)): Path<(String, String)>,
    req: Request,
) -> Response {
    put_member(&app, &session, &user, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn put_member(
    app: &App,
    session: &str,
    user: &str,
    req: Request,
) -> Result<Response, Problem> {
    {
        let mut ctx = scope(app, req.headers(), None, "task.write").await?;
        let sid = uuid_param("sessionId", session)?;
        let uid = uuid_param("userId", user)?;
        let expected = write::expected_or_zero(req.headers())?;
        let obj = input::object(&req)?;
        let mut errors = Vec::new();
        let manage = bool_field(obj, "canManage", &mut errors);
        input::check_keys(obj, &["canManage"], &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        let manage = manage.ok_or(Problem::Internal)?;
        let s = authorize(&mut ctx.tx, &sid, expected).await?;
        if s.owner == uid {
            return Err(input::invalid(vec![issue(
                "userId",
                "is the session's owner, who is always in it",
            )]));
        }
        crate::resources::active_member(&mut ctx.tx, &uid, "userId").await?;
        sqlx::query(
            "INSERT INTO cowork_session_participants (tenant_id,session_id,user_id,can_manage,added_by)
             VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,auth.current_user_id())
             ON CONFLICT (tenant_id,session_id,user_id) DO UPDATE SET can_manage=EXCLUDED.can_manage",
        )
        .bind(&ctx.tenant)
        .bind(&sid)
        .bind(&uid)
        .bind(manage)
        .execute(&mut *ctx.tx)
        .await?;
        bump(&mut ctx.tx, &sid).await?;
        let body = sharing_json(&mut ctx.tx, &sid).await?;
        ctx.tx.commit().await?;
        Ok(versioned(body))
    }
}

/// `DELETE /v1/cowork-sessions/{session_id}/participants/{user_id}` (If-Match: metadata revision).
/// The owner or a manager (task.write) removes a participant; anyone may leave (project.read).
/// The person loses every read of the session at once: detail, history, search hits, counts.
pub(super) async fn remove_participant(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((session, user)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let sid = uuid_param("sessionId", &session)?;
        let uid = uuid_param("userId", &user)?;
        let expected = write::expected_or_zero(&headers)?;
        let leaving = uid == ctx.user;
        let s = if leaving {
            let s = shared(&mut ctx.tx, &sid, true).await?;
            if i64::from(s.metadata_revision) != expected {
                return Err(Problem::PreconditionFailed(
                    STALE,
                    Some(s.metadata_revision),
                ));
            }
            s
        } else {
            if !aicos_authz::can(&ctx.role, "task.write") {
                return Err(Problem::Forbidden);
            }
            authorize(&mut ctx.tx, &sid, expected).await?
        };
        // A manager's removal moves the shared revision (before the row goes, while they still
        // hold the role); a participant without management leaving cannot, and needs no one
        // else's precondition to change.
        if !leaving || s.manages() {
            bump(&mut ctx.tx, &sid).await?;
        }
        let removed = sqlx::query(
            "DELETE FROM cowork_session_participants
              WHERE session_id=$1::text::uuid AND user_id=$2::text::uuid",
        )
        .bind(&sid)
        .bind(&uid)
        .execute(&mut *ctx.tx)
        .await?
        .rows_affected();
        if removed == 0 {
            return Err(Problem::Missing);
        }
        ctx.tx.commit().await?;
        Ok::<_, Problem>(StatusCode::NO_CONTENT.into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}
