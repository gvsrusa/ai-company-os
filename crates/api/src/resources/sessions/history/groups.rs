//! The caller's named groups of sessions in one company. A group is personal, grants nothing and
//! shows only the member sessions the caller can still see.
use super::organize::GROUP_JSON;
use super::*;
use crate::resources::write;

static GROUP_ONE: LazyLock<String> = LazyLock::new(|| {
    format!(
        "SELECT {} FROM cowork_session_groups g WHERE g.id=$1::text::uuid",
        *GROUP_JSON
    )
});

async fn group_json(tx: &mut Tx, id: &str) -> Result<Value, Problem> {
    let raw: String = sqlx::query_scalar(GROUP_ONE.as_str())
        .bind(id)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)?;
    parse(&raw)
}

fn group_name<'a>(obj: &'a Map<String, Value>, errors: &mut Vec<Value>) -> Option<&'a str> {
    input::text(obj.get("name"), "name", 1, GROUP_NAME_MAX, errors)
}

/// Replaces a group's members with `ids` (already checked visible), in order.
async fn set_members(
    tx: &mut Tx,
    tenant: &str,
    company: &str,
    group: &str,
    ids: &[String],
) -> Result<(), Problem> {
    sqlx::query("DELETE FROM cowork_session_group_members WHERE group_id=$1::text::uuid")
        .bind(group)
        .execute(&mut **tx)
        .await?;
    for (position, sid) in ids.iter().enumerate() {
        sqlx::query(
            "INSERT INTO cowork_session_group_members (tenant_id,company_id,group_id,session_id,position)
             VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5)",
        )
        .bind(tenant)
        .bind(company)
        .bind(group)
        .bind(sid)
        .bind(position as i16)
        .execute(&mut **tx)
        .await?;
    }
    Ok(())
}

