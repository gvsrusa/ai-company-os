//! The organized history of one company (pinned, active or archived sessions and the caller's
//! groups), and the caller's own pins and read positions.
use super::*;

const LIMIT_MAX: i64 = 50;

#[cfg_attr(test, derive(Debug, PartialEq))]
struct ListQuery {
    archived: bool,
    project: Option<String>,
    cursor: Option<String>,
    limit: i64,
}

fn list_query(raw: &str) -> Result<ListQuery, Problem> {
    let fields = query::fields(raw);
    let mut errors = Vec::new();
    let archived = match fields.get("view") {
        None => false,
        Some(Value::String(s)) if s == "active" => false,
        Some(Value::String(s)) if s == "archived" => true,
        Some(_) => {
            errors.push(issue("view", "Use active or archived"));
            false
        }
    };
    let project = fields
        .contains_key("projectId")
        .then(|| query::uuid(&fields, "projectId", &mut errors).map(str::to_ascii_lowercase))
        .flatten();
    let cursor = match fields.get("cursor") {
        Some(Value::String(s)) if !s.is_empty() && s.chars().count() <= 512 => Some(s.clone()),
        Some(_) => {
            errors.push(issue("cursor", "A cursor is 1 to 512 characters"));
            None
        }
        None => None,
    };
    let limit = query::integer(&fields, "limit", 20, 1, Some(LIMIT_MAX), &mut errors);
    input::check_keys(
        &fields,
        &["view", "projectId", "cursor", "limit"],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(ListQuery {
        archived,
        project,
        cursor,
        limit,
    })
}

fn list_scope(tenant: &str, user: &str, company: &str, q: &ListQuery) -> String {
    format!(
        "cowork-session-history:{tenant}:{user}:{company}:{}:{}",
        if q.archived { "archived" } else { "active" },
        q.project.as_deref().unwrap_or("-")
    )
}

static PAGE: LazyLock<String> = LazyLock::new(|| {
    format!(
        "SELECT s.id::text,{},{} {}
          WHERE s.company_id=$1::text::uuid
            AND ($2::text IS NULL OR s.project_id=$2::text::uuid)
            AND CASE WHEN $3::boolean THEN s.archived_at IS NOT NULL ELSE s.archived_at IS NULL END
            AND ($3::boolean OR pr.pin_rank IS NULL)
            AND ($4::text IS NULL OR (s.last_used_at,s.id) < ($4::text::timestamptz,$5::text::uuid))
          ORDER BY s.last_used_at DESC, s.id DESC
          LIMIT $6",
        us!("s.last_used_at"),
        *ITEM_JSON,
        ITEM_FROM
    )
});

static PINNED: LazyLock<String> = LazyLock::new(|| {
    format!(
        "SELECT {} {}
          WHERE s.company_id=$1::text::uuid
            AND ($2::text IS NULL OR s.project_id=$2::text::uuid)
            AND s.archived_at IS NULL AND pr.pin_rank IS NOT NULL
          ORDER BY pr.pin_rank, s.id",
        *ITEM_JSON, ITEM_FROM
    )
});

/// The caller's groups in a company, each with only the member sessions they can still see.
pub(super) static GROUP_JSON: LazyLock<String> = LazyLock::new(|| {
    format!(
        "json_build_object('id',g.id,'companyId',g.company_id,'name',g.name,'revision',g.revision,
           'sessionIds',coalesce((SELECT json_agg(gm.session_id ORDER BY gm.position)
               FROM cowork_session_group_members gm
               JOIN cowork_sessions s ON s.tenant_id=gm.tenant_id AND s.id=gm.session_id
              WHERE gm.tenant_id=g.tenant_id AND gm.group_id=g.id),'[]'::json),
           'createdAt',{},'updatedAt',{})::text",
        iso!("g.created_at"),
        iso!("g.updated_at")
    )
});
static GROUPS: LazyLock<String> = LazyLock::new(|| {
    format!(
        "SELECT {} FROM cowork_session_groups g WHERE g.company_id=$1::text::uuid
          ORDER BY g.name, g.id",
        *GROUP_JSON
    )
});

