//! A project's file batches: proposed and staged (the root's installation reads the sources and
//! reports digests), reviewed, then published operation by operation with per-path receipts,
//! reconciled after an interruption, or discarded.
use super::super::{change::Change, write as versions};
use super::*;
use axum::{
    extract::{Path, Request, State},
    response::{IntoResponse, Response},
};
use std::collections::{HashMap, HashSet};

/// At most this many operations in one batch.
const OPERATIONS: usize = 50;

fn sha(text: &str) -> String {
    format!(
        "sha256:{}",
        hex::encode(ring::digest::digest(&ring::digest::SHA256, text.as_bytes()))
    )
}

/// The digest binding one publication's exact selection and confirmations to the manifest
/// (the installation recomputes it before changing anything).
pub(super) fn selection_digest(
    batch: &str,
    manifest: &str,
    selection: &[(String, Option<String>)],
) -> String {
    let mut sorted: Vec<_> = selection.iter().collect();
    sorted.sort_by(|a, b| a.0.cmp(&b.0));
    let mut t = format!("aicos file batch selection v1\n{batch}\n{manifest}\n");
    for (id, confirmation) in sorted {
        t += &format!("{id} {}\n", confirmation.as_deref().unwrap_or("-"));
    }
    sha(&t)
}

fn base(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// The exact name a person types to confirm an operation, when it is destructive.
fn confirm_name<'a>(
    check: Option<&str>,
    sources: &'a [String],
    dest: Option<&'a str>,
) -> Option<&'a str> {
    match check {
        Some("overwrite") => dest.map(base),
        Some("delete") => sources.first().map(|s| base(s)),
        _ => None,
    }
}

// ------------------------------------------------------------------ reads

