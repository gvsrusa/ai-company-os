//! Task pins: a writer attaches the exact revision their own preview reviewed (read, entry,
//! digest) to a task, once per Idempotency-Key. The database re-checks every match.
use super::super::change::Change;
use super::*;
use axum::{
    extract::{Path, Request, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};

macro_rules! pin_select {
    () => {
        "SELECT p.id::text, p.task_id::text, p.project_id::text, p.read_id::text,
    p.manifest_id::text, p.entry_id::text, p.name, p.size_bytes, p.digest, p.root_generation,
    p.pinned_by::text, p.idempotency_key, f.handle::text AS handle, f.label, f.status,
    f.generation AS current_generation, i.status AS installation_status,
    coalesce(g.revoked_at IS NULL, false) AS granted,
    to_char(p.created_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created
    FROM task_folder_pins p
    LEFT JOIN folder_roots f ON f.tenant_id = p.tenant_id AND f.id = p.root_id
    LEFT JOIN worker_installations i ON i.tenant_id = p.tenant_id AND i.id = p.installation_id
    LEFT JOIN project_folder_grants g ON g.tenant_id = p.tenant_id AND g.id = p.grant_id"
    };
}

/// Where the pinned revision stands now: the record never changes, its source may.
fn source_state(granted: bool, root: Option<&str>, installation: Option<&str>) -> &'static str {
    match (granted, root, installation) {
        (false, _, _) | (_, None, _) => "grant_revoked",
        (_, Some("replaced"), _) => "replaced",
        (_, _, Some("revoked")) => "installation_revoked",
        _ => "current",
    }
}

fn dto(r: &sqlx::postgres::PgRow) -> Result<Value, Problem> {
    Ok(json!({
        "id": r.try_get::<&str,_>("id")?,
        "taskId": r.try_get::<&str,_>("task_id")?,
        "projectId": r.try_get::<&str,_>("project_id")?,
        "readId": r.try_get::<&str,_>("read_id")?,
        "manifestId": r.try_get::<&str,_>("manifest_id")?,
        "entryId": r.try_get::<&str,_>("entry_id")?,
        "name": r.try_get::<&str,_>("name")?,
        "sizeBytes": r.try_get::<i64,_>("size_bytes")?,
        "digest": r.try_get::<&str,_>("digest")?,
        "rootHandle": r.try_get::<Option<&str>,_>("handle")?,
        "label": r.try_get::<Option<&str>,_>("label")?,
        "rootGeneration": r.try_get::<i32,_>("root_generation")?,
        "sourceState": source_state(
            r.try_get("granted")?,
            r.try_get("status")?,
            r.try_get("installation_status")?,
        ),
        "pinnedBy": r.try_get::<&str,_>("pinned_by")?,
        "createdAt": r.try_get::<&str,_>("created")?,
        // The record keeps name, size and digest for the task's life; the bytes stay on the
        // installation, whose snapshot may be pruned locally.
        "retention": "record_kept_bytes_on_installation",
    }))
}

async fn one(tx: &mut Tx, pin: &str) -> Result<Value, Problem> {
    let row = sqlx::query(concat!(pin_select!(), " WHERE p.id = $1::text::uuid"))
        .bind(pin)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Internal)?;
    dto(&row)
}

fn idempotency_key(headers: &HeaderMap) -> Result<String, Problem> {
    let key = headers
        .get("idempotency-key")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if (8..=128).contains(&key.len())
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
    {
        Ok(key.to_owned())
    } else {
        Err(Problem::InvalidInput(
            "Idempotency-Key is required: 8-128 characters of [A-Za-z0-9._:-].",
            json!([{"path":"Idempotency-Key","message":"required"}]),
        ))
    }
}