/// `GET /v1/companies/{company_id}/cowork-session-history` (project.read):
/// `view=active|archived`, `projectId?`, `cursor?`, `limit?`. Every session the caller can see in
/// the company (their own and those shared with them), most recently used first, with its shared
/// state and the caller's pin, read position and groups. On the first active page, the caller's
/// pinned sessions come separately in their order; the caller's groups come on every page.
pub(super) async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    read(&app, &headers, &company, raw.as_deref().unwrap_or(""))
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn read(
    app: &App,
    headers: &HeaderMap,
    company: &str,
    raw: &str,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "project.read").await?;
    let company = uuid_param("companyId", company)?;
    let q = list_query(raw)?;
    let scope_key = list_scope(&ctx.tenant, &ctx.user, &company, &q);
    let after = q
        .cursor
        .as_deref()
        .map(|c| {
            app.cursors
                .open(&scope_key, c)
                .and_then(|raw| records::list_position(&raw))
                .ok_or(Problem::Cursor)
        })
        .transpose()?;
    crate::resources::ensure_company(&mut ctx.tx, &company).await?;
    if let Some(p) = &q.project {
        sqlx::query("SELECT 1 FROM projects WHERE id=$1::text::uuid AND company_id=$2::text::uuid")
            .bind(p)
            .bind(&company)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .ok_or(Problem::Missing)?;
    }
    let pinned: Vec<String> = if q.archived || after.is_some() {
        Vec::new()
    } else {
        sqlx::query_scalar(PINNED.as_str())
            .bind(&company)
            .bind(&q.project)
            .fetch_all(&mut *ctx.tx)
            .await?
    };
    let rows: Vec<(String, String, String)> = sqlx::query_as(PAGE.as_str())
        .bind(&company)
        .bind(&q.project)
        .bind(q.archived)
        .bind(after.as_ref().map(|a| &a.0))
        .bind(after.as_ref().map(|a| &a.1))
        .bind(q.limit + 1)
        .fetch_all(&mut *ctx.tx)
        .await?;
    let groups: Vec<String> = sqlx::query_scalar(GROUPS.as_str())
        .bind(&company)
        .fetch_all(&mut *ctx.tx)
        .await?;
    ctx.tx.commit().await?;
    let limit = q.limit as usize;
    let mut items = Vec::new();
    let mut next = None;
    for (sid, ts, dto) in rows.iter().take(limit) {
        items.push(parse(dto)?);
        if items.len() == limit && rows.len() > limit {
            next = Some(
                app.cursors
                    .seal(&scope_key, &json!({"ts":ts,"id":sid}).to_string()),
            );
        }
    }
    Ok(Entity(json!({
        "pinned": pinned.iter().map(|p| parse(p)).collect::<Result<Vec<_>, _>>()?,
        "items": items,
        "groups": groups.iter().map(|g| parse(g)).collect::<Result<Vec<_>, _>>()?,
        "nextCursor": next,
    }))
    .into_response())
}