async fn describe(tx: &mut Tx, batch: &str, role: &str, user: &str) -> Result<Value, Problem> {
    let b = sqlx::query(concat!(
        "SELECT b.id::text, b.project_id::text, b.company_id::text, pr.name AS project_name,
                b.title, b.status, b.version, b.manifest_digest, b.reason, b.root_generation,
                b.installation_id::text, b.created_by::text, b.idempotency_key,
                f.handle::text, f.label, f.id::text AS root_id, ",
        iso!("b.created_at"),
        " AS created, ",
        iso!("b.staged_at"),
        " AS staged, ",
        iso!("b.updated_at"),
        " AS updated,
                coalesce(i.status='active' AND i.last_seen_at > now() - interval '120 seconds', false) AS online,
                (SELECT g.id::text || ':' || g.version FROM project_folder_write_grants g
                  WHERE g.tenant_id = b.tenant_id AND g.project_id = b.project_id
                    AND g.root_id = b.root_id AND g.capability = 'publish'
                    AND public.file_batch_grant_current(g.tenant_id, g.id, g.version, 'publish')) AS publish_grant,
                EXISTS (SELECT 1 FROM project_folder_write_grants g
                  WHERE g.tenant_id = b.tenant_id AND g.project_id = b.project_id
                    AND g.root_id = b.root_id AND g.capability = 'stage'
                    AND public.file_batch_grant_current(g.tenant_id, g.id, g.version, 'stage')) AS stage_granted,
                f.status = 'active' AND f.generation = b.root_generation
                  AND f.installation_id = b.installation_id AS root_current
           FROM file_batches b
           JOIN projects pr ON pr.tenant_id = b.tenant_id AND pr.id = b.project_id
           JOIN folder_roots f ON f.tenant_id = b.tenant_id AND f.id = b.root_id
           JOIN worker_installations i ON i.tenant_id = b.tenant_id AND i.id = b.installation_id
          WHERE b.id = $1::text::uuid"
    ))
    .bind(batch)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(Problem::Missing)?;
    let ops = sqlx::query(
        "SELECT o.id::text, o.ordinal, o.kind, o.sources, o.destination, o.source_digests,
                o.destination_before, o.output_digest, o.output_size, o.check_state, o.check_reason,
                (SELECT r.status FROM file_batch_receipts r
                   JOIN file_batch_attempts a ON a.tenant_id = r.tenant_id AND a.id = r.attempt_id
                  WHERE r.tenant_id = o.tenant_id AND r.operation_id = o.id AND r.status <> 'pending'
                  ORDER BY a.number DESC LIMIT 1) AS latest
           FROM file_batch_operations o WHERE o.batch_id = $1::text::uuid ORDER BY o.ordinal",
    )
    .bind(batch)
    .fetch_all(&mut **tx)
    .await?;
    let operations = ops
        .iter()
        .map(|o| {
            let sources: Vec<String> = o.try_get("sources")?;
            let digests: Option<Vec<Option<String>>> = o.try_get("source_digests")?;
            let dest: Option<&str> = o.try_get("destination")?;
            let check: Option<&str> = o.try_get("check_state")?;
            let output = match (
                o.try_get::<Option<&str>, _>("output_digest")?,
                o.try_get::<Option<i64>, _>("output_size")?,
            ) {
                (Some(d), Some(n)) => json!({"digest": d, "sizeBytes": n}),
                _ => Value::Null,
            };
            Ok(json!({
                "id": o.try_get::<&str,_>("id")?,
                "ordinal": o.try_get::<i32,_>("ordinal")?,
                "kind": o.try_get::<&str,_>("kind")?,
                "sources": sources.iter().enumerate().map(|(n, p)| json!({
                    "path": p,
                    "digest": digests.as_ref().and_then(|d| d.get(n).cloned().flatten()),
                })).collect::<Vec<_>>(),
                "destination": dest,
                "destinationBefore": o.try_get::<Option<&str>,_>("destination_before")?,
                "output": output,
                "check": check,
                "checkReason": o.try_get::<Option<&str>,_>("check_reason")?,
                "confirmName": confirm_name(check, &sources, dest),
                "latestReceipt": o.try_get::<Option<&str>,_>("latest")?,
            }))
        })
        .collect::<Result<Vec<_>, Problem>>()?;
    let receipts = sqlx::query(concat!(
        "SELECT r.attempt_id::text, r.operation_id::text, r.status, r.destination_after, r.reason,
                r.confirmation, ",
        iso!("r.reported_at"),
        " AS reported
           FROM file_batch_receipts r WHERE r.batch_id = $1::text::uuid
          ORDER BY r.attempt_id, (SELECT o.ordinal FROM file_batch_operations o
                                   WHERE o.tenant_id = r.tenant_id AND o.id = r.operation_id)"
    ))
    .bind(batch)
    .fetch_all(&mut **tx)
    .await?;
    let mut by_attempt: HashMap<String, Vec<Value>> = HashMap::new();
    for r in &receipts {
        by_attempt
            .entry(r.try_get("attempt_id")?)
            .or_default()
            .push(json!({
                "operationId": r.try_get::<&str,_>("operation_id")?,
                "status": r.try_get::<&str,_>("status")?,
                "destinationAfter": r.try_get::<Option<&str>,_>("destination_after")?,
                "reason": r.try_get::<Option<&str>,_>("reason")?,
                "confirmation": r.try_get::<Option<&str>,_>("confirmation")?,
                "reportedAt": r.try_get::<Option<&str>,_>("reported")?,
            }));
    }
    let attempts = sqlx::query(concat!(
        "SELECT a.id::text, a.number, a.kind, a.status, a.outcome, a.reason, a.actor_id::text,
                a.selection_digest, a.attempts, ",
        iso!("a.created_at"),
        " AS created, ",
        iso!("a.finished_at"),
        " AS finished
           FROM file_batch_attempts a WHERE a.batch_id = $1::text::uuid ORDER BY a.number"
    ))
    .bind(batch)
    .fetch_all(&mut **tx)
    .await?
    .iter()
    .map(|a| {
        let key: &str = a.try_get("id")?;
        Ok(json!({
            "id": key,
            "number": a.try_get::<i32,_>("number")?,
            "kind": a.try_get::<&str,_>("kind")?,
            "status": a.try_get::<&str,_>("status")?,
            "outcome": a.try_get::<Option<&str>,_>("outcome")?,
            "reason": a.try_get::<Option<&str>,_>("reason")?,
            "actorId": a.try_get::<&str,_>("actor_id")?,
            "selectionDigest": a.try_get::<Option<&str>,_>("selection_digest")?,
            "leases": a.try_get::<i32,_>("attempts")?,
            "createdAt": a.try_get::<&str,_>("created")?,
            "finishedAt": a.try_get::<Option<&str>,_>("finished")?,
            "receipts": by_attempt.remove(key).unwrap_or_default(),
        }))
    })
    .collect::<Result<Vec<_>, Problem>>()?;
    let writer = aicos_authz::can(role, "task.write");
    let _ = user;
    Ok(json!({
        "id": b.try_get::<&str,_>("id")?,
        "projectId": b.try_get::<&str,_>("project_id")?,
        "projectName": b.try_get::<&str,_>("project_name")?,
        "companyId": b.try_get::<&str,_>("company_id")?,
        "title": b.try_get::<&str,_>("title")?,
        "rootHandle": b.try_get::<&str,_>("handle")?,
        "label": b.try_get::<&str,_>("label")?,
        "rootGeneration": b.try_get::<i32,_>("root_generation")?,
        "installationId": b.try_get::<&str,_>("installation_id")?,
        "installationOnline": b.try_get::<bool,_>("online")?,
        "status": b.try_get::<&str,_>("status")?,
        "version": b.try_get::<i32,_>("version")?,
        "manifestDigest": b.try_get::<Option<&str>,_>("manifest_digest")?,
        "reason": b.try_get::<Option<&str>,_>("reason")?,
        "createdBy": b.try_get::<&str,_>("created_by")?,
        "createdAt": b.try_get::<&str,_>("created")?,
        "stagedAt": b.try_get::<Option<&str>,_>("staged")?,
        "updatedAt": b.try_get::<&str,_>("updated")?,
        "writeBack": availability(),
        "rootCurrent": b.try_get::<bool,_>("root_current")?,
        "publishPermitted": writer && b.try_get::<Option<&str>,_>("publish_grant")?.is_some(),
        "stagePermitted": writer && b.try_get::<bool,_>("stage_granted")?,
        "operations": operations,
        "attempts": attempts,
    }))
}

fn versioned(body: Value, status: StatusCode) -> Response {
    let mut r = versions::versioned(body);
    *r.status_mut() = status;
    r
}

pub(super) async fn get(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(batch): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let batch = uuid_param("batchId", &batch)?;
        let body = describe(&mut ctx.tx, &batch, &ctx.role, &ctx.user).await?;
        ctx.tx.commit().await?;
        Ok(versioned(body, StatusCode::OK))
    }
    .await;
    respond(&id, result)
}

