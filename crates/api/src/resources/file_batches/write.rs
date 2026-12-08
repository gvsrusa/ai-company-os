//! The three write decisions an owner or admin makes: opt one installation in as a dedicated
//! host, and grant a project `stage` and `publish` for one root of it, each separately.
use super::super::{change::Change, write as versions};
use super::*;
use axum::{
    extract::{Path, Request, State},
    response::Response,
};

macro_rules! grant_select {
    () => {
        "SELECT g.id::text, g.project_id::text, pr.name AS project_name, g.capability, g.version,
    g.revoked_at IS NULL AS active, g.installation_id::text, f.handle::text, f.label, f.status,
    i.status AS installation_status,
    coalesce((SELECT w.enabled FROM folder_write_installations w
               WHERE w.tenant_id = g.tenant_id AND w.installation_id = g.installation_id), false)
      AS dedicated,
    to_char(g.granted_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS granted,
    to_char(g.revoked_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS revoked
    FROM project_folder_write_grants g
    JOIN projects pr ON pr.tenant_id = g.tenant_id AND pr.id = g.project_id
    JOIN folder_roots f ON f.tenant_id = g.tenant_id AND f.id = g.root_id
    JOIN worker_installations i ON i.tenant_id = g.tenant_id AND i.id = g.installation_id"
    };
}

pub(super) async fn settings(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "policy.manage").await?;
        let company = uuid_param("companyId", &company)?;
        super::super::ensure_company(&mut ctx.tx, &company).await?;
        let installations = sqlx::query(
            "SELECT i.id::text, i.pool_id::text, p.name AS pool_name, i.status,
                    coalesce(i.status='active' AND i.last_seen_at > now() - interval '120 seconds', false) AS online,
                    coalesce(w.enabled, false) AS dedicated, coalesce(w.version, 0) AS version
               FROM worker_installations i
               JOIN worker_pools p ON p.tenant_id = i.tenant_id AND p.id = i.pool_id
               LEFT JOIN folder_write_installations w
                 ON w.tenant_id = i.tenant_id AND w.installation_id = i.id
              WHERE i.company_id = $1::text::uuid AND (i.status = 'active' OR w.enabled)
              ORDER BY p.name, i.created_at, i.id LIMIT 200"
        )
        .bind(&company)
        .fetch_all(&mut *ctx.tx)
        .await?
        .iter()
        .map(|r| {
            Ok(json!({
                "installationId": r.try_get::<&str,_>("id")?,
                "poolId": r.try_get::<&str,_>("pool_id")?,
                "poolName": r.try_get::<&str,_>("pool_name")?,
                "status": r.try_get::<&str,_>("status")?,
                "online": r.try_get::<bool,_>("online")?,
                "dedicated": r.try_get::<bool,_>("dedicated")?,
                "version": r.try_get::<i32,_>("version")?,
            }))
        })
        .collect::<Result<Vec<_>, Problem>>()?;
        let grants = sqlx::query(concat!(
            grant_select!(),
            " WHERE g.company_id = $1::text::uuid
             ORDER BY pr.name, f.label, g.capability LIMIT 400"
        ))
        .bind(&company)
        .fetch_all(&mut *ctx.tx)
        .await?
        .iter()
        .map(dto)
        .collect::<Result<Vec<_>, _>>()?;
        ctx.tx.commit().await?;
        Ok(ok_json(json!({
            "companyId": company,
            "writeBack": availability(),
            "installations": installations,
            "grants": grants,
        })))
    }
    .await;
    respond(&id, result)
}

