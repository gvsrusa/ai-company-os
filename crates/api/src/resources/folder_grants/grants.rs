//! A project's read grants of registered roots: listed for every human role, changed by owners
//! and admins with the reviewed version (`If-Match: "0"` before the first grant).
use super::super::{change::Change, write};
use super::*;
use axum::{
    extract::{Path, Request, State},
    http::{HeaderMap, header},
    response::{IntoResponse, Response},
};

macro_rules! grant_select {
    () => {
        "SELECT g.id::text, g.project_id::text, g.version, g.revoked_at IS NULL AS active,
    f.handle::text, f.label, f.generation, f.status, f.installation_id::text,
    i.status AS installation_status,
    coalesce(i.status='active' AND i.last_seen_at > now() - interval '120 seconds', false) AS online,
    to_char(i.last_seen_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS seen,
    to_char(g.granted_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS granted,
    to_char(g.revoked_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS revoked
    FROM project_folder_grants g
    JOIN folder_roots f ON f.tenant_id = g.tenant_id AND f.id = g.root_id
    JOIN worker_installations i ON i.tenant_id = f.tenant_id AND i.id = f.installation_id"
    };
}

pub(super) fn dto(r: &sqlx::postgres::PgRow) -> Result<Value, Problem> {
    let active: bool = r.try_get("active")?;
    let root = root_state(r.try_get("status")?, r.try_get("installation_status")?);
    Ok(json!({
        "projectId": r.try_get::<&str,_>("project_id")?,
        "rootHandle": r.try_get::<&str,_>("handle")?,
        "label": r.try_get::<&str,_>("label")?,
        "generation": r.try_get::<i32,_>("generation")?,
        "version": r.try_get::<i32,_>("version")?,
        "access": "read",
        "state": if !active { "revoked" } else { root },
        "installationId": r.try_get::<&str,_>("installation_id")?,
        "online": r.try_get::<bool,_>("online")?,
        "lastSeenAt": r.try_get::<Option<&str>,_>("seen")?,
        "grantedAt": r.try_get::<&str,_>("granted")?,
        "revokedAt": r.try_get::<Option<&str>,_>("revoked")?,
    }))
}

pub(super) async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(project): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let project = uuid_param("projectId", &project)?;
        project_company(&mut ctx.tx, &project).await?;
        // A grant whose root is no longer visible to this person (replaced, or never granted to
        // a project now) is not listed for members and auditors.
        let rows = sqlx::query(concat!(
            grant_select!(),
            " WHERE g.project_id = $1::text::uuid
             ORDER BY g.revoked_at IS NULL DESC, f.label, f.handle LIMIT 100"
        ))
        .bind(&project)
        .fetch_all(&mut *ctx.tx)
        .await?;
        let items = rows.iter().map(dto).collect::<Result<Vec<_>, _>>()?;
        ctx.tx.commit().await?;
        Ok(ok_json(json!({
            "projectId": project,
            "items": items,
            "changePermitted": aicos_authz::can(&ctx.role, "policy.manage"),
            "pinPermitted": aicos_authz::can(&ctx.role, "task.write"),
            "previewDelivery": if preview_available() { "available" } else { "unavailable" },
        })))
    }
    .await;
    respond(&id, result)
}

async fn one(tx: &mut Tx, grant: &str) -> Result<Value, Problem> {
    let row = sqlx::query(concat!(grant_select!(), " WHERE g.id = $1::text::uuid"))
        .bind(grant)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Internal)?;
    dto(&row)
}

fn versioned(body: Value) -> Response {
    (
        [(header::ETAG, format!("\"{}\"", body["version"]))],
        Entity(body),
    )
        .into_response()
}