pub(super) async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let company = uuid_param("companyId", &company)?;
        super::super::ensure_company(&mut ctx.tx, &company).await?;
        let items = sqlx::query(concat!(
            "SELECT b.id::text, b.project_id::text, pr.name AS project_name, b.title, b.status,
                    b.version, f.handle::text, f.label,
                    (SELECT count(*) FROM file_batch_operations o
                      WHERE o.tenant_id = b.tenant_id AND o.batch_id = b.id)::int AS operations, ",
            iso!("b.created_at"),
            " AS created, ",
            iso!("b.updated_at"),
            " AS updated
               FROM file_batches b
               JOIN projects pr ON pr.tenant_id = b.tenant_id AND pr.id = b.project_id
               JOIN folder_roots f ON f.tenant_id = b.tenant_id AND f.id = b.root_id
              WHERE b.company_id = $1::text::uuid
              ORDER BY b.status IN ('published','discarded'), b.updated_at DESC, b.id
              LIMIT 100"
        ))
        .bind(&company)
        .fetch_all(&mut *ctx.tx)
        .await?
        .iter()
        .map(|b| {
            Ok(json!({
                "id": b.try_get::<&str,_>("id")?,
                "projectId": b.try_get::<&str,_>("project_id")?,
                "projectName": b.try_get::<&str,_>("project_name")?,
                "title": b.try_get::<&str,_>("title")?,
                "status": b.try_get::<&str,_>("status")?,
                "version": b.try_get::<i32,_>("version")?,
                "rootHandle": b.try_get::<&str,_>("handle")?,
                "label": b.try_get::<&str,_>("label")?,
                "operationCount": b.try_get::<i32,_>("operations")?,
                "createdAt": b.try_get::<&str,_>("created")?,
                "updatedAt": b.try_get::<&str,_>("updated")?,
            }))
        })
        .collect::<Result<Vec<_>, Problem>>()?;
        ctx.tx.commit().await?;
        Ok(ok_json(json!({
            "companyId": company,
            "writeBack": availability(),
            "items": items,
        })))
    }
    .await;
    respond(&id, result)
}

// ------------------------------------------------------------------ stage

struct Proposed {
    kind: String,
    sources: Vec<String>,
    destination: Option<String>,
}

fn proposed(obj: &Map<String, Value>, errors: &mut Vec<Value>) -> (Option<String>, Vec<Proposed>) {
    let title = string_field(obj, "title", errors).map(str::to_owned);
    if title.as_deref().is_some_and(|t| {
        !(1..=120).contains(&t.chars().count()) || t.trim() != t || t.chars().any(char::is_control)
    }) {
        errors.push(issue(
            "title",
            "1-120 characters, no control characters or surrounding spaces",
        ));
    }
    let mut ops = Vec::new();
    match obj.get("operations").and_then(Value::as_array) {
        Some(list) if (1..=OPERATIONS).contains(&list.len()) => {
            for (n, o) in list.iter().enumerate() {
                let at = |f: &str| format!("operations.{n}.{f}");
                let Some(o) = o.as_object() else {
                    errors.push(issue(&format!("operations.{n}"), "Expected an object"));
                    continue;
                };
                input::check_keys(o, &["kind", "sources", "destination"], errors);
                let kind = o.get("kind").and_then(Value::as_str).unwrap_or("");
                if !["move", "merge", "delete"].contains(&kind) {
                    errors.push(issue(&at("kind"), "Expected move, merge or delete"));
                }
                let sources: Vec<String> = o
                    .get("sources")
                    .and_then(Value::as_array)
                    .map(|a| {
                        a.iter()
                            .filter_map(|s| s.as_str().map(str::to_owned))
                            .collect()
                    })
                    .unwrap_or_default();
                let count = o
                    .get("sources")
                    .and_then(Value::as_array)
                    .map_or(0, Vec::len);
                let max = if kind == "merge" { 20 } else { 1 };
                if sources.len() != count
                    || !(1..=max).contains(&count)
                    || !sources.iter().all(|s| valid_path(s))
                {
                    errors.push(issue(
                        &at("sources"),
                        &format!("1-{max} relative paths inside the folder (no ., .., leading / or backslash)"),
                    ));
                }
                let destination = match o.get("destination") {
                    None | Some(Value::Null) => None,
                    Some(Value::String(s)) => Some(s.clone()),
                    Some(_) => {
                        errors.push(issue(
                            &at("destination"),
                            "Expected a relative path or null",
                        ));
                        None
                    }
                };
                if kind == "delete" && destination.is_some() {
                    errors.push(issue(&at("destination"), "A delete has no destination"));
                }
                if kind != "delete" && !destination.as_deref().is_some_and(valid_path) {
                    errors.push(issue(
                        &at("destination"),
                        "A relative path inside the folder",
                    ));
                }
                ops.push(Proposed {
                    kind: kind.to_owned(),
                    sources,
                    destination,
                });
            }
        }
        _ => errors.push(issue("operations", &format!("1-{OPERATIONS} operations"))),
    }
    input::check_keys(obj, &["title", "operations"], errors);
    (title, ops)
}

/// The canonical text of a stage request, to tell a replay from a reuse of the key.
fn request_digest(title: &str, ops: &[Proposed]) -> String {
    let mut t = format!("{title}\n");
    for o in ops {
        t += &format!(
            "{}\t{}\t{}\n",
            o.kind,
            o.sources.join("\t"),
            o.destination.as_deref().unwrap_or("")
        );
    }
    sha(&t)
}

async fn stored_request_digest(tx: &mut Tx, batch: &str) -> Result<String, Problem> {
    let (title,): (String,) =
        sqlx::query_as("SELECT title FROM file_batches WHERE id=$1::text::uuid")
            .bind(batch)
            .fetch_one(&mut **tx)
            .await?;
    let ops = sqlx::query("SELECT kind, sources, destination FROM file_batch_operations WHERE batch_id=$1::text::uuid ORDER BY ordinal")
        .bind(batch)
        .fetch_all(&mut **tx)
        .await?
        .iter()
        .map(|r| {
            Ok(Proposed {
                kind: r.try_get("kind")?,
                sources: r.try_get("sources")?,
                destination: r.try_get("destination")?,
            })
        })
        .collect::<Result<Vec<_>, Problem>>()?;
    Ok(request_digest(&title, &ops))
}