pub(super) async fn opt_in(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((company, installation)): Path<(String, String)>,
    req: Request,
) -> Response {
    let rid = id.clone();
    let result = async move {
        let mut ctx = scope(&app, req.headers(), None, "policy.manage").await?;
        let company = uuid_param("companyId", &company)?;
        let installation = uuid_param("installationId", &installation)?;
        let expected = versions::expected_or_zero(req.headers())?;
        let obj = input::object(&req)?;
        let mut errors = Vec::new();
        let dedicated = obj.get("dedicated").and_then(Value::as_bool);
        if dedicated.is_none() {
            errors.push(issue(
                "dedicated",
                &format!(
                    "Invalid input: expected boolean, received {}",
                    type_name(obj.get("dedicated"))
                ),
            ));
        }
        input::check_keys(obj, &["dedicated"], &mut errors);
        let Some(dedicated) = dedicated.filter(|_| errors.is_empty()) else {
            return Err(input::invalid(errors));
        };
        let (pool, status): (String, String) = sqlx::query_as(
            "SELECT pool_id::text, status FROM worker_installations
              WHERE id = $1::text::uuid AND company_id = $2::text::uuid",
        )
        .bind(&installation)
        .bind(&company)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
        let existing: Option<(String, i32, bool)> = sqlx::query_as(
            "SELECT id::text, version, enabled FROM folder_write_installations
              WHERE installation_id = $1::text::uuid FOR UPDATE",
        )
        .bind(&installation)
        .fetch_optional(&mut *ctx.tx)
        .await?;
        let stale = |v: i32| {
            Problem::PreconditionFailed(
                "Someone changed this installation's write setting since you read it; nothing changed. Reload to see it.",
                Some(v),
            )
        };
        if dedicated && status != "active" {
            return Err(coded(
                "folder_root_inactive",
                "This installation is revoked; it cannot be opted in.",
            ));
        }
        let (key, version, changed) = match existing {
            None if expected != 0 => return Err(stale(0)),
            None if !dedicated => (String::new(), 0, false),
            None => {
                let key: String = sqlx::query_scalar(
                    "INSERT INTO folder_write_installations (tenant_id, company_id, pool_id, installation_id, changed_by)
                     VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid)
                     RETURNING id::text",
                )
                .bind(&ctx.tenant)
                .bind(&company)
                .bind(&pool)
                .bind(&installation)
                .bind(&ctx.user)
                .fetch_one(&mut *ctx.tx)
                .await?;
                (key, 1, true)
            }
            Some((_, v, _)) if i64::from(v) != expected => return Err(stale(v)),
            Some((k, v, on)) if on == dedicated => (k, v, false),
            Some((k, v, _)) => {
                sqlx::query(
                    "UPDATE folder_write_installations
                        SET version = $2, enabled = $3, changed_by = $4::text::uuid, changed_at = now()
                      WHERE id = $1::text::uuid",
                )
                .bind(&k)
                .bind(v + 1)
                .bind(dedicated)
                .bind(&ctx.user)
                .execute(&mut *ctx.tx)
                .await?;
                (k, v + 1, true)
            }
        };
        if changed {
            Change {
                tenant: &ctx.tenant,
                user: &ctx.user,
                id: &rid,
                key: &key,
                kind: "folder_write_installation",
                version,
            }
            .record(
                &mut ctx.tx,
                if dedicated {
                    "folder_write_installation.enabled"
                } else {
                    "folder_write_installation.disabled"
                },
                "FolderWriteInstallationChanged",
                json!({"installationId": installation, "dedicated": dedicated}),
                json!({"companyId": company, "installationId": installation, "dedicated": dedicated}),
            )
            .await?;
        }
        ctx.tx.commit().await?;
        Ok(versions::versioned(json!({
            "installationId": installation,
            "dedicated": dedicated,
            "version": version,
        })))
    }
    .await;
    respond(&id, result)
}

/// Where a write grant stands now.
pub(super) fn grant_state(
    active: bool,
    root: &str,
    installation: &str,
    dedicated: bool,
) -> &'static str {
    match (active, root, installation, dedicated) {
        (false, ..) => "revoked",
        (_, "replaced", ..) => "replaced",
        (_, _, "revoked", _) => "installation_revoked",
        (.., false) => "not_dedicated",
        _ => "active",
    }
}