/// `POST /v1/companies/{company_id}/cowork-session-groups` (project.read):
/// `{name, clientGroupId, sessionIds?}`. The same `clientGroupId` again returns the group it made
/// (200); with another name it is refused (422). At most 50 groups per person and company.
pub(super) async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    req: Request,
) -> Response {
    create_group(&app, &company, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn create_group(app: &App, company: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "project.read").await?;
    let company = uuid_param("companyId", company)?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let name = group_name(obj, &mut errors);
    let client = records::uuid_field(obj, "clientGroupId", &mut errors);
    let ids = if obj.contains_key("sessionIds") {
        uuid_list(
            obj.get("sessionIds"),
            "sessionIds",
            0,
            GROUP_MEMBERS_MAX,
            &mut errors,
        )
    } else {
        Vec::new()
    };
    input::check_keys(obj, &["name", "clientGroupId", "sessionIds"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let (Some(name), Some(client)) = (name, client) else {
        return Err(Problem::Internal);
    };
    crate::resources::ensure_company(&mut ctx.tx, &company).await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
        .bind(format!("cowork-session-groups:{}:{}", ctx.tenant, ctx.user))
        .execute(&mut *ctx.tx)
        .await?;
    let existing: Option<(String, String, String)> = sqlx::query_as(
        "SELECT id::text,company_id::text,name FROM cowork_session_groups
          WHERE owner_id=auth.current_user_id() AND client_group_id=$1::text::uuid",
    )
    .bind(&client)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    if let Some((gid, c, n)) = existing {
        if c != company || n != name {
            return Err(Problem::KeyReuse);
        }
        let group = group_json(&mut ctx.tx, &gid).await?;
        ctx.tx.commit().await?;
        return Ok(Entity(json!({"group":group,"replayed":true})).into_response());
    }
    let count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM cowork_session_groups WHERE company_id=$1::text::uuid",
    )
    .bind(&company)
    .fetch_one(&mut *ctx.tx)
    .await?;
    if count >= GROUPS_MAX {
        return Err(Problem::ValidationDetail(
            format!(
                "You can keep at most {GROUPS_MAX} groups in one company. Nothing was created."
            ),
            json!([issue("name", "too many groups")]),
        ));
    }
    require_visible(&mut ctx.tx, &company, "sessionIds", &ids).await?;
    let gid: String = sqlx::query_scalar(
        "INSERT INTO cowork_session_groups (tenant_id,company_id,owner_id,client_group_id,name)
         VALUES ($1::text::uuid,$2::text::uuid,auth.current_user_id(),$3::text::uuid,$4)
         RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(&company)
    .bind(&client)
    .bind(name)
    .fetch_one(&mut *ctx.tx)
    .await?;
    set_members(&mut ctx.tx, &ctx.tenant, &company, &gid, &ids).await?;
    let group = group_json(&mut ctx.tx, &gid).await?;
    ctx.tx.commit().await?;
    Ok((
        StatusCode::CREATED,
        etag(1),
        Entity(json!({"group":group,"replayed":false})),
    )
        .into_response())
}

/// The caller's group `id`, locked, with its company and revision.
async fn locked(tx: &mut Tx, id: &str) -> Result<(String, i32), Problem> {
    sqlx::query_as(
        "SELECT company_id::text,revision FROM cowork_session_groups
          WHERE id=$1::text::uuid FOR UPDATE",
    )
    .bind(id)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(Problem::Missing)
}

const GROUP_STALE: &str =
    "This group was changed in another tab. Nothing changed: reload it and try again.";

/// `PATCH /v1/cowork-session-groups/{group_id}` (project.read, If-Match: the group revision):
/// `{name?, sessionIds?}`. `sessionIds` replaces the members (only sessions the caller can see in
/// the group's company); a member the caller can no longer see is dropped.
pub(super) async fn update(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(group): Path<String>,
    req: Request,
) -> Response {
    patch_group(&app, &group, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn patch_group(app: &App, group: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "project.read").await?;
    let gid = uuid_param("groupId", group)?;
    let expected = write::expected(req.headers())?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let name = obj
        .contains_key("name")
        .then(|| group_name(obj, &mut errors))
        .flatten();
    let ids = obj.contains_key("sessionIds").then(|| {
        uuid_list(
            obj.get("sessionIds"),
            "sessionIds",
            0,
            GROUP_MEMBERS_MAX,
            &mut errors,
        )
    });
    input::check_keys(obj, &["name", "sessionIds"], &mut errors);
    if errors.is_empty() && name.is_none() && ids.is_none() {
        errors.push(issue("(body)", "Change the name, the sessions or both"));
    }
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let (company, revision) = locked(&mut ctx.tx, &gid).await?;
    if i64::from(revision) != expected {
        return Err(Problem::PreconditionFailed(GROUP_STALE, Some(revision)));
    }
    if let Some(ids) = &ids {
        require_visible(&mut ctx.tx, &company, "sessionIds", ids).await?;
        set_members(&mut ctx.tx, &ctx.tenant, &company, &gid, ids).await?;
    }
    sqlx::query(
        "UPDATE cowork_session_groups SET name=coalesce($2,name),revision=revision+1,updated_at=now()
          WHERE id=$1::text::uuid",
    )
    .bind(&gid)
    .bind(name)
    .execute(&mut *ctx.tx)
    .await?;
    let body = group_json(&mut ctx.tx, &gid).await?;
    ctx.tx.commit().await?;
    Ok((etag(i64::from(revision) + 1), Entity(body)).into_response())
}

/// `DELETE /v1/cowork-session-groups/{group_id}` (project.read, If-Match): removes the group, never
/// its sessions.
pub(super) async fn remove(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(group): Path<String>,
    headers: HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let gid = uuid_param("groupId", &group)?;
        let expected = write::expected(&headers)?;
        let (_, revision) = locked(&mut ctx.tx, &gid).await?;
        if i64::from(revision) != expected {
            return Err(Problem::PreconditionFailed(GROUP_STALE, Some(revision)));
        }
        sqlx::query("DELETE FROM cowork_session_groups WHERE id=$1::text::uuid")
            .bind(&gid)
            .execute(&mut *ctx.tx)
            .await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(StatusCode::NO_CONTENT.into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}
