//! A session's ordered history and appending to it.
use super::*;
use crate::http::Entity;

const LIMIT_MAX: i64 = 100;

pub(super) fn history_scope(tenant: &str, user: &str, session: &str) -> String {
    format!("cowork-session-messages:{tenant}:{user}:{session}")
}

#[cfg_attr(test, derive(Debug, PartialEq))]
enum Window {
    /// The newest messages (no cursor and no `after`).
    Latest,
    /// Messages before a sequence (from `olderCursor`).
    Before(i32),
    /// Messages after a sequence the caller has already seen (catching up, e.g. after a stale
    /// append).
    After(i32),
}

fn window_sql(cond: &str, order: &str) -> String {
    format!(
        "SELECT m.sequence, {} FROM cowork_session_messages m
           JOIN cowork_sessions s ON s.tenant_id=m.tenant_id AND s.id=m.session_id
          WHERE m.session_id=$1::text::uuid AND {cond}
          ORDER BY m.sequence {order} LIMIT $3",
        *MESSAGE_JSON
    )
}
// `$2` is bound in every window so the statements share one parameter list.
static LATEST: LazyLock<String> = LazyLock::new(|| window_sql("$2::int IS NOT NULL", "DESC"));
static BEFORE: LazyLock<String> = LazyLock::new(|| window_sql("m.sequence < $2", "DESC"));
static AFTER: LazyLock<String> = LazyLock::new(|| window_sql("m.sequence > $2", "ASC"));

struct HistoryQuery {
    cursor: Option<String>,
    after: Option<i32>,
    limit: i64,
}

fn history_query(raw: &str) -> Result<HistoryQuery, Problem> {
    let fields = query::fields(raw);
    let mut errors = Vec::new();
    let cursor = match fields.get("cursor") {
        Some(Value::String(s)) if !s.is_empty() && s.chars().count() <= 512 => Some(s.clone()),
        Some(_) => {
            errors.push(issue("cursor", "A cursor is 1 to 512 characters"));
            None
        }
        None => None,
    };
    let after = fields
        .contains_key("after")
        .then(|| query::integer(&fields, "after", 0, 0, Some(i32::MAX as i64), &mut errors) as i32);
    let limit = query::integer(&fields, "limit", 50, 1, Some(LIMIT_MAX), &mut errors);
    input::check_keys(&fields, &["cursor", "after", "limit"], &mut errors);
    if errors.is_empty() && cursor.is_some() && after.is_some() {
        errors.push(issue("after", "Use either cursor or after, not both"));
    }
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(HistoryQuery {
        cursor,
        after,
        limit,
    })
}

/// `GET /v1/cowork-sessions/{session_id}/messages`: a window of the history in ascending
/// sequence order. Without parameters, the newest `limit` messages; `cursor` (from
/// `olderCursor`, bound to this caller and this session) reads earlier ones; `after` reads the
/// ones after a sequence already seen.
pub(super) async fn page(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(session): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    read(&app, &headers, &session, raw.as_deref().unwrap_or(""))
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn read(
    app: &App,
    headers: &HeaderMap,
    session: &str,
    raw: &str,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "project.read").await?;
    let sid = uuid_param("sessionId", session)?;
    let q = history_query(raw)?;
    let scope_key = history_scope(&ctx.tenant, &ctx.user, &sid);
    let window = match (&q.cursor, q.after) {
        (Some(c), _) => Window::Before(
            app.cursors
                .open(&scope_key, c)
                .and_then(|raw| history_position(&raw))
                .ok_or(Problem::Cursor)?,
        ),
        (None, Some(a)) => Window::After(a),
        (None, None) => Window::Latest,
    };
    let s = super::session(&mut ctx.tx, &sid, false).await?;
    let sql = match window {
        Window::Latest => LATEST.as_str(),
        Window::Before(_) => BEFORE.as_str(),
        Window::After(_) => AFTER.as_str(),
    };
    let bound = match window {
        Window::Latest => 0,
        Window::Before(n) | Window::After(n) => n,
    };
    let mut rows: Vec<(i32, String)> = sqlx::query_as(sql)
        .bind(&sid)
        .bind(bound)
        .bind(q.limit + 1)
        .fetch_all(&mut *ctx.tx)
        .await?;
    ctx.tx.commit().await?;
    let limit = q.limit as usize;
    let more = rows.len() > limit;
    rows.truncate(limit);
    let (older, has_newer) = match window {
        Window::After(_) => (None, more),
        _ => {
            rows.reverse();
            let older = (more && !rows.is_empty()).then(|| {
                app.cursors
                    .seal(&scope_key, &json!({"before":rows[0].0}).to_string())
            });
            (
                older,
                matches!(window, Window::Before(_))
                    && rows.last().is_some_and(|r| r.0 < s.revision),
            )
        }
    };
    let items = rows
        .iter()
        .map(|(_, j)| parse(j))
        .collect::<Result<Vec<_>, _>>()?;
    Ok(Entity(json!({
        "sessionId": sid,
        "revision": s.revision,
        "items": items,
        "olderCursor": older,
        "hasNewer": has_newer,
    }))
    .into_response())
}

