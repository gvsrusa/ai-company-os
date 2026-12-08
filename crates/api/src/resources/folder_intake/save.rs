//! Saving pinned files to the project folder and copying files between granted roots: each is a
//! separate reviewed file batch (ADR-0226) staged by the destination root's installation, never a
//! direct write. A copy never removes its source; removing it is a separately reviewed delete.
use super::super::change::Change;
use super::*;
use axum::{
    extract::{Path, Request, State},
    response::{IntoResponse, Response},
};

fn write_back() -> Result<(), Problem> {
    if super::super::file_batches::write_back_available() {
        Ok(())
    } else {
        Err(coded(
            "folder_write_unavailable",
            "Writing to private folders is not qualified on this deployment; nothing was staged.",
        ))
    }
}

fn stage_required() -> Problem {
    Problem::Refused(
        StatusCode::FORBIDDEN,
        "folder_write_grant_required",
        "The project has no current stage grant for this folder; an owner or admin grants it."
            .into(),
    )
}

struct Batch<'a> {
    tenant: &'a str,
    company: &'a str,
    project: &'a str,
    root: &'a GrantedRoot,
    title: &'a str,
    key: &'a str,
    user: &'a str,
    grant: (String, i32),
}

/// Inserts the batch and its stage attempt (the root's installation stages it within 5 minutes).
async fn insert_batch(tx: &mut Tx, b: &Batch<'_>) -> Result<String, Problem> {
    let batch: String = sqlx::query_scalar(
        "INSERT INTO file_batches (tenant_id, company_id, project_id, root_id, root_generation,
            pool_id, installation_id, title, idempotency_key, created_by)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6::text::uuid,
                 $7::text::uuid,$8,$9,$10::text::uuid)
         RETURNING id::text",
    )
    .bind(b.tenant)
    .bind(b.company)
    .bind(b.project)
    .bind(&b.root.root)
    .bind(b.root.generation)
    .bind(&b.root.pool)
    .bind(&b.root.installation)
    .bind(b.title)
    .bind(b.key)
    .bind(b.user)
    .fetch_one(&mut **tx)
    .await?;
    Ok(batch)
}

async fn insert_stage(tx: &mut Tx, b: &Batch<'_>, batch: &str) -> Result<(), Problem> {
    sqlx::query(
        "INSERT INTO file_batch_attempts (tenant_id, company_id, project_id, batch_id, number, kind,
            actor_id, grant_id, grant_version, root_id, root_generation, pool_id, installation_id,
            prior_status, expires_at)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,1,'stage',
                 $5::text::uuid,$6::text::uuid,$7,$8::text::uuid,$9,$10::text::uuid,$11::text::uuid,
                 'staging', now() + interval '5 minutes')",
    )
    .bind(b.tenant)
    .bind(b.company)
    .bind(b.project)
    .bind(batch)
    .bind(b.user)
    .bind(&b.grant.0)
    .bind(b.grant.1)
    .bind(&b.root.root)
    .bind(b.root.generation)
    .bind(&b.root.pool)
    .bind(&b.root.installation)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// The batch a key already produced, when it did.
async fn replayed(tx: &mut Tx, project: &str, key: &str) -> Result<Option<String>, Problem> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext('file_batches:' || $1 || ':' || $2))")
        .bind(project)
        .bind(key)
        .execute(&mut **tx)
        .await?;
    Ok(sqlx::query_scalar(
        "SELECT id::text FROM file_batches WHERE project_id=$1::text::uuid AND idempotency_key=$2",
    )
    .bind(project)
    .bind(key)
    .fetch_optional(&mut **tx)
    .await?)
}

/// The canonical text of a batch's request, to tell a replay from a reuse of the key.
async fn stored_request(tx: &mut Tx, batch: &str) -> Result<String, Problem> {
    let rows = sqlx::query(
        "SELECT b.title, o.kind, o.sources, o.destination, o.intake_item_id::text,
                (SELECT s.handle::text FROM folder_roots s
                  WHERE s.tenant_id = o.tenant_id AND s.id = o.source_root_id) AS source_handle
           FROM file_batch_operations o
           JOIN file_batches b ON b.tenant_id = o.tenant_id AND b.id = o.batch_id
          WHERE o.batch_id = $1::text::uuid ORDER BY o.ordinal",
    )
    .bind(batch)
    .fetch_all(&mut **tx)
    .await?;
    let mut t = String::new();
    for r in &rows {
        t += &format!(
            "{}\t{}\t{}\t{}\t{}\t{}\n",
            r.try_get::<&str, _>("title")?,
            r.try_get::<&str, _>("kind")?,
            r.try_get::<Vec<String>, _>("sources")?.join("\t"),
            r.try_get::<Option<&str>, _>("destination")?.unwrap_or(""),
            r.try_get::<Option<&str>, _>("intake_item_id")?
                .unwrap_or(""),
            r.try_get::<Option<&str>, _>("source_handle")?.unwrap_or(""),
        );
    }
    Ok(t)
}