/// The project's current write grant of `capability` for the root, if it is in force.
async fn current_grant(
    tx: &mut Tx,
    project: &str,
    root: &str,
    capability: &str,
) -> Result<Option<(String, i32)>, Problem> {
    Ok(sqlx::query_as(
        "SELECT g.id::text, g.version FROM project_folder_write_grants g
          WHERE g.project_id=$1::text::uuid AND g.root_id=$2::text::uuid AND g.capability=$3
            AND public.file_batch_grant_current(g.tenant_id, g.id, g.version, $3)",
    )
    .bind(project)
    .bind(root)
    .bind(capability)
    .fetch_optional(&mut **tx)
    .await?)
}

/// Why a write grant of this project and root is not in force (the most specific reason).
async fn grant_problem(
    tx: &mut Tx,
    project: &str,
    root: &str,
    capability: &str,
) -> Result<Problem, Problem> {
    let row: Option<(bool, bool, String)> = sqlx::query_as(
        "SELECT g.revoked_at IS NULL,
                coalesce((SELECT w.enabled FROM folder_write_installations w
                           WHERE w.tenant_id = g.tenant_id AND w.installation_id = g.installation_id), false),
                i.status
           FROM project_folder_write_grants g
           JOIN worker_installations i ON i.tenant_id = g.tenant_id AND i.id = g.installation_id
          WHERE g.project_id=$1::text::uuid AND g.root_id=$2::text::uuid AND g.capability=$3",
    )
    .bind(project)
    .bind(root)
    .bind(capability)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(match row {
        Some((true, false, _)) => coded(
            "folder_write_not_dedicated",
            "The folder's installation is no longer opted in as a dedicated host; nothing changed.",
        ),
        Some((true, true, s)) if s != "active" => coded(
            "folder_root_inactive",
            "The folder's installation is revoked; nothing changed.",
        ),
        _ => grant_required(capability),
    })
}

pub(super) async fn stage(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((project, handle)): Path<(String, String)>,
    req: Request,
) -> Response {
    let rid = id.clone();
    let result = async move {
        let mut ctx = scope(&app, req.headers(), None, "task.write").await?;
        let project = uuid_param("projectId", &project)?;
        let handle = handle_param(&handle)?;
        let key = idempotency_key(req.headers())?;
        let obj = input::object(&req)?;
        let mut errors = Vec::new();
        let (title, ops) = proposed(obj, &mut errors);
        let Some(title) = title.filter(|_| errors.is_empty()) else {
            return Err(input::invalid(errors));
        };
        if !write_back_available() {
            return Err(unavailable());
        }
        let company = project_company(&mut ctx.tx, &project).await?;
        sqlx::query("SELECT pg_advisory_xact_lock(hashtext('file_batches:' || $1 || ':' || $2))")
            .bind(&project)
            .bind(&key)
            .execute(&mut *ctx.tx)
            .await?;
        let replay: Option<String> = sqlx::query_scalar(
            "SELECT id::text FROM file_batches WHERE project_id=$1::text::uuid AND idempotency_key=$2",
        )
        .bind(&project)
        .bind(&key)
        .fetch_optional(&mut *ctx.tx)
        .await?;
        if let Some(batch) = replay {
            if stored_request_digest(&mut ctx.tx, &batch).await? != request_digest(&title, &ops) {
                return Err(Problem::KeyReuse);
            }
            let body = describe(&mut ctx.tx, &batch, &ctx.role, &ctx.user).await?;
            ctx.tx.commit().await?;
            return Ok(versioned(body, StatusCode::OK));
        }
        let root = active_root(&mut ctx.tx, &company, &handle)
            .await?
            .ok_or(Problem::Missing)?;
        let root_id: String = root.try_get("id")?;
        let read: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM project_folder_grants WHERE project_id=$1::text::uuid
                             AND root_id=$2::text::uuid AND revoked_at IS NULL)",
        )
        .bind(&project)
        .bind(&root_id)
        .fetch_one(&mut *ctx.tx)
        .await?;
        if !read {
            return Err(Problem::Missing);
        }
        let Some((grant, grant_version)) = current_grant(&mut ctx.tx, &project, &root_id, "stage").await? else {
            return Err(grant_problem(&mut ctx.tx, &project, &root_id, "stage").await?);
        };
        let installation: String = root.try_get("installation_id")?;
        let pool: String = root.try_get("pool_id")?;
        let generation: i32 = root.try_get("generation")?;
        let batch: String = sqlx::query_scalar(
            "INSERT INTO file_batches (tenant_id, company_id, project_id, root_id, root_generation,
                pool_id, installation_id, title, idempotency_key, created_by)
             VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6::text::uuid,
                     $7::text::uuid,$8,$9,$10::text::uuid)
             RETURNING id::text",
        )
        .bind(&ctx.tenant)
        .bind(&company)
        .bind(&project)
        .bind(&root_id)
        .bind(generation)
        .bind(&pool)
        .bind(&installation)
        .bind(&title)
        .bind(&key)
        .bind(&ctx.user)
        .fetch_one(&mut *ctx.tx)
        .await?;
        for (n, o) in ops.iter().enumerate() {
            sqlx::query(
                "INSERT INTO file_batch_operations (tenant_id, batch_id, ordinal, kind, sources, destination)
                 VALUES ($1::text::uuid,$2::text::uuid,$3,$4,$5,$6)",
            )
            .bind(&ctx.tenant)
            .bind(&batch)
            .bind(n as i32 + 1)
            .bind(&o.kind)
            .bind(&o.sources)
            .bind(&o.destination)
            .execute(&mut *ctx.tx)
            .await?;
        }
        sqlx::query(
            "INSERT INTO file_batch_attempts (tenant_id, company_id, project_id, batch_id, number, kind,
                actor_id, grant_id, grant_version, root_id, root_generation, pool_id, installation_id,
                prior_status, expires_at)
             VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,1,'stage',
                     $5::text::uuid,$6::text::uuid,$7,$8::text::uuid,$9,$10::text::uuid,$11::text::uuid,
                     'staging', now() + interval '5 minutes')",
        )
        .bind(&ctx.tenant)
        .bind(&company)
        .bind(&project)
        .bind(&batch)
        .bind(&ctx.user)
        .bind(&grant)
        .bind(grant_version)
        .bind(&root_id)
        .bind(generation)
        .bind(&pool)
        .bind(&installation)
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
            json!({"projectId": project, "rootHandle": handle, "operations": ops.len()}),
            json!({"projectId": project, "companyId": company, "rootHandle": handle,
                   "status": "staging", "operations": ops.len()}),
        )
        .await?;
        let body = describe(&mut ctx.tx, &batch, &ctx.role, &ctx.user).await?;
        ctx.tx.commit().await?;
        Ok(versioned(body, StatusCode::ACCEPTED))
    }
    .await;
    respond(&id, result)
}