pub(super) async fn grant(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((project, handle)): Path<(String, String)>,
    req: Request,
) -> Response {
    let rid = id.clone();
    let result = async move {
        let mut ctx = scope(&app, req.headers(), None, "policy.manage").await?;
        let project = uuid_param("projectId", &project)?;
        let handle = handle_param(&handle)?;
        let expected = write::expected_or_zero(req.headers())?;
        let obj = input::object(&req)?;
        let mut errors = Vec::new();
        input::choice("access", obj.get("access"), &["read"], &mut errors);
        strict(obj, &["access"], &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        let company = project_company(&mut ctx.tx, &project).await?;
        let root = active_root(&mut ctx.tx, &company, &handle)
            .await?
            .ok_or(Problem::Missing)?;
        let root_id: String = root.try_get("id")?;
        if root.try_get::<&str, _>("installation_status")? != "active" {
            return Err(read_problem(
                "folder_root_inactive",
                "The installation that registered this folder is revoked; nothing was granted.",
            ));
        }
        let existing: Option<(String, i32, bool)> = sqlx::query_as(
            "SELECT id::text, version, revoked_at IS NULL FROM project_folder_grants
              WHERE project_id=$1::text::uuid AND root_id=$2::text::uuid FOR UPDATE",
        )
        .bind(&project)
        .bind(&root_id)
        .fetch_optional(&mut *ctx.tx)
        .await?;
        let stale = |v: i32| {
            Problem::PreconditionFailed(
                "Someone changed this folder's grant since you read it; nothing was changed. Reload to see it.",
                Some(v),
            )
        };
        let (grant, version, changed) = match existing {
            None if expected == 0 => {
                let grant: String = sqlx::query_scalar(
                    "INSERT INTO project_folder_grants (tenant_id, company_id, project_id, root_id, granted_by)
                     VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid)
                     RETURNING id::text",
                )
                .bind(&ctx.tenant)
                .bind(&company)
                .bind(&project)
                .bind(&root_id)
                .bind(&ctx.user)
                .fetch_one(&mut *ctx.tx)
                .await?;
                (grant, 1, true)
            }
            None => return Err(stale(0)),
            Some((_, v, _)) if i64::from(v) != expected => return Err(stale(v)),
            Some((g, v, true)) => (g, v, false),
            Some((g, v, false)) => {
                sqlx::query(
                    "UPDATE project_folder_grants SET version=$2, revoked_at=NULL, revoked_by=NULL,
                            granted_by=$3::text::uuid, granted_at=now()
                      WHERE id=$1::text::uuid",
                )
                .bind(&g)
                .bind(v + 1)
                .bind(&ctx.user)
                .execute(&mut *ctx.tx)
                .await?;
                (g, v + 1, true)
            }
        };
        if changed {
            Change {
                tenant: &ctx.tenant,
                user: &ctx.user,
                id: &rid,
                key: &grant,
                kind: "project_folder_grant",
                version,
            }
            .record(
                &mut ctx.tx,
                "project_folder_grant.granted",
                "ProjectFolderGrantChanged",
                json!({"projectId":project,"rootHandle":handle,"access":"read"}),
                json!({"projectId":project,"companyId":company,"rootHandle":handle,"access":"read","active":true}),
            )
            .await?;
        }
        let body = one(&mut ctx.tx, &grant).await?;
        ctx.tx.commit().await?;
        Ok(versioned(body))
    }
    .await;
    respond(&id, result)
}

pub(super) async fn revoke(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((project, handle)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "policy.manage").await?;
        let project = uuid_param("projectId", &project)?;
        let handle = handle_param(&handle)?;
        let expected = write::expected(&headers)?;
        let company = project_company(&mut ctx.tx, &project).await?;
        let (grant, version, active): (String, i32, bool) = sqlx::query_as(
            "SELECT g.id::text, g.version, g.revoked_at IS NULL FROM project_folder_grants g
               JOIN folder_roots f ON f.tenant_id = g.tenant_id AND f.id = g.root_id
              WHERE g.project_id=$1::text::uuid AND f.handle=$2::text::uuid
              ORDER BY f.status = 'active' DESC, g.granted_at DESC LIMIT 1 FOR UPDATE OF g",
        )
        .bind(&project)
        .bind(&handle)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
        if i64::from(version) != expected {
            return Err(Problem::PreconditionFailed(
                "Someone changed this folder's grant since you read it; nothing was revoked. Reload to see it.",
                Some(version),
            ));
        }
        if !active {
            return Err(read_problem(
                "folder_grant_revoked",
                "This project's grant of the folder is already revoked.",
            ));
        }
        sqlx::query(
            "UPDATE project_folder_grants SET version=$2, revoked_at=now(), revoked_by=$3::text::uuid
              WHERE id=$1::text::uuid",
        )
        .bind(&grant)
        .bind(version + 1)
        .bind(&ctx.user)
        .execute(&mut *ctx.tx)
        .await?;
        Change {
            tenant: &ctx.tenant,
            user: &ctx.user,
            id: &id,
            key: &grant,
            kind: "project_folder_grant",
            version: version + 1,
        }
        .record(
            &mut ctx.tx,
            "project_folder_grant.revoked",
            "ProjectFolderGrantChanged",
            json!({"projectId":project,"rootHandle":handle}),
            json!({"projectId":project,"companyId":company,"rootHandle":handle,"access":"read","active":false}),
        )
        .await?;
        let body = one(&mut ctx.tx, &grant).await?;
        ctx.tx.commit().await?;
        Ok(versioned(body))
    }
    .await;
    respond(&id, result)
}