fn dto(r: &sqlx::postgres::PgRow) -> Result<Value, Problem> {
    Ok(json!({
        "projectId": r.try_get::<&str,_>("project_id")?,
        "projectName": r.try_get::<&str,_>("project_name")?,
        "rootHandle": r.try_get::<&str,_>("handle")?,
        "label": r.try_get::<&str,_>("label")?,
        "capability": r.try_get::<&str,_>("capability")?,
        "installationId": r.try_get::<&str,_>("installation_id")?,
        "version": r.try_get::<i32,_>("version")?,
        "state": grant_state(
            r.try_get("active")?,
            r.try_get("status")?,
            r.try_get("installation_status")?,
            r.try_get("dedicated")?,
        ),
        "grantedAt": r.try_get::<&str,_>("granted")?,
        "revokedAt": r.try_get::<Option<&str>,_>("revoked")?,
    }))
}

fn capability_param(value: &str) -> Result<&'static str, Problem> {
    match value {
        "stage" => Ok("stage"),
        "publish" => Ok("publish"),
        _ => Err(Problem::ValidationDetail(
            "capability must be stage or publish".into(),
            json!([{"path":"capability","message":"must be stage or publish"}]),
        )),
    }
}

async fn one(tx: &mut Tx, grant: &str) -> Result<Value, Problem> {
    let row = sqlx::query(concat!(grant_select!(), " WHERE g.id = $1::text::uuid"))
        .bind(grant)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Internal)?;
    dto(&row)
}

pub(super) async fn grant(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((project, handle, capability)): Path<(String, String, String)>,
    req: Request,
) -> Response {
    let rid = id.clone();
    let result = async move {
        let mut ctx = scope(&app, req.headers(), None, "policy.manage").await?;
        let project = uuid_param("projectId", &project)?;
        let handle = handle_param(&handle)?;
        let capability = capability_param(&capability)?;
        let expected = versions::expected_or_zero(req.headers())?;
        let obj = input::object(&req)?;
        let mut errors = Vec::new();
        let named = uuid_field(obj, "installationId", &mut errors);
        input::check_keys(obj, &["installationId"], &mut errors);
        let Some(named) = named.filter(|_| errors.is_empty()) else {
            return Err(input::invalid(errors));
        };
        let company = project_company(&mut ctx.tx, &project).await?;
        let root = active_root(&mut ctx.tx, &company, &handle)
            .await?
            .ok_or(Problem::Missing)?;
        let root_id: String = root.try_get("id")?;
        let installation: String = root.try_get("installation_id")?;
        if named != installation {
            return Err(coded(
                "installation_mismatch",
                "That installation does not hold this folder; a write grant names the folder's own installation.",
            ));
        }
        if root.try_get::<&str, _>("installation_status")? != "active" {
            return Err(coded(
                "folder_root_inactive",
                "The installation that registered this folder is revoked; nothing was granted.",
            ));
        }
        if !root.try_get::<bool, _>("dedicated")? {
            return Err(coded(
                "folder_write_not_dedicated",
                "This installation is not opted in as a dedicated host; shared or read-only installations never change customer folders.",
            ));
        }
        let read: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM project_folder_grants WHERE project_id=$1::text::uuid
                             AND root_id=$2::text::uuid AND revoked_at IS NULL)",
        )
        .bind(&project)
        .bind(&root_id)
        .fetch_one(&mut *ctx.tx)
        .await?;
        if !read {
            return Err(coded(
                "folder_grant_revoked",
                "The project has no read grant of this folder; grant reading first.",
            ));
        }
        let existing: Option<(String, i32, bool)> = sqlx::query_as(
            "SELECT id::text, version, revoked_at IS NULL FROM project_folder_write_grants
              WHERE project_id=$1::text::uuid AND root_id=$2::text::uuid AND capability=$3 FOR UPDATE",
        )
        .bind(&project)
        .bind(&root_id)
        .bind(capability)
        .fetch_optional(&mut *ctx.tx)
        .await?;
        let stale = |v: i32| {
            Problem::PreconditionFailed(
                "Someone changed this write grant since you read it; nothing changed. Reload to see it.",
                Some(v),
            )
        };
        let (grant, version, changed) = match existing {
            None if expected == 0 => {
                let g: String = sqlx::query_scalar(
                    "INSERT INTO project_folder_write_grants (tenant_id, company_id, project_id, root_id,
                        pool_id, installation_id, capability, granted_by)
                     VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,
                             $6::text::uuid,$7,$8::text::uuid)
                     RETURNING id::text",
                )
                .bind(&ctx.tenant)
                .bind(&company)
                .bind(&project)
                .bind(&root_id)
                .bind(root.try_get::<&str, _>("pool_id")?)
                .bind(&installation)
                .bind(capability)
                .bind(&ctx.user)
                .fetch_one(&mut *ctx.tx)
                .await?;
                (g, 1, true)
            }
            None => return Err(stale(0)),
            Some((_, v, _)) if i64::from(v) != expected => return Err(stale(v)),
            Some((g, v, true)) => (g, v, false),
            Some((g, v, false)) => {
                sqlx::query(
                    "UPDATE project_folder_write_grants SET version=$2, revoked_at=NULL, revoked_by=NULL,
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
                kind: "project_folder_write_grant",
                version,
            }
            .record(
                &mut ctx.tx,
                "project_folder_write_grant.granted",
                "ProjectFolderWriteGrantChanged",
                json!({"projectId": project, "rootHandle": handle, "capability": capability}),
                json!({"projectId": project, "companyId": company, "rootHandle": handle,
                       "capability": capability, "active": true}),
            )
            .await?;
        }
        let body = one(&mut ctx.tx, &grant).await?;
        ctx.tx.commit().await?;
        Ok(versions::versioned(body))
    }
    .await;
    respond(&id, result)
}