// ------------------------------------------------------------------ publish, reconcile, discard

struct Batch {
    project: String,
    company: String,
    root: String,
    generation: i32,
    installation: String,
    pool: String,
    status: String,
    version: i32,
    manifest: Option<String>,
    handle: String,
}

async fn locked(tx: &mut Tx, batch: &str) -> Result<Batch, Problem> {
    let r = sqlx::query(
        "SELECT b.project_id::text, b.company_id::text, b.root_id::text, b.root_generation,
                b.installation_id::text, b.pool_id::text, b.status, b.version, b.manifest_digest,
                f.handle::text, f.status AS root_status, f.generation AS current_generation
           FROM file_batches b JOIN folder_roots f ON f.tenant_id = b.tenant_id AND f.id = b.root_id
          WHERE b.id = $1::text::uuid FOR UPDATE OF b",
    )
    .bind(batch)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(Problem::Missing)?;
    Ok(Batch {
        project: r.try_get("project_id")?,
        company: r.try_get("company_id")?,
        root: r.try_get("root_id")?,
        generation: r.try_get("root_generation")?,
        installation: r.try_get("installation_id")?,
        pool: r.try_get("pool_id")?,
        status: r.try_get("status")?,
        version: r.try_get("version")?,
        manifest: r.try_get("manifest_digest")?,
        handle: r.try_get("handle")?,
    })
}

fn stale(version: i32) -> Problem {
    Problem::PreconditionFailed(
        "The batch changed since you reviewed it; nothing was published. Reload to review it again.",
        Some(version),
    )
}

/// The root must still be the one the batch was staged on.
async fn root_current(tx: &mut Tx, b: &Batch) -> Result<(), Problem> {
    let ok: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM folder_roots f
                          JOIN worker_installations i ON i.tenant_id = f.tenant_id AND i.id = f.installation_id
                         WHERE f.id=$1::text::uuid AND f.status='active' AND f.generation=$2
                           AND f.installation_id=$3::text::uuid AND i.status='active')",
    )
    .bind(&b.root)
    .bind(b.generation)
    .bind(&b.installation)
    .fetch_one(&mut **tx)
    .await?;
    if ok {
        Ok(())
    } else {
        Err(coded(
            "folder_grant_changed",
            "The folder was reconfigured, replaced or its installation revoked since the batch was staged; stage it again.",
        ))
    }
}

async fn next_number(tx: &mut Tx, batch: &str) -> Result<i32, Problem> {
    Ok(sqlx::query_scalar(
        "SELECT coalesce(max(number), 0) + 1 FROM file_batch_attempts WHERE batch_id=$1::text::uuid",
    )
    .bind(batch)
    .fetch_one(&mut **tx)
    .await?)
}

#[allow(clippy::too_many_arguments)]
async fn insert_attempt(
    tx: &mut Tx,
    ctx_tenant: &str,
    user: &str,
    batch: &str,
    b: &Batch,
    kind: &str,
    key: Option<&str>,
    grant: (&str, i32),
    selection: &Value,
    selection_digest: Option<&str>,
    reconciles: Option<&str>,
) -> Result<String, Problem> {
    let number = next_number(tx, batch).await?;
    Ok(sqlx::query_scalar(
        "INSERT INTO file_batch_attempts (tenant_id, company_id, project_id, batch_id, number, kind,
            actor_id, idempotency_key, grant_id, grant_version, root_id, root_generation, pool_id,
            installation_id, prior_status, manifest_digest, selection, selection_digest, reconciles,
            expires_at)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6,$7::text::uuid,$8,
                 $9::text::uuid,$10,$11::text::uuid,$12,$13::text::uuid,$14::text::uuid,$15,$16,
                 $17::text::jsonb,$18,$19::text::uuid, now() + interval '15 minutes')
         RETURNING id::text",
    )
    .bind(ctx_tenant)
    .bind(&b.company)
    .bind(&b.project)
    .bind(batch)
    .bind(number)
    .bind(kind)
    .bind(user)
    .bind(key)
    .bind(grant.0)
    .bind(grant.1)
    .bind(&b.root)
    .bind(b.generation)
    .bind(&b.pool)
    .bind(&b.installation)
    .bind(&b.status)
    .bind(&b.manifest)
    .bind(selection.to_string())
    .bind(selection_digest)
    .bind(reconciles)
    .fetch_one(&mut **tx)
    .await?)
}

