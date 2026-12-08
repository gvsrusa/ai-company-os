//! Create a session, list the caller's sessions of one project or of a whole company (recents),
//! and read one session with the caller's draft.
use super::*;
use crate::http::Entity;

/// The cursor's scope: the caller, tenant and the list (one project or one company).
fn list_scope(tenant: &str, user: &str, list: &str, key: &str) -> String {
    format!("cowork-sessions:{tenant}:{user}:{list}:{key}")
}

struct ListQuery {
    cursor: Option<String>,
    limit: i64,
}

fn list_query(raw: &str) -> Result<ListQuery, Problem> {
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
    let limit = query::integer(&fields, "limit", 20, 1, Some(50), &mut errors);
    input::check_keys(&fields, &["cursor", "limit"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(ListQuery { cursor, limit })
}

fn page_sql(column: &str) -> String {
    format!(
        "SELECT s.id::text,
                to_char(s.last_used_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"'),
                {}
           FROM cowork_sessions s JOIN projects p ON p.tenant_id=s.tenant_id AND p.id=s.project_id
          WHERE s.{column}=$1::text::uuid AND s.owner_id=$2::text::uuid
            AND ($3::text IS NULL
                 OR (s.last_used_at,s.id) < ($3::text::timestamptz,$4::text::uuid))
          ORDER BY s.last_used_at DESC, s.id DESC
          LIMIT $5",
        *SESSION_JSON
    )
}
static PROJECT_PAGE: LazyLock<String> = LazyLock::new(|| page_sql("project_id"));
static COMPANY_PAGE: LazyLock<String> = LazyLock::new(|| page_sql("company_id"));

/// One page of the caller's sessions, most recently used first. `filter` is `project_id` or
/// `company_id`; `key` is its value.
async fn page(
    app: &App,
    headers: &HeaderMap,
    list: &'static str,
    key: &str,
    raw: &str,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "project.read").await?;
    let q = list_query(raw)?;
    let scope_key = list_scope(&ctx.tenant, &ctx.user, list, key);
    let after = q
        .cursor
        .as_deref()
        .map(|c| {
            app.cursors
                .open(&scope_key, c)
                .and_then(|raw| list_position(&raw))
                .ok_or(Problem::Cursor)
        })
        .transpose()?;
    let parent = if list == "project" {
        "SELECT 1 FROM projects WHERE id=$1::text::uuid"
    } else {
        "SELECT 1 FROM companies WHERE id=$1::text::uuid"
    };
    sqlx::query(parent)
        .bind(key)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
    let sql = if list == "project" {
        PROJECT_PAGE.as_str()
    } else {
        COMPANY_PAGE.as_str()
    };
    let rows: Vec<(String, String, String)> = sqlx::query_as(sql)
        .bind(key)
        .bind(&ctx.user)
        .bind(after.as_ref().map(|a| &a.0))
        .bind(after.as_ref().map(|a| &a.1))
        .bind(q.limit + 1)
        .fetch_all(&mut *ctx.tx)
        .await?;
    ctx.tx.commit().await?;
    let limit = q.limit as usize;
    let mut items = Vec::new();
    let mut next = None;
    for (id, ts, dto) in rows.iter().take(limit) {
        items.push(parse(dto)?);
        if items.len() == limit && rows.len() > limit {
            next = Some(
                app.cursors
                    .seal(&scope_key, &json!({"ts":ts,"id":id}).to_string()),
            );
        }
    }
    Ok(Entity(json!({"items":items,"nextCursor":next})).into_response())
}

/// `GET /v1/projects/{project_id}/cowork-sessions`: the caller's sessions in one project.
pub(super) async fn project(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(project): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    async {
        let project = uuid_param("projectId", &project)?;
        page(
            &app,
            &headers,
            "project",
            &project,
            raw.as_deref().unwrap_or(""),
        )
        .await
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// `GET /v1/companies/{company_id}/cowork-sessions`: the caller's recent sessions across the
/// company's projects.
pub(super) async fn recents(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    async {
        let company = uuid_param("companyId", &company)?;
        page(
            &app,
            &headers,
            "company",
            &company,
            raw.as_deref().unwrap_or(""),
        )
        .await
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// `POST /v1/projects/{project_id}/cowork-sessions` (task.write): `{title, clientSessionId}`.
/// Sending the same `clientSessionId` again returns the session it created (200); with another
/// title it is refused (422).
pub(super) async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(project): Path<String>,
    req: Request,
) -> Response {
    create_session(&app, &project, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn create_session(app: &App, project: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let project = uuid_param("projectId", project)?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let title = input::text(obj.get("title"), "title", 1, TITLE_MAX, &mut errors);
    let client = uuid_field(obj, "clientSessionId", &mut errors);
    input::check_keys(obj, &["title", "clientSessionId"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let (Some(title), Some(client)) = (title, client) else {
        return Err(Problem::Internal);
    };
    let company: String =
        sqlx::query_scalar("SELECT company_id::text FROM projects WHERE id=$1::text::uuid")
            .bind(&project)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .ok_or(Problem::Missing)?;
    let existing: Option<(String, String, String)> = sqlx::query_as(
        "SELECT id::text,project_id::text,title FROM cowork_sessions
          WHERE owner_id=$1::text::uuid AND client_session_id=$2::text::uuid",
    )
    .bind(&ctx.user)
    .bind(&client)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    if let Some((sid, p, t)) = existing {
        if p != project || t != title {
            return Err(Problem::KeyReuse);
        }
        let body = session_json(&mut ctx.tx, &sid).await?;
        ctx.tx.commit().await?;
        return Ok(Entity(json!({"session":body,"replayed":true})).into_response());
    }
    let inserted = sqlx::query_scalar::<_, String>(
        "INSERT INTO cowork_sessions (tenant_id,company_id,project_id,owner_id,client_session_id,title)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,$6)
         RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(&company)
    .bind(&project)
    .bind(&ctx.user)
    .bind(&client)
    .bind(title)
    .fetch_one(&mut *ctx.tx)
    .await;
    let sid = match inserted {
        Ok(sid) => sid,
        // The client id named a session that was since deleted: it stays deleted.
        Err(e) if unique_violation(&e) => return Err(Problem::KeyReuse),
        Err(e) => return Err(e.into()),
    };
    let body = session_json(&mut ctx.tx, &sid).await?;
    ctx.tx.commit().await?;
    Ok((
        StatusCode::CREATED,
        Entity(json!({"session":body,"replayed":false})),
    )
        .into_response())
}

/// `GET /v1/cowork-sessions/{session_id}`: the session, the caller's draft (references resolved
/// under the caller's access) and what can be attached here.
pub(super) async fn detail(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(session): Path<String>,
    headers: HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let sid = uuid_param("sessionId", &session)?;
        let body = session_json(&mut ctx.tx, &sid).await?;
        let draft = super::drafts::draft_json(&mut ctx.tx, &sid).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(
            Entity(json!({
                "session": body,
                "draft": draft,
                "attachments": {
                    "records": true,
                    "folders": {
                        "available": false,
                        "reason": "No private folder path is qualified on this deployment, so folders cannot be attached to a session."
                    }
                }
            }))
            .into_response(),
        )
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn list_query_is_strict() {
        let q = list_query("").ok().expect("parses");
        assert_eq!(q.limit, 20);
        assert!(q.cursor.is_none());
        assert_eq!(list_query("limit=50").ok().expect("parses").limit, 50);
        for bad in ["limit=0", "limit=51", "cursor=", "view=all"] {
            assert!(list_query(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn cursor_scopes_differ_by_list_caller_and_parent() {
        let a = list_scope("t", "u", "project", "p1");
        assert_ne!(a, list_scope("t", "u", "project", "p2"));
        assert_ne!(a, list_scope("t", "u2", "project", "p1"));
        assert_ne!(a, list_scope("t", "u", "company", "p1"));
    }
}