pub(super) async fn revoke(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((project, handle, capability)): Path<(String, String, String)>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "policy.manage").await?;
        let project = uuid_param("projectId", &project)?;
        let handle = handle_param(&handle)?;
        let capability = capability_param(&capability)?;
        let expected = versions::expected(&headers)?;
        let company = project_company(&mut ctx.tx, &project).await?;
        let (grant, version, active): (String, i32, bool) = sqlx::query_as(
            "SELECT g.id::text, g.version, g.revoked_at IS NULL FROM project_folder_write_grants g
               JOIN folder_roots f ON f.tenant_id = g.tenant_id AND f.id = g.root_id
              WHERE g.project_id=$1::text::uuid AND f.handle=$2::text::uuid AND g.capability=$3
              ORDER BY f.status = 'active' DESC, g.granted_at DESC LIMIT 1 FOR UPDATE OF g",
        )
        .bind(&project)
        .bind(&handle)
        .bind(capability)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
        if i64::from(version) != expected {
            return Err(Problem::PreconditionFailed(
                "Someone changed this write grant since you read it; nothing was revoked. Reload to see it.",
                Some(version),
            ));
        }
        if !active {
            return Err(coded(
                "folder_grant_revoked",
                "This write grant is already revoked.",
            ));
        }
        sqlx::query(
            "UPDATE project_folder_write_grants SET version=$2, revoked_at=now(), revoked_by=$3::text::uuid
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
            kind: "project_folder_write_grant",
            version: version + 1,
        }
        .record(
            &mut ctx.tx,
            "project_folder_write_grant.revoked",
            "ProjectFolderWriteGrantChanged",
            json!({"projectId": project, "rootHandle": handle, "capability": capability}),
            json!({"projectId": project, "companyId": company, "rootHandle": handle,
                   "capability": capability, "active": false}),
        )
        .await?;
        let body = one(&mut ctx.tx, &grant).await?;
        ctx.tx.commit().await?;
        Ok(versions::versioned(body))
    }
    .await;
    respond(&id, result)
}

#[cfg(test)]
mod tests {
    #[test]
    fn grant_states_name_every_reason_a_grant_does_not_work() {
        use super::grant_state as s;
        assert_eq!(s(true, "active", "active", true), "active");
        assert_eq!(s(false, "active", "active", true), "revoked");
        assert_eq!(s(true, "replaced", "active", true), "replaced");
        assert_eq!(s(true, "active", "revoked", true), "installation_revoked");
        assert_eq!(s(true, "active", "active", false), "not_dedicated");
    }
}