async fn move_batch(tx: &mut Tx, batch: &str, b: &Batch, status: &str) -> Result<(), Problem> {
    sqlx::query(
        "UPDATE file_batches SET status=$2, version=$3, updated_at=now() WHERE id=$1::text::uuid",
    )
    .bind(batch)
    .bind(status)
    .bind(b.version + 1)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub(super) async fn publish(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(batch): Path<String>,
    req: Request,
) -> Response {
    let rid = id.clone();
    let result = async move {
        let mut ctx = scope(&app, req.headers(), None, "task.write").await?;
        let batch = uuid_param("batchId", &batch)?;
        let key = idempotency_key(req.headers())?;
        let expected = versions::expected(req.headers())?;
        let obj = input::object(&req)?;
        let mut errors = Vec::new();
        let manifest = string_field(obj, "manifestDigest", &mut errors).map(str::to_owned);
        if manifest.as_deref().is_some_and(|m| !input::content_digest(m)) {
            errors.push(issue("manifestDigest", "Expected sha256:<64 lowercase hex>"));
        }
        let mut selected: Vec<String> = Vec::new();
        match obj.get("operations").and_then(Value::as_array) {
            Some(list) if (1..=OPERATIONS).contains(&list.len()) => {
                for (n, v) in list.iter().enumerate() {
                    match v.as_str().and_then(crate::http::parsed_uuid) {
                        Some(u) if !selected.contains(&u.to_string()) => selected.push(u.to_string()),
                        _ => errors.push(issue(&format!("operations.{n}"), "A distinct operation id")),
                    }
                }
            }
            _ => errors.push(issue("operations", &format!("1-{OPERATIONS} operation ids"))),
        }
        let mut confirmations: HashMap<String, String> = HashMap::new();
        match obj.get("confirmations") {
            None => {}
            Some(Value::Array(list)) if list.len() <= OPERATIONS => {
                for (n, c) in list.iter().enumerate() {
                    let Some(c) = c.as_object() else {
                        errors.push(issue(&format!("confirmations.{n}"), "Expected an object"));
                        continue;
                    };
                    input::check_keys(c, &["operationId", "name"], &mut errors);
                    let op = uuid_field(c, "operationId", &mut errors);
                    let name = string_field(c, "name", &mut errors);
                    if let (Some(op), Some(name)) = (op, name)
                        && (!(1..=300).contains(&name.len())
                            || confirmations.insert(op, name.to_owned()).is_some())
                    {
                        errors.push(issue(&format!("confirmations.{n}"), "One name per operation"));
                    }
                }
            }
            Some(_) => errors.push(issue("confirmations", "Expected an array")),
        }
        input::check_keys(obj, &["manifestDigest", "operations", "confirmations"], &mut errors);
        let Some(manifest) = manifest.filter(|_| errors.is_empty()) else {
            return Err(input::invalid(errors));
        };
        if confirmations.keys().any(|k| !selected.contains(k)) {
            return Err(input::invalid(vec![issue(
                "confirmations",
                "Confirm only operations you selected",
            )]));
        }
        if !write_back_available() {
            return Err(unavailable());
        }
        let b = locked(&mut ctx.tx, &batch).await?;
        let pairs: Vec<(String, Option<String>)> = selected
            .iter()
            .map(|o| (o.clone(), confirmations.get(o).cloned()))
            .collect();
        // 10b: a duplicate removal publishes only under its survivor guard (selection v2).
        let guard = super::duplicates::batch_guard(&mut ctx.tx, &batch).await?;
        let digest = match &guard {
            Some((g, _, _)) => super::duplicates::guarded_selection_digest(&batch, &manifest, g, &pairs),
            None => selection_digest(&batch, &manifest, &pairs),
        };
        // A replay of the same publication answers with the batch as it is now.
        let replay: Option<String> = sqlx::query_scalar(
            "SELECT selection_digest FROM file_batch_attempts WHERE batch_id=$1::text::uuid AND idempotency_key=$2",
        )
        .bind(&batch)
        .bind(&key)
        .fetch_optional(&mut *ctx.tx)
        .await?;
        if let Some(previous) = replay {
            if previous != digest {
                return Err(Problem::KeyReuse);
            }
            let body = describe(&mut ctx.tx, &batch, &ctx.role, &ctx.user).await?;
            ctx.tx.commit().await?;
            return Ok(versioned(body, StatusCode::OK));
        }
        if i64::from(b.version) != expected {
            return Err(stale(b.version));
        }
        if !matches!(b.status.as_str(), "staged" | "partial") {
            return Err(coded(
                "file_batch_not_publishable",
                match b.status.as_str() {
                    "reconciliation_required" => "An earlier publication was interrupted; reconcile the batch before publishing again.",
                    "staging" | "publishing" | "reconciling" => "The installation is still working on this batch; wait for it to finish.",
                    _ => "This batch cannot be published in its current state.",
                },
            ));
        }
        if b.manifest.as_deref() != Some(manifest.as_str()) {
            return Err(coded(
                "file_batch_manifest_changed",
                "The manifest you reviewed is not the batch's staged manifest; reload and review it again. Nothing was published.",
            ));
        }
        if let Some((_, bound, capable)) = &guard {
            if !capable {
                return Err(super::duplicates::guard_unavailable());
            }
            if bound.as_deref() != Some(manifest.as_str()) {
                return Err(coded(
                    "file_batch_manifest_changed",
                    "The survivor guard is not bound to this manifest; nothing was published.",
                ));
            }
        }
        root_current(&mut ctx.tx, &b).await?;
        let Some((grant, grant_version)) = current_grant(&mut ctx.tx, &b.project, &b.root, "publish").await? else {
            return Err(grant_problem(&mut ctx.tx, &b.project, &b.root, "publish").await?);
        };
        let rows = sqlx::query(
            "SELECT id::text, ordinal, check_state, sources, destination FROM file_batch_operations
              WHERE batch_id=$1::text::uuid ORDER BY ordinal",
        )
        .bind(&batch)
        .fetch_all(&mut *ctx.tx)
        .await?;
        let known: HashSet<String> = rows
            .iter()
            .map(|r| r.try_get::<String, _>("id"))
            .collect::<Result<_, _>>()?;
        if let Some(stray) = selected.iter().find(|s| !known.contains(*s)) {
            return Err(input::invalid(vec![issue(
                "operations",
                &format!("{stray} is not an operation of this batch"),
            )]));
        }
        let mut blocked = Vec::new();
        let mut unconfirmed = Vec::new();
        for r in &rows {
            let op: String = r.try_get("id")?;
            if !selected.contains(&op) {
                continue;
            }
            let check: Option<String> = r.try_get("check_state")?;
            let sources: Vec<String> = r.try_get("sources")?;
            let dest: Option<String> = r.try_get("destination")?;
            if !matches!(check.as_deref(), Some("ready" | "overwrite" | "delete")) {
                // Problem `errors` are `{path, message}` items (the shared contract).
                blocked.push(issue(
                    "operations",
                    &format!(
                        "Operation {op} cannot be published ({}).",
                        check.as_deref().unwrap_or("not checked")
                    ),
                ));
                continue;
            }
            let need = confirm_name(check.as_deref(), &sources, dest.as_deref());
            if need != confirmations.get(&op).map(String::as_str) {
                unconfirmed.push(issue(
                    "confirmations",
                    &format!(
                        "Type the exact file name {} to confirm operation {op}.",
                        need.unwrap_or("of the file")
                    ),
                ));
            }
        }
        if !blocked.is_empty() {
            return Err(Problem::CodedConflict(
                "file_batch_operation_blocked",
                "A selected operation has a collision, a missing or refused source, or is unsupported; deselect it or stage the batch again. Nothing was published.".into(),
                Some(json!(blocked)),
            ));
        }
        if !unconfirmed.is_empty() {
            return Err(Problem::CodedConflict(
                "file_batch_confirmation_required",
                "Every overwrite and delete needs its exact file name typed to confirm it; nothing was published.".into(),
                Some(json!(unconfirmed)),
            ));
        }
        let selection = json!({
            "operations": pairs.iter().map(|(o, c)| json!({"operationId": o, "confirmation": c})).collect::<Vec<_>>(),
        });
        let attempt = insert_attempt(
            &mut ctx.tx,
            &ctx.tenant,
            &ctx.user,
            &batch,
            &b,
            "publish",
            Some(&key),
            (&grant, grant_version),
            &selection,
            Some(&digest),
            None,
        )
        .await?;
        // Intent before mutation: one pending receipt per selected operation.
        for (op, confirmation) in &pairs {
            sqlx::query(
                "INSERT INTO file_batch_receipts (tenant_id, batch_id, attempt_id, operation_id, confirmation)
                 VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5)",
            )
            .bind(&ctx.tenant)
            .bind(&batch)
            .bind(&attempt)
            .bind(op)
            .bind(confirmation)
            .execute(&mut *ctx.tx)
            .await?;
        }
        move_batch(&mut ctx.tx, &batch, &b, "publishing").await?;
        Change {
            tenant: &ctx.tenant,
            user: &ctx.user,
            id: &rid,
            key: &batch,
            kind: "file_batch",
            version: b.version + 1,
        }
        .record(
            &mut ctx.tx,
            "file_batch.publish_requested",
            "FileBatchChanged",
            json!({"projectId": b.project, "rootHandle": b.handle, "operations": pairs.len(),
                   "confirmed": confirmations.len(), "selectionDigest": digest}),
            json!({"projectId": b.project, "companyId": b.company, "rootHandle": b.handle,
                   "status": "publishing", "selectionDigest": digest}),
        )
        .await?;
        let body = describe(&mut ctx.tx, &batch, &ctx.role, &ctx.user).await?;
        ctx.tx.commit().await?;
        Ok(versioned(body, StatusCode::ACCEPTED))
    }
    .await;
    respond(&id, result)
}