pub(super) async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(task): Path<String>,
    req: Request,
) -> Response {
    let rid = id.clone();
    let result = async move {
        let mut ctx = scope(&app, req.headers(), None, "task.write").await?;
        let task = uuid_param("taskId", &task)?;
        let key = idempotency_key(req.headers())?;
        let obj = input::object(&req)?;
        let mut errors = Vec::new();
        let read = uuid_field(obj, "readId", &mut errors);
        let entry = uuid_field(obj, "entryId", &mut errors);
        let digest = digest_field(obj, "digest", &mut errors);
        strict(obj, &["readId", "entryId", "digest"], &mut errors);
        let (Some(read), Some(entry), Some(digest)) = (read, entry, digest) else {
            return Err(input::invalid(errors));
        };
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        let (company, project): (String, String) = sqlx::query_as(
            "SELECT company_id::text, project_id::text FROM tasks WHERE id = $1::text::uuid",
        )
        .bind(&task)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
        // Serialize pins of one task so a replay sees the first answer.
        sqlx::query("SELECT pg_advisory_xact_lock(hashtext('task_folder_pins:' || $1))")
            .bind(&task)
            .execute(&mut *ctx.tx)
            .await?;
        let replay = sqlx::query(concat!(
            pin_select!(),
            " WHERE p.task_id = $1::text::uuid AND p.idempotency_key = $2"
        ))
        .bind(&task)
        .bind(&key)
        .fetch_optional(&mut *ctx.tx)
        .await?;
        if let Some(r) = replay {
            let same = r.try_get::<&str, _>("read_id")? == read
                && r.try_get::<&str, _>("entry_id")? == entry
                && r.try_get::<&str, _>("digest")? == digest
                && r.try_get::<&str, _>("pinned_by")? == ctx.user;
            if !same {
                return Err(Problem::KeyReuse);
            }
            let body = dto(&r)?;
            ctx.tx.commit().await?;
            return Ok(Entity(body).into_response());
        }
        // The caller's own read (reads are visible to their asker only).
        let r = sqlx::query(
            "SELECT r.kind, r.status, r.outcome, r.project_id::text, r.grant_id::text, r.grant_version,
                    r.root_id::text, r.root_generation, r.manifest_id::text, r.entry_id::text,
                    r.target_path, r.target_installation_id::text, r.pool_id::text,
                    r.result->>'digest' AS digest, (r.result->>'sizeBytes')::bigint AS size
               FROM folder_reads r WHERE r.id = $1::text::uuid AND r.actor_id = $2::text::uuid",
        )
        .bind(&read)
        .bind(&ctx.user)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
        if r.try_get::<&str, _>("kind")? != "preview"
            || r.try_get::<&str, _>("status")? != "completed"
            || !matches!(
                r.try_get::<Option<&str>, _>("outcome")?,
                Some("ready" | "truncated")
            )
        {
            return Err(read_problem(
                "folder_read_not_ready",
                "Only a completed preview of a file can be pinned; preview the file first.",
            ));
        }
        if r.try_get::<&str, _>("project_id")? != project
            || r.try_get::<Option<&str>, _>("entry_id")? != Some(entry.as_str())
            || r.try_get::<Option<&str>, _>("digest")? != Some(digest.as_str())
        {
            return Err(read_problem(
                "folder_pin_mismatch",
                "The pin does not match the preview you reviewed (another project, file or revision); nothing was pinned.",
            ));
        }
        let (grant, grant_version, root, generation): (String, i32, String, i32) = (
            r.try_get("grant_id")?,
            r.try_get("grant_version")?,
            r.try_get("root_id")?,
            r.try_get("root_generation")?,
        );
        let installation: String = r.try_get("target_installation_id")?;
        let current: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM project_folder_grants g
                 JOIN folder_roots f ON f.tenant_id = g.tenant_id AND f.id = g.root_id
                 JOIN worker_installations i ON i.tenant_id = f.tenant_id AND i.id = f.installation_id
                WHERE g.id = $1::text::uuid AND g.revoked_at IS NULL AND g.version = $2
                  AND f.id = $3::text::uuid AND f.status = 'active' AND f.generation = $4
                  AND f.installation_id = $5::text::uuid AND i.status = 'active')",
        )
        .bind(&grant)
        .bind(grant_version)
        .bind(&root)
        .bind(generation)
        .bind(&installation)
        .fetch_one(&mut *ctx.tx)
        .await?;
        if !current {
            return Err(read_problem(
                "folder_grant_changed",
                "The grant, folder or installation changed after your preview; preview the file again before pinning.",
            ));
        }
        let exists: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM task_folder_pins WHERE task_id = $1::text::uuid AND read_id = $2::text::uuid)",
        )
        .bind(&task)
        .bind(&read)
        .fetch_one(&mut *ctx.tx)
        .await?;
        if exists {
            return Err(read_problem(
                "folder_pin_exists",
                "This preview is already pinned to the task.",
            ));
        }
        let pin: String = sqlx::query_scalar(
            "INSERT INTO task_folder_pins (tenant_id, company_id, project_id, task_id, grant_id,
                grant_version, root_id, root_generation, installation_id, pool_id, read_id,
                manifest_id, entry_id, name, size_bytes, digest, idempotency_key, pinned_by)
             VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,$6,
                     $7::text::uuid,$8,$9::text::uuid,$10::text::uuid,$11::text::uuid,$12::text::uuid,
                     $13::text::uuid,$14,$15,$16,$17,$18::text::uuid)
             RETURNING id::text",
        )
        .bind(&ctx.tenant)
        .bind(&company)
        .bind(&project)
        .bind(&task)
        .bind(&grant)
        .bind(grant_version)
        .bind(&root)
        .bind(generation)
        .bind(&installation)
        .bind(r.try_get::<&str, _>("pool_id")?)
        .bind(&read)
        .bind(r.try_get::<Option<&str>, _>("manifest_id")?)
        .bind(&entry)
        .bind(r.try_get::<&str, _>("target_path")?)
        .bind(r.try_get::<Option<i64>, _>("size")?)
        .bind(&digest)
        .bind(&key)
        .bind(&ctx.user)
        .fetch_one(&mut *ctx.tx)
        .await?;
        Change {
            tenant: &ctx.tenant,
            user: &ctx.user,
            id: &rid,
            key: &pin,
            kind: "task_folder_pin",
            version: 1,
        }
        .record(
            &mut ctx.tx,
            "task_folder_pin.created",
            "TaskFolderPinned",
            // The file name stays out of activity; the digest identifies the revision.
            json!({"taskId":task,"digest":digest}),
            json!({"taskId":task,"projectId":project,"companyId":company,"digest":digest}),
        )
        .await?;
        let body = one(&mut ctx.tx, &pin).await?;
        ctx.tx.commit().await?;
        Ok((StatusCode::CREATED, Entity(body)).into_response())
    }
    .await;
    respond(&id, result)
}