fn staged(status: StatusCode, batch: &str, intake: Option<&str>) -> Response {
    (
        status,
        Entity(json!({"batchId": batch, "intakeId": intake})),
    )
        .into_response()
}

// ------------------------------------------------------------------ save to project folder

/// Stage the pinned files of an intake as `import` operations of a separate reviewed batch on
/// the intake's root. Publication then follows ADR-0226 (review, typed confirmation, receipts).
pub(super) async fn save(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(intake): Path<String>,
    req: Request,
) -> Response {
    let rid = id.clone();
    let result = async move {
        let mut ctx = scope(&app, req.headers(), None, "task.write").await?;
        let intake = uuid_param("intakeId", &intake)?;
        let key = idempotency_key(req.headers())?;
        let obj = input::object(&req)?;
        let mut errors = Vec::new();
        let title = string_field(obj, "title", &mut errors).map(str::to_owned);
        if title.as_deref().is_some_and(|t| !title_ok(t)) {
            errors.push(issue(
                "title",
                "1-120 characters, no control characters or surrounding spaces",
            ));
        }
        let destination = string_field(obj, "destination", &mut errors).map(str::to_owned);
        if destination.as_deref().is_some_and(|d| !directory_ok(d)) {
            errors.push(issue("destination", "A directory inside the folder"));
        }
        let selected: Option<Vec<String>> = match obj.get("items") {
            None => None,
            Some(Value::Array(a)) if (1..=ITEMS).contains(&a.len()) => Some(
                a.iter()
                    .enumerate()
                    .filter_map(|(n, v)| uuid_value(Some(v), &format!("items.{n}"), &mut errors))
                    .collect(),
            ),
            Some(_) => {
                errors.push(issue("items", &format!("1-{ITEMS} item ids")));
                None
            }
        };
        input::check_keys(obj, &["title", "destination", "items"], &mut errors);
        let (Some(title), Some(destination)) = (title, destination) else {
            return Err(input::invalid(errors));
        };
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        write_back()?;
        let n = sqlx::query(
            "SELECT n.project_id::text, n.company_id::text, n.destination, n.batch_id::text,
                    f.handle::text, n.root_id::text, n.root_generation, n.installation_id::text,
                    coalesce(public.folder_intake_grant_current(n.tenant_id, n.grant_id, n.grant_version,
                        n.root_id, n.root_generation, n.installation_id), false) AS current
               FROM folder_intakes n
               LEFT JOIN folder_roots f ON f.tenant_id = n.tenant_id AND f.id = n.root_id
              WHERE n.id = $1::text::uuid FOR UPDATE OF n",
        )
        .bind(&intake)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
        let project: String = n.try_get("project_id")?;
        let company: String = n.try_get("company_id")?;
        if let Some(batch) = replayed(&mut ctx.tx, &project, &key).await? {
            if n.try_get::<Option<&str>, _>("batch_id")? != Some(batch.as_str()) {
                return Err(Problem::KeyReuse);
            }
            ctx.tx.commit().await?;
            return Ok(staged(StatusCode::OK, &batch, Some(&intake)));
        }
        if n.try_get::<Option<&str>, _>("batch_id")?.is_some() {
            return Err(coded(
                "folder_intake_saved",
                "This intake was already saved to the project folder; review that batch.",
            ));
        }
        if let Some(reviewed) = n.try_get::<Option<&str>, _>("destination")?
            && reviewed != destination
        {
            return Err(coded(
                "folder_intake_destination_changed",
                "The destination is not the one reviewed when the files were declared; nothing was staged.",
            ));
        }
        let (Some(handle), true) = (
            n.try_get::<Option<String>, _>("handle")?,
            n.try_get::<bool, _>("current")?,
        ) else {
            return Err(coded(
                "folder_grant_changed",
                "The grant, folder or installation changed since the files were pinned; nothing was staged.",
            ));
        };
        let root = granted_root(&mut ctx.tx, &project, &handle)
            .await?
            .filter(|r| {
                r.root == n.try_get::<String, _>("root_id").unwrap_or_default()
                    && Some(r.generation) == n.try_get::<i32, _>("root_generation").ok()
            })
            .ok_or_else(|| {
                coded(
                    "folder_grant_changed",
                    "The folder was reconfigured since the files were pinned; nothing was staged.",
                )
            })?;
        let Some(grant) = stage_grant(&mut ctx.tx, &project, &root.root).await? else {
            return Err(stage_required());
        };
        if !capabilities(&mut ctx.tx, &root.installation)
            .await?
            .iter()
            .any(|c| c == "batch-ops-v2")
        {
            return Err(unsupported("saving files to the project folder"));
        }
        let items = sqlx::query(
            "SELECT id::text, name, state FROM folder_intake_items
              WHERE intake_id = $1::text::uuid ORDER BY ordinal FOR UPDATE",
        )
        .bind(&intake)
        .fetch_all(&mut *ctx.tx)
        .await?;
        let mut chosen = Vec::new();
        for r in &items {
            let item: String = r.try_get("id")?;
            let state: String = r.try_get("state")?;
            let wanted = selected.as_ref().is_none_or(|s| s.contains(&item));
            if !wanted {
                continue;
            }
            if state != "pinned" {
                if selected.is_some() {
                    return Err(coded(
                        "folder_intake_item_state",
                        "Only pinned files can be saved; a selected file is not pinned.",
                    ));
                }
                continue;
            }
            let name: String = r.try_get("name")?;
            let to = join(&destination, &name);
            if !path_ok(&to) {
                return Err(Problem::ValidationDetail(
                    "A destination path is longer than 300 characters.".into(),
                    json!([{"path":"destination","message":"too long"}]),
                ));
            }
            chosen.push((item, name, to));
        }
        if let Some(s) = &selected
            && s.len() != chosen.len()
        {
            return Err(Problem::Missing);
        }
        if chosen.is_empty() {
            return Err(coded(
                "folder_intake_item_state",
                "No file of this intake is pinned yet; nothing was staged.",
            ));
        }
        let b = Batch {
            tenant: &ctx.tenant,
            company: &company,
            project: &project,
            root: &root,
            title: &title,
            key: &key,
            user: &ctx.user,
            grant,
        };
        let batch = insert_batch(&mut ctx.tx, &b).await?;
        for (n, (item, name, to)) in chosen.iter().enumerate() {
            let op: String = sqlx::query_scalar(
                "INSERT INTO file_batch_operations (tenant_id, batch_id, ordinal, kind, sources,
                    destination, intake_item_id)
                 VALUES ($1::text::uuid,$2::text::uuid,$3,'import',$4,$5,$6::text::uuid)
                 RETURNING id::text",
            )
            .bind(&ctx.tenant)
            .bind(&batch)
            .bind(n as i32 + 1)
            .bind(vec![name.clone()])
            .bind(to)
            .bind(item)
            .fetch_one(&mut *ctx.tx)
            .await?;
            sqlx::query(
                "UPDATE folder_intake_items SET batch_id = $2::text::uuid, operation_id = $3::text::uuid,
                        updated_at = now()
                  WHERE id = $1::text::uuid",
            )
            .bind(item)
            .bind(&batch)
            .bind(&op)
            .execute(&mut *ctx.tx)
            .await?;
        }
        insert_stage(&mut ctx.tx, &b, &batch).await?;
        sqlx::query("UPDATE folder_intakes SET batch_id = $2::text::uuid WHERE id = $1::text::uuid")
            .bind(&intake)
            .bind(&batch)
            .execute(&mut *ctx.tx)
            .await?;
        Change {
            tenant: &ctx.tenant,
            user: &ctx.user,
            id: &rid,
            key: &batch,
            kind: "file_batch",
            version: 1,
        }
        .record(
            &mut ctx.tx,
            "file_batch.staged",
            "FileBatchChanged",
            json!({"projectId": project, "rootHandle": handle, "operations": chosen.len(), "intakeId": intake}),
            json!({"projectId": project, "companyId": company, "rootHandle": handle,
                   "status": "staging", "operations": chosen.len(), "intakeId": intake}),
        )
        .await?;
        ctx.tx.commit().await?;
        Ok(staged(StatusCode::ACCEPTED, &batch, Some(&intake)))
    }
    .await;
    respond(&id, result)
}