pub(super) async fn reconcile(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(batch): Path<String>,
    req: Request,
) -> Response {
    let rid = id.clone();
    let result = async move {
        let mut ctx = scope(&app, req.headers(), None, "task.write").await?;
        let batch = uuid_param("batchId", &batch)?;
        let expected = versions::expected(req.headers())?;
        let obj = input::object(&req)?;
        let mut errors = Vec::new();
        input::check_keys(obj, &[], &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        if !write_back_available() {
            return Err(unavailable());
        }
        let b = locked(&mut ctx.tx, &batch).await?;
        if i64::from(b.version) != expected {
            return Err(stale(b.version));
        }
        if !matches!(b.status.as_str(), "partial" | "published" | "reconciliation_required") {
            return Err(coded(
                "file_batch_not_publishable",
                "Only a batch that was published, in part or in full, can be reconciled.",
            ));
        }
        root_current(&mut ctx.tx, &b).await?;
        let Some((grant, grant_version)) = current_grant(&mut ctx.tx, &b.project, &b.root, "publish").await? else {
            return Err(grant_problem(&mut ctx.tx, &b.project, &b.root, "publish").await?);
        };
        let last: String = sqlx::query_scalar(
            "SELECT id::text FROM file_batch_attempts WHERE batch_id=$1::text::uuid AND kind='publish'
              ORDER BY number DESC LIMIT 1",
        )
        .bind(&batch)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Internal)?;
        let ops: Vec<String> = sqlx::query_scalar(
            "SELECT operation_id::text FROM file_batch_receipts WHERE attempt_id=$1::text::uuid",
        )
        .bind(&last)
        .fetch_all(&mut *ctx.tx)
        .await?;
        let selection = json!({"operations": ops.iter().map(|o| json!({"operationId": o, "confirmation": null})).collect::<Vec<_>>()});
        let attempt = insert_attempt(
            &mut ctx.tx,
            &ctx.tenant,
            &ctx.user,
            &batch,
            &b,
            "reconcile",
            None,
            (&grant, grant_version),
            &selection,
            None,
            Some(&last),
        )
        .await?;
        for op in &ops {
            sqlx::query(
                "INSERT INTO file_batch_receipts (tenant_id, batch_id, attempt_id, operation_id)
                 VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid)",
            )
            .bind(&ctx.tenant)
            .bind(&batch)
            .bind(&attempt)
            .bind(op)
            .execute(&mut *ctx.tx)
            .await?;
        }
        move_batch(&mut ctx.tx, &batch, &b, "reconciling").await?;
        Change {
            tenant: &ctx.tenant,
            user: &ctx.user,
            id: &rid,
            key: &batch,
            kind: "file_batch",
            version: b.version + 1,
        }
        .record(
            &mut ctx.tx,
            "file_batch.reconcile_requested",
            "FileBatchChanged",
            json!({"projectId": b.project, "rootHandle": b.handle}),
            json!({"projectId": b.project, "companyId": b.company, "rootHandle": b.handle,
                   "status": "reconciling"}),
        )
        .await?;
        let body = describe(&mut ctx.tx, &batch, &ctx.role, &ctx.user).await?;
        ctx.tx.commit().await?;
        Ok(versioned(body, StatusCode::ACCEPTED))
    }
    .await;
    respond(&id, result)
}

