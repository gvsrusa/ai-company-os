//! The messages around one exact message of a visible session.
use super::*;

const RADIUS_MAX: i64 = 50;

struct WindowQuery {
    message: String,
    radius: i64,
}

fn window_query(raw: &str) -> Result<WindowQuery, Problem> {
    let fields = query::fields(raw);
    let mut errors = Vec::new();
    let message = query::uuid(&fields, "messageId", &mut errors).map(str::to_ascii_lowercase);
    let radius = query::integer(&fields, "radius", 10, 1, Some(RADIUS_MAX), &mut errors);
    input::check_keys(&fields, &["messageId", "radius"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(WindowQuery {
        message: message.ok_or(Problem::Internal)?,
        radius,
    })
}

static WINDOW: LazyLock<String> = LazyLock::new(|| {
    format!(
        "SELECT m.sequence, {} FROM cowork_session_messages m
           JOIN cowork_sessions s ON s.tenant_id=m.tenant_id AND s.id=m.session_id
          WHERE m.session_id=$1::text::uuid AND m.sequence BETWEEN $2 AND $3
          ORDER BY m.sequence",
        *records::MESSAGE_JSON
    )
});

/// `GET /v1/cowork-sessions/{session_id}/message-window?messageId=&radius=` (project.read): the
/// message and up to `radius` messages on each side, in sequence order. `olderCursor` continues
/// with the ordinary history read (`GET …/messages?cursor=`); `hasNewer` says messages follow.
/// A message of another session, or of a session the caller cannot see, is not found.
pub(super) async fn window(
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
    let q = window_query(raw)?;
    let s = records::session(&mut ctx.tx, &sid, false).await?;
    let sequence: i32 = sqlx::query_scalar(
        "SELECT m.sequence FROM cowork_session_messages m
          WHERE m.session_id=$1::text::uuid AND m.id=$2::text::uuid",
    )
    .bind(&sid)
    .bind(&q.message)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    let radius = q.radius as i32;
    let rows: Vec<(i32, String)> = sqlx::query_as(WINDOW.as_str())
        .bind(&sid)
        .bind(sequence.saturating_sub(radius).max(1))
        .bind(sequence.saturating_add(radius))
        .fetch_all(&mut *ctx.tx)
        .await?;
    ctx.tx.commit().await?;
    let first = rows.first().map_or(sequence, |r| r.0);
    let last = rows.last().map_or(sequence, |r| r.0);
    let older =
        (first > 1).then(|| records::older_cursor(app, &ctx.tenant, &ctx.user, &sid, first));
    let items = rows
        .iter()
        .map(|(_, j)| parse(j))
        .collect::<Result<Vec<_>, _>>()?;
    Ok(Entity(json!({
        "sessionId": sid,
        "revision": s.revision,
        "focus": {"messageId": q.message, "sequence": sequence},
        "items": items,
        "olderCursor": older,
        "hasNewer": last < s.revision,
    }))
    .into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn window_query_is_strict() {
        let id = "0B9E6A3C-1D2E-4F50-8A6B-7C8D9E0F1A2B";
        let q = window_query(&format!("messageId={id}"))
            .ok()
            .expect("parses");
        assert_eq!(
            (q.message.as_str(), q.radius),
            (&*id.to_ascii_lowercase(), 10)
        );
        for bad in [
            String::new(),
            "messageId=x".into(),
            format!("messageId={id}&radius=0"),
            format!("messageId={id}&radius=51"),
            format!("messageId={id}&around=3"),
        ] {
            assert!(window_query(&bad).is_err(), "{bad}");
        }
    }
}