/// `PUT /v1/companies/{company_id}/cowork-session-pins` (project.read):
/// `{expected: [sessionId], pinned: [sessionId]}`. Replaces the caller's pinned sessions of the
/// company, in order, when `expected` is exactly the order they have now (else 412: pinned from
/// another tab). Each pinned session must be one the caller can see here and not archived. Pins
/// are the caller's own: nobody else's change.
pub(super) async fn pins(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    req: Request,
) -> Response {
    put_pins(&app, &company, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn put_pins(app: &App, company: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "project.read").await?;
    let company = uuid_param("companyId", company)?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let expected = uuid_list(obj.get("expected"), "expected", 0, PINS_MAX, &mut errors);
    let pinned = uuid_list(obj.get("pinned"), "pinned", 0, PINS_MAX, &mut errors);
    input::check_keys(obj, &["expected", "pinned"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    crate::resources::ensure_company(&mut ctx.tx, &company).await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
        .bind(format!(
            "cowork-session-pins:{}:{}:{company}",
            ctx.tenant, ctx.user
        ))
        .execute(&mut *ctx.tx)
        .await?;
    let current = current_pins(&mut ctx.tx, &company).await?;
    if current != expected {
        return Err(Problem::PreconditionFailed(
            "Your pinned sessions changed in another tab. Nothing changed: reload to see them.",
            None,
        ));
    }
    let open: Vec<String> = sqlx::query_scalar(
        "SELECT id::text FROM cowork_sessions WHERE company_id=$1::text::uuid
            AND id=ANY($2::text[]::uuid[]) AND archived_at IS NULL",
    )
    .bind(&company)
    .bind(&pinned)
    .fetch_all(&mut *ctx.tx)
    .await?;
    let refused: Vec<Value> = pinned
        .iter()
        .enumerate()
        .filter(|(_, id)| !open.contains(id))
        .map(|(n, _)| {
            issue(
                &format!("pinned.{n}"),
                "No such open session of yours in this company",
            )
        })
        .collect();
    if !refused.is_empty() {
        return Err(Problem::ValidationDetail(
            "Only open sessions you can see in this company can be pinned. Nothing changed.".into(),
            Value::Array(refused),
        ));
    }
    sqlx::query(
        "UPDATE cowork_session_preferences SET pin_rank=NULL,updated_at=now()
          WHERE company_id=$1::text::uuid AND user_id=auth.current_user_id() AND pin_rank IS NOT NULL",
    )
    .bind(&company)
    .execute(&mut *ctx.tx)
    .await?;
    for (rank, sid) in pinned.iter().enumerate() {
        sqlx::query(
            "INSERT INTO cowork_session_preferences (tenant_id,company_id,session_id,user_id,pin_rank)
             VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,auth.current_user_id(),$4)
             ON CONFLICT (tenant_id,session_id,user_id)
             DO UPDATE SET pin_rank=EXCLUDED.pin_rank,updated_at=now()",
        )
        .bind(&ctx.tenant)
        .bind(&company)
        .bind(sid)
        .bind(rank as i16)
        .execute(&mut *ctx.tx)
        .await?;
    }
    let now = current_pins(&mut ctx.tx, &company).await?;
    ctx.tx.commit().await?;
    Ok(Entity(json!({ "pinned": now })).into_response())
}

/// The caller's pinned, visible, open sessions of a company in order.
async fn current_pins(tx: &mut Tx, company: &str) -> Result<Vec<String>, Problem> {
    Ok(sqlx::query_scalar(
        "SELECT s.id::text FROM cowork_session_preferences pr
           JOIN cowork_sessions s ON s.tenant_id=pr.tenant_id AND s.id=pr.session_id
          WHERE pr.company_id=$1::text::uuid AND pr.user_id=auth.current_user_id()
            AND pr.pin_rank IS NOT NULL AND s.archived_at IS NULL
          ORDER BY pr.pin_rank, s.id",
    )
    .bind(company)
    .fetch_all(&mut **tx)
    .await?)
}

/// `PUT /v1/cowork-sessions/{session_id}/read-position` (project.read): `{readSequence}`, from 0
/// to the session's revision. Sets the caller's own read position: the messages after it are
/// unread for them (marking unread moves it back). Nobody else's position changes.
pub(super) async fn read_position(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(session): Path<String>,
    req: Request,
) -> Response {
    put_read(&app, &session, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn put_read(app: &App, session: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "project.read").await?;
    let sid = uuid_param("sessionId", session)?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let read = records::revision_field(obj, "readSequence", &mut errors);
    input::check_keys(obj, &["readSequence"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let read = read.ok_or(Problem::Internal)?;
    let s = records::session(&mut ctx.tx, &sid, false).await?;
    if read > s.revision {
        return Err(input::invalid(vec![issue(
            "readSequence",
            "is after the session's last message",
        )]));
    }
    sqlx::query(
        "INSERT INTO cowork_session_preferences (tenant_id,company_id,session_id,user_id,read_sequence)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,auth.current_user_id(),$4)
         ON CONFLICT (tenant_id,session_id,user_id)
         DO UPDATE SET read_sequence=EXCLUDED.read_sequence,updated_at=now()",
    )
    .bind(&ctx.tenant)
    .bind(&s.company)
    .bind(&sid)
    .bind(read)
    .execute(&mut *ctx.tx)
    .await?;
    ctx.tx.commit().await?;
    Ok(Entity(json!({
        "sessionId": sid,
        "readSequence": read,
        "revision": s.revision,
        "unread": s.revision - read,
    }))
    .into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn list_query_is_strict() {
        let q = list_query("").ok().expect("parses");
        assert_eq!(
            (q.archived, q.limit, q.project.is_none()),
            (false, 20, true)
        );
        assert!(list_query("view=archived").ok().expect("parses").archived);
        for bad in [
            "view=all",
            "limit=0",
            "limit=51",
            "projectId=x",
            "cursor=",
            "q=x",
        ] {
            assert!(list_query(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn cursors_differ_by_view_project_and_caller() {
        let active = list_query("").ok().unwrap();
        let archived = list_query("view=archived").ok().unwrap();
        let a = list_scope("t", "u", "c", &active);
        assert_ne!(a, list_scope("t", "u", "c", &archived));
        assert_ne!(a, list_scope("t", "u2", "c", &active));
        assert_ne!(a, list_scope("t", "u", "c2", &active));
    }
}