/// `POST /v1/cowork-sessions/{session_id}/messages` (task.write):
/// `{clientMessageId, expectedRevision, body, references?}`.
///
/// - The same `clientMessageId` with the same body and references returns the original message
///   (200, `replayed: true`), whatever the session's revision is now.
/// - The same `clientMessageId` with other content is refused (422); nothing is written.
/// - `expectedRevision` other than the session's revision is refused (412, ETag = revision);
///   the person reviews the intervening messages and sends again.
/// - Otherwise the message gets the next sequence in this transaction (201), the session's last
///   use moves, and the caller's draft for this client message ID is cleared.
pub(super) async fn append(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(session): Path<String>,
    req: Request,
) -> Response {
    write(&app, &session, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn write(app: &App, session: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let sid = uuid_param("sessionId", session)?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let client = uuid_field(obj, "clientMessageId", &mut errors);
    let expected = revision_field(obj, "expectedRevision", &mut errors);
    let body = body_text(obj, 1, &mut errors);
    let refs = references(obj.get("references"), &mut errors);
    input::check_keys(
        obj,
        &["clientMessageId", "expectedRevision", "body", "references"],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let (Some(client), Some(expected), Some(body)) = (client, expected, body) else {
        return Err(Problem::Internal);
    };
    let s = super::session(&mut ctx.tx, &sid, true).await?;
    let digest: String =
        sqlx::query_scalar("SELECT 'sha256:'||encode(sha256(convert_to($1,'UTF8')),'hex')")
            .bind(canonical(body, &refs))
            .fetch_one(&mut *ctx.tx)
            .await?;
    let prior: Option<(String, String)> = sqlx::query_as(
        "SELECT id::text,content_digest FROM cowork_session_messages
          WHERE session_id=$1::text::uuid AND author_id=$2::text::uuid
            AND client_message_id=$3::text::uuid",
    )
    .bind(&sid)
    .bind(&ctx.user)
    .bind(&client)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    if let Some((mid, stored)) = prior {
        if stored != digest {
            return Err(Problem::Refused(
                StatusCode::UNPROCESSABLE_ENTITY,
                "idempotency_key_reuse",
                "This message ID was already sent with different text or references. Nothing was sent; the original message stands.".into(),
            ));
        }
        clear_draft(&mut ctx.tx, &sid, &ctx.user, &client).await?;
        let message = message_json(&mut ctx.tx, &mid).await?;
        let session = session_json(&mut ctx.tx, &sid).await?;
        ctx.tx.commit().await?;
        return Ok(
            Entity(json!({"message":message,"session":session,"replayed":true})).into_response(),
        );
    }
    if expected != s.revision {
        return Err(Problem::PreconditionFailed(
            "This session has new messages since you wrote yours. Nothing was sent: review them, then send again.",
            Some(s.revision),
        ));
    }
    check_references(&mut ctx.tx, &s, &refs).await?;
    let sequence = s.revision + 1;
    let mid: String = sqlx::query_scalar(
        "INSERT INTO cowork_session_messages
           (tenant_id,session_id,sequence,author_id,client_message_id,body,content_digest)
         VALUES ($1::text::uuid,$2::text::uuid,$3,$4::text::uuid,$5::text::uuid,$6,$7)
         RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(&sid)
    .bind(sequence)
    .bind(&ctx.user)
    .bind(&client)
    .bind(body)
    .bind(&digest)
    .fetch_one(&mut *ctx.tx)
    .await?;
    for (position, (kind, ref_id)) in refs.iter().enumerate() {
        sqlx::query(
            "INSERT INTO cowork_session_references (tenant_id,session_id,message_id,position,kind,ref_id)
             VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6::text::uuid)",
        )
        .bind(&ctx.tenant)
        .bind(&sid)
        .bind(&mid)
        .bind(position as i16)
        .bind(kind)
        .bind(ref_id)
        .execute(&mut *ctx.tx)
        .await?;
    }
    sqlx::query(
        "UPDATE cowork_sessions SET revision=$2,last_used_at=clock_timestamp() WHERE id=$1::text::uuid",
    )
    .bind(&sid)
    .bind(sequence)
    .execute(&mut *ctx.tx)
    .await?;
    clear_draft(&mut ctx.tx, &sid, &ctx.user, &client).await?;
    let message = message_json(&mut ctx.tx, &mid).await?;
    let session = session_json(&mut ctx.tx, &sid).await?;
    ctx.tx.commit().await?;
    Ok((
        StatusCode::CREATED,
        [(axum::http::header::ETAG, format!("\"{sequence}\""))],
        Entity(json!({"message":message,"session":session,"replayed":false})),
    )
        .into_response())
}

/// A sent draft is gone: the caller's draft for this session is cleared when it was written for
/// this client message ID.
async fn clear_draft(tx: &mut Tx, session: &str, user: &str, client: &str) -> Result<(), Problem> {
    sqlx::query(
        "DELETE FROM cowork_session_drafts WHERE session_id=$1::text::uuid
           AND user_id=$2::text::uuid AND client_message_id=$3::text::uuid",
    )
    .bind(session)
    .bind(user)
    .bind(client)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn history_query_is_strict() {
        let q = history_query("").ok().expect("parses");
        assert_eq!((q.limit, q.after, q.cursor.is_none()), (50, None, true));
        let q = history_query("after=3&limit=100").ok().expect("parses");
        assert_eq!((q.limit, q.after), (100, Some(3)));
        for bad in [
            "limit=0",
            "limit=101",
            "after=-1",
            "after=x",
            "cursor=",
            "cursor=abc&after=2",
            "before=3",
        ] {
            assert!(history_query(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn history_cursors_are_bound_to_the_session_and_caller() {
        let a = history_scope("t", "u", "s1");
        assert_ne!(a, history_scope("t", "u", "s2"));
        assert_ne!(a, history_scope("t", "u2", "s1"));
        assert_ne!(a, history_scope("t2", "u", "s1"));
    }
}