// ------------------------------------------------------------------ copy

fn root_path(
    obj: &Map<String, Value>,
    field: &str,
    errors: &mut Vec<Value>,
) -> Option<(String, String)> {
    let Some(o) = obj.get(field).and_then(Value::as_object) else {
        errors.push(issue(field, "Expected {rootHandle, path}"));
        return None;
    };
    input::check_keys(o, &["rootHandle", "path"], errors);
    let handle = uuid_value(o.get("rootHandle"), &format!("{field}.rootHandle"), errors);
    let path = o.get("path").and_then(Value::as_str).filter(|p| path_ok(p));
    if path.is_none() {
        errors.push(issue(
            &format!("{field}.path"),
            "A relative path inside the folder",
        ));
    }
    Some((handle?, path?.to_owned()))
}

/// Copy one file within a root or to another root of the same installation, as a reviewed batch
/// on the destination root. Both read grants are checked now and pinned in the batch.
pub(super) async fn copy(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(project): Path<String>,
    req: Request,
) -> Response {
    let rid = id.clone();
    let result = async move {
        let mut ctx = scope(&app, req.headers(), None, "task.write").await?;
        let project = uuid_param("projectId", &project)?;
        let key = idempotency_key(req.headers())?;
        let obj = input::object(&req)?;
        let mut errors = Vec::new();
        let title = string_field(obj, "title", &mut errors).map(str::to_owned);
        if title.as_deref().is_some_and(|t| !title_ok(t)) {
            errors.push(issue(
                "title",
                "1-120 characters, no control characters or surrounding spaces",
            ));
        }
        input::choice("kind", obj.get("kind"), &["copy"], &mut errors);
        let source = root_path(obj, "source", &mut errors);
        let dest = root_path(obj, "destination", &mut errors);
        input::check_keys(obj, &["title", "kind", "source", "destination"], &mut errors);
        let (Some(title), Some(source), Some(dest)) = (title, source, dest) else {
            return Err(input::invalid(errors));
        };
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        write_back()?;
        let company = project_company(&mut ctx.tx, &project).await?;
        let cross = source.0 != dest.0;
        let request = format!(
            "{title}\tcopy\t{}\t{}\t\t{}\n",
            source.1,
            dest.1,
            if cross { source.0.as_str() } else { "" }
        );
        if let Some(batch) = replayed(&mut ctx.tx, &project, &key).await? {
            if stored_request(&mut ctx.tx, &batch).await? != request {
                return Err(Problem::KeyReuse);
            }
            ctx.tx.commit().await?;
            return Ok(staged(StatusCode::OK, &batch, None));
        }
        let to = granted_root(&mut ctx.tx, &project, &dest.0)
            .await?
            .ok_or(Problem::Missing)?;
        let from = if cross {
            Some(
                granted_root(&mut ctx.tx, &project, &source.0)
                    .await?
                    .ok_or(Problem::Missing)?,
            )
        } else {
            None
        };
        if !to.installation_active || from.as_ref().is_some_and(|f| !f.installation_active) {
            return Err(coded(
                "folder_root_inactive",
                "A folder's installation is revoked; nothing was staged.",
            ));
        }
        if let Some(f) = &from
            && f.installation != to.installation
        {
            return Err(coded(
                "folder_transfer_boundary",
                "The folders are on different installations; moving bytes between installations is not a qualified private path. Nothing was staged.",
            ));
        }
        let Some(grant) = stage_grant(&mut ctx.tx, &project, &to.root).await? else {
            return Err(stage_required());
        };
        if !capabilities(&mut ctx.tx, &to.installation)
            .await?
            .iter()
            .any(|c| c == "batch-ops-v2")
        {
            return Err(unsupported("copying files"));
        }
        let b = Batch {
            tenant: &ctx.tenant,
            company: &company,
            project: &project,
            root: &to,
            title: &title,
            key: &key,
            user: &ctx.user,
            grant,
        };
        let batch = insert_batch(&mut ctx.tx, &b).await?;
        sqlx::query(
            "INSERT INTO file_batch_operations (tenant_id, batch_id, ordinal, kind, sources,
                destination, source_root_id, source_root_generation, source_grant_id,
                source_grant_version)
             VALUES ($1::text::uuid,$2::text::uuid,1,'copy',$3,$4,$5::text::uuid,$6,$7::text::uuid,$8)",
        )
        .bind(&ctx.tenant)
        .bind(&batch)
        .bind(vec![source.1.clone()])
        .bind(&dest.1)
        .bind(from.as_ref().map(|f| f.root.clone()))
        .bind(from.as_ref().map(|f| f.generation))
        .bind(from.as_ref().map(|f| f.grant.clone()))
        .bind(from.as_ref().map(|f| f.grant_version))
        .execute(&mut *ctx.tx)
        .await?;
        insert_stage(&mut ctx.tx, &b, &batch).await?;
        Change {
            tenant: &ctx.tenant,
            user: &ctx.user,
            id: &rid,
            key: &batch,
            kind: "file_batch",
            version: 1,
        }
        .record(
            &mut ctx.tx,
            "file_batch.staged",
            "FileBatchChanged",
            json!({"projectId": project, "rootHandle": dest.0, "operations": 1,
                   "sourceRootHandle": source.0}),
            json!({"projectId": project, "companyId": company, "rootHandle": dest.0,
                   "status": "staging", "operations": 1}),
        )
        .await?;
        ctx.tx.commit().await?;
        Ok(staged(StatusCode::ACCEPTED, &batch, None))
    }
    .await;
    respond(&id, result)
}