pub(super) async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(task): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let task = uuid_param("taskId", &task)?;
        let exists: bool =
            sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM tasks WHERE id = $1::text::uuid)")
                .bind(&task)
                .fetch_one(&mut *ctx.tx)
                .await?;
        if !exists {
            return Err(Problem::Missing);
        }
        let rows = sqlx::query(concat!(
            pin_select!(),
            " WHERE p.task_id = $1::text::uuid ORDER BY p.created_at, p.id LIMIT 100"
        ))
        .bind(&task)
        .fetch_all(&mut *ctx.tx)
        .await?;
        let items = rows.iter().map(dto).collect::<Result<Vec<_>, _>>()?;
        ctx.tx.commit().await?;
        Ok(ok_json(json!({
            "taskId": task,
            "items": items,
            "pinPermitted": aicos_authz::can(&ctx.role, "task.write"),
        })))
    }
    .await;
    respond(&id, result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn source_state_reports_what_changed() {
        assert_eq!(
            source_state(true, Some("active"), Some("active")),
            "current"
        );
        assert_eq!(
            source_state(false, Some("active"), Some("active")),
            "grant_revoked"
        );
        assert_eq!(source_state(true, None, None), "grant_revoked");
        assert_eq!(
            source_state(true, Some("replaced"), Some("active")),
            "replaced"
        );
        assert_eq!(
            source_state(true, Some("active"), Some("revoked")),
            "installation_revoked"
        );
    }

    #[test]
    fn idempotency_key_is_required_and_bounded() {
        let mut h = HeaderMap::new();
        assert!(idempotency_key(&h).is_err());
        h.insert("idempotency-key", "short".parse().unwrap());
        assert!(idempotency_key(&h).is_err());
        h.insert("idempotency-key", "pin-0001:a".parse().unwrap());
        assert_eq!(idempotency_key(&h).ok().as_deref(), Some("pin-0001:a"));
    }
}