pub(super) async fn discard(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(batch): Path<String>,
    req: Request,
) -> Response {
    let rid = id.clone();
    let result = async move {
        let mut ctx = scope(&app, req.headers(), None, "task.write").await?;
        let batch = uuid_param("batchId", &batch)?;
        let expected = versions::expected(req.headers())?;
        let obj = input::object(&req)?;
        let mut errors = Vec::new();
        input::check_keys(obj, &[], &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        let b = locked(&mut ctx.tx, &batch).await?;
        if i64::from(b.version) != expected {
            return Err(stale(b.version));
        }
        if !matches!(b.status.as_str(), "staged" | "partial" | "stage_failed") {
            return Err(coded(
                "file_batch_not_publishable",
                "Only a staged, failed or partly published batch can be discarded.",
            ));
        }
        move_batch(&mut ctx.tx, &batch, &b, "discarded").await?;
        Change {
            tenant: &ctx.tenant,
            user: &ctx.user,
            id: &rid,
            key: &batch,
            kind: "file_batch",
            version: b.version + 1,
        }
        .record(
            &mut ctx.tx,
            "file_batch.discarded",
            "FileBatchChanged",
            json!({"projectId": b.project, "rootHandle": b.handle}),
            json!({"projectId": b.project, "companyId": b.company, "rootHandle": b.handle,
                   "status": "discarded"}),
        )
        .await?;
        let body = describe(&mut ctx.tx, &batch, &ctx.role, &ctx.user).await?;
        ctx.tx.commit().await?;
        Ok(versioned(body, StatusCode::OK).into_response())
    }
    .await;
    respond(&id, result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn destructive_operations_name_the_file_to_type() {
        let s = vec!["folder/old.csv".to_owned()];
        assert_eq!(
            confirm_name(Some("overwrite"), &s, Some("folder/2026/orders.csv")),
            Some("orders.csv")
        );
        assert_eq!(confirm_name(Some("delete"), &s, None), Some("old.csv"));
        assert_eq!(confirm_name(Some("ready"), &s, Some("x.csv")), None);
    }

    #[test]
    fn the_selection_digest_ignores_order_and_binds_confirmations() {
        let a = vec![
            ("b".to_owned(), None),
            ("a".to_owned(), Some("x.csv".to_owned())),
        ];
        let b = vec![
            ("a".to_owned(), Some("x.csv".to_owned())),
            ("b".to_owned(), None),
        ];
        assert_eq!(
            selection_digest("t", "m", &a),
            selection_digest("t", "m", &b)
        );
        let c = vec![
            ("a".to_owned(), Some("y.csv".to_owned())),
            ("b".to_owned(), None),
        ];
        assert_ne!(
            selection_digest("t", "m", &a),
            selection_digest("t", "m", &c)
        );
        // The same text the installation hashes.
        assert_eq!(
            selection_digest("t", "m", &a),
            sha("aicos file batch selection v1\nt\nm\na x.csv\nb -\n")
        );
    }
}
