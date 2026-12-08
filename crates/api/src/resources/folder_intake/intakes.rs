//! A person's side of an intake: preview the declared files, declare them (once per
//! Idempotency-Key), send each file's bytes (resumable against the same item), see which files
//! landed, and download a pinned file back through the installation.
use super::super::change::Change;
use super::*;
use axum::{
    body::Body,
    extract::{Path, Request, State},
    http::header,
    response::{IntoResponse, Response},
};
use std::collections::HashSet;

// ------------------------------------------------------------------ declared items

struct Declared {
    name: String,
    observed_type: String,
    size: u64,
    digest: String,
}

struct Declaration {
    handle: Option<String>,
    intent: String,
    destination: Option<String>,
    items: Vec<Declared>,
}

fn type_ok(t: &str) -> bool {
    let Some((a, b)) = t.split_once('/') else {
        return false;
    };
    let part = |p: &str| {
        (1..=63).contains(&p.len())
            && p.bytes()
                .next()
                .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
            && p.bytes()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || b".+-".contains(&c))
    };
    part(a) && part(b)
}

/// The body's shape (a preview tolerates names, types and sizes it will report on).
fn declaration(
    obj: &Map<String, Value>,
    strict_items: bool,
    errors: &mut Vec<Value>,
) -> Declaration {
    let handle = uuid_value(obj.get("rootHandle"), "rootHandle", errors);
    input::choice(
        "intent",
        obj.get("intent"),
        &["attachment", "project_save"],
        errors,
    );
    let intent = obj
        .get("intent")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let destination = match obj.get("destination") {
        Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        v => {
            errors.push(issue(
                "destination",
                &format!(
                    "Invalid input: expected string or null, received {}",
                    type_name(v)
                ),
            ));
            None
        }
    };
    if (intent == "project_save") != destination.is_some() {
        errors.push(issue(
            "destination",
            "A project save names its destination; an attachment does not",
        ));
    }
    if strict_items && destination.as_deref().is_some_and(|d| !directory_ok(d)) {
        errors.push(issue("destination", "A directory inside the folder"));
    }
    let mut items = Vec::new();
    match obj.get("items").and_then(Value::as_array) {
        Some(list) if (1..=ITEMS).contains(&list.len()) => {
            for (n, v) in list.iter().enumerate() {
                let at = |f: &str| format!("items.{n}.{f}");
                let Some(o) = v.as_object() else {
                    errors.push(issue(&format!("items.{n}"), "Expected an object"));
                    continue;
                };
                input::check_keys(o, &["name", "observedType", "sizeBytes", "digest"], errors);
                let name = o.get("name").and_then(Value::as_str).unwrap_or("");
                let observed = o.get("observedType").and_then(Value::as_str).unwrap_or("");
                let size = o.get("sizeBytes").and_then(Value::as_u64);
                let digest = o.get("digest").and_then(Value::as_str).unwrap_or("");
                if name.is_empty() || name.len() > 1000 {
                    errors.push(issue(&at("name"), "1-1000 characters"));
                }
                if strict_items && !type_ok(observed) {
                    errors.push(issue(&at("observedType"), "A lower-case MIME type"));
                }
                if size.is_none() {
                    errors.push(issue(&at("sizeBytes"), "A non-negative integer"));
                }
                if !digest_ok(digest) {
                    errors.push(issue(&at("digest"), "Expected sha256:<64 lowercase hex>"));
                }
                items.push(Declared {
                    name: name.to_owned(),
                    observed_type: if type_ok(observed) {
                        observed.to_owned()
                    } else {
                        "application/octet-stream".to_owned()
                    },
                    size: size.unwrap_or(0),
                    digest: digest.to_owned(),
                });
            }
        }
        _ => errors.push(issue("items", &format!("1-{ITEMS} files"))),
    }
    input::check_keys(
        obj,
        &["rootHandle", "intent", "destination", "items"],
        errors,
    );
    Declaration {
        handle,
        intent,
        destination,
        items,
    }
}

/// Each declared file's check: ok, collision (same name, or one only by case, or a file that is
/// also another's folder), too_large or invalid_name.
fn checks(items: &[Declared]) -> Vec<(&'static str, Option<String>)> {
    let lower: Vec<String> = items.iter().map(|i| i.name.to_lowercase()).collect();
    let mut seen: HashMap<&str, usize> = HashMap::new();
    for l in &lower {
        *seen.entry(l.as_str()).or_default() += 1;
    }
    let folders: HashSet<String> = lower
        .iter()
        .flat_map(|l| {
            let parts: Vec<&str> = l.split('/').collect();
            (1..parts.len())
                .map(|k| parts[..k].join("/"))
                .collect::<Vec<_>>()
        })
        .collect();
    items
        .iter()
        .zip(&lower)
        .map(|(i, l)| {
            if !path_ok(&i.name) || i.name.split('/').count() > DEPTH {
                (
                    "invalid_name",
                    Some(format!(
                        "A relative name inside the folder, at most {DEPTH} levels deep, without ., .., leading / or backslash."
                    )),
                )
            } else if i.size > ITEM_BYTES {
                ("too_large", Some("Larger than 16 MiB.".to_owned()))
            } else if seen.get(l.as_str()).copied().unwrap_or(0) > 1 {
                (
                    "collision",
                    Some("Another file has the same name, or one that differs only by case.".to_owned()),
                )
            } else if folders.contains(l) {
                (
                    "collision",
                    Some("Another file uses this name as a folder.".to_owned()),
                )
            } else {
                ("ok", None)
            }
        })
        .collect()
}

fn request_digest(d: &Declaration) -> String {
    let mut t = format!(
        "{}\n{}\n{}\n",
        d.handle.as_deref().unwrap_or(""),
        d.intent,
        d.destination.as_deref().unwrap_or("\u{0}")
    );
    for i in &d.items {
        t += &format!(
            "{}\t{}\t{}\t{}\n",
            i.name, i.observed_type, i.size, i.digest
        );
    }
    sha(t.as_bytes())
}

// ------------------------------------------------------------------ reads

/// What a person sees of an item now (staged / published come from its import operation).
fn display_state(
    stored: &str,
    past: bool,
    upload_open: bool,
    batch_status: Option<&str>,
    latest_receipt: Option<&str>,
) -> &'static str {
    match stored {
        "pinned" => match (batch_status, latest_receipt) {
            (_, Some("applied")) => "published",
            (Some(s), _) if !matches!(s, "stage_failed" | "discarded") => "staged",
            _ => "pinned",
        },
        "pending" if past && !upload_open => "expired",
        "pending" => "pending",
        "changed" => "changed",
        "refused" => "refused",
        "expired" => "expired",
        _ => "unknown",
    }
}

macro_rules! transfer_cols {
    ($t:literal) => {
        concat!(
            $t,
            ".id::text AS t_id, ",
            $t,
            ".intake_id::text AS t_intake, ",
            $t,
            ".item_id::text AS t_item, ",
            $t,
            ".direction AS t_direction, ",
            $t,
            ".status AS t_status, ",
            $t,
            ".outcome AS t_outcome, ",
            $t,
            ".reason AS t_reason, ",
            $t,
            ".attempts AS t_attempts, ",
            $t,
            ".actor_id::text AS t_actor, ",
            "to_char(",
            $t,
            ".created_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS t_created, ",
            "to_char(",
            $t,
            ".expires_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS t_expires, ",
            "to_char(",
            $t,
            ".finished_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS t_finished"
        )
    };
}

fn transfer_dto(r: &sqlx::postgres::PgRow, user: &str) -> Result<Value, Problem> {
    let Some(id) = r.try_get::<Option<&str>, _>("t_id")? else {
        return Ok(Value::Null);
    };
    let direction: &str = r.try_get("t_direction")?;
    let ready = direction == "download"
        && r.try_get::<&str, _>("t_status")? == "completed"
        && r.try_get::<Option<&str>, _>("t_outcome")? == Some("delivered")
        && r.try_get::<&str, _>("t_actor")? == user
        && relay_has(&download_key(id));
    Ok(json!({
        "id": id,
        "intakeId": r.try_get::<&str,_>("t_intake")?,
        "itemId": r.try_get::<&str,_>("t_item")?,
        "direction": direction,
        "status": r.try_get::<&str,_>("t_status")?,
        "outcome": r.try_get::<Option<&str>,_>("t_outcome")?,
        "reason": r.try_get::<Option<&str>,_>("t_reason")?,
        "attempts": r.try_get::<i32,_>("t_attempts")?,
        "createdAt": r.try_get::<&str,_>("t_created")?,
        "expiresAt": r.try_get::<&str,_>("t_expires")?,
        "finishedAt": r.try_get::<Option<&str>,_>("t_finished")?,
        "contentReady": ready,
    }))
}

pub(super) async fn describe(
    tx: &mut Tx,
    intake: &str,
    role: &str,
    user: &str,
) -> Result<Value, Problem> {
    let n = sqlx::query(concat!(
        "SELECT n.id::text, n.project_id::text, n.company_id::text, f.handle::text, f.label,
                n.root_generation, n.installation_id::text, n.intent, n.destination,
                n.created_by::text, n.batch_id::text, n.expires_at <= now() AS past,
                coalesce(i.status = 'active' AND i.last_seen_at > now() - interval '120 seconds', false) AS online,
                coalesce(public.folder_intake_grant_current(n.tenant_id, n.grant_id, n.grant_version,
                    n.root_id, n.root_generation, n.installation_id), false) AS current, ",
        iso!("n.created_at"),
        " AS created, ",
        iso!("n.expires_at"),
        " AS expires
           FROM folder_intakes n
           LEFT JOIN folder_roots f ON f.tenant_id = n.tenant_id AND f.id = n.root_id
           JOIN worker_installations i ON i.tenant_id = n.tenant_id AND i.id = n.installation_id
          WHERE n.id = $1::text::uuid"
    ))
    .bind(intake)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(Problem::Missing)?;
    let past: bool = n.try_get("past")?;
    let rows = sqlx::query(concat!(
        "SELECT it.id::text, it.ordinal, it.name, it.observed_type, it.expected_bytes,
                it.expected_digest, it.received_bytes, it.received_digest, it.state, it.reason,
                it.cleanup, it.batch_id::text, it.operation_id::text, b.status AS batch_status,
                (SELECT r.status FROM file_batch_receipts r
                   JOIN file_batch_attempts a ON a.tenant_id = r.tenant_id AND a.id = r.attempt_id
                  WHERE r.tenant_id = it.tenant_id AND r.operation_id = it.operation_id
                    AND r.status <> 'pending'
                  ORDER BY a.number DESC LIMIT 1) AS latest, ",
        iso!("it.pinned_at"),
        " AS pinned, ",
        transfer_cols!("t"),
        " FROM folder_intake_items it
           LEFT JOIN file_batches b ON b.tenant_id = it.tenant_id AND b.id = it.batch_id
           LEFT JOIN LATERAL (SELECT * FROM folder_intake_transfers x
                               WHERE x.tenant_id = it.tenant_id AND x.item_id = it.id
                                 AND x.direction = 'upload'
                               ORDER BY x.created_at DESC, x.id DESC LIMIT 1) t ON true
          WHERE it.intake_id = $1::text::uuid ORDER BY it.ordinal"
    ))
    .bind(intake)
    .fetch_all(&mut **tx)
    .await?;
    let (mut pinned, mut pending, mut failed) = (0, 0, 0);
    let items = rows
        .iter()
        .map(|r| {
            let open = matches!(
                r.try_get::<Option<&str>, _>("t_status")?,
                Some("queued" | "leased")
            );
            let state = display_state(
                r.try_get("state")?,
                past,
                open,
                r.try_get("batch_status")?,
                r.try_get("latest")?,
            );
            match state {
                "pinned" | "staged" | "published" => pinned += 1,
                "pending" => pending += 1,
                _ => failed += 1,
            }
            Ok(json!({
                "id": r.try_get::<&str,_>("id")?,
                "ordinal": r.try_get::<i32,_>("ordinal")?,
                "name": r.try_get::<&str,_>("name")?,
                "observedType": r.try_get::<&str,_>("observed_type")?,
                "expectedBytes": r.try_get::<i64,_>("expected_bytes")?,
                "expectedDigest": r.try_get::<&str,_>("expected_digest")?,
                "receivedBytes": r.try_get::<Option<i64>,_>("received_bytes")?,
                "receivedDigest": r.try_get::<Option<&str>,_>("received_digest")?,
                "state": state,
                "reason": r.try_get::<Option<&str>,_>("reason")?,
                "pinnedAt": r.try_get::<Option<&str>,_>("pinned")?,
                "cleanup": r.try_get::<Option<&str>,_>("cleanup")?,
                "batchId": r.try_get::<Option<&str>,_>("batch_id")?,
                "operationId": r.try_get::<Option<&str>,_>("operation_id")?,
                "upload": transfer_dto(r, user)?,
            }))
        })
        .collect::<Result<Vec<_>, Problem>>()?;
    let current: bool = n.try_get("current")?;
    let writer = aicos_authz::can(role, "task.write");
    Ok(json!({
        "id": n.try_get::<&str,_>("id")?,
        "projectId": n.try_get::<&str,_>("project_id")?,
        "companyId": n.try_get::<&str,_>("company_id")?,
        "rootHandle": n.try_get::<Option<&str>,_>("handle")?,
        "label": n.try_get::<Option<&str>,_>("label")?,
        "rootGeneration": n.try_get::<i32,_>("root_generation")?,
        "installationId": n.try_get::<&str,_>("installation_id")?,
        "installationOnline": n.try_get::<bool,_>("online")?,
        "intent": n.try_get::<&str,_>("intent")?,
        "destination": n.try_get::<Option<&str>,_>("destination")?,
        "createdBy": n.try_get::<&str,_>("created_by")?,
        "createdAt": n.try_get::<&str,_>("created")?,
        "expiresAt": n.try_get::<&str,_>("expires")?,
        "rootCurrent": current,
        "delivery": delivery(),
        "saveBatchId": n.try_get::<Option<&str>,_>("batch_id")?,
        "uploadPermitted": writer && current && !past && delivery() == "available",
        "summary": {"total": items.len(), "pinned": pinned, "pending": pending, "failed": failed},
        "items": items,
    }))
}

pub(super) async fn get(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(intake): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let intake = uuid_param("intakeId", &intake)?;
        let body = describe(&mut ctx.tx, &intake, &ctx.role, &ctx.user).await?;
        ctx.tx.commit().await?;
        Ok(ok_json(body))
    }
    .await;
    respond(&id, result)
}

// ------------------------------------------------------------------ preview and create

pub(super) async fn preview(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(project): Path<String>,
    req: Request,
) -> Response {
    let result = async move {
        let mut ctx = scope(&app, req.headers(), None, "task.write").await?;
        let project = uuid_param("projectId", &project)?;
        let obj = input::object(&req)?;
        let mut errors = Vec::new();
        let d = declaration(obj, false, &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        project_company(&mut ctx.tx, &project).await?;
        let handle = d.handle.clone().ok_or(Problem::Internal)?;
        let root = granted_root(&mut ctx.tx, &project, &handle)
            .await?
            .ok_or(Problem::Missing)?;
        let caps = capabilities(&mut ctx.tx, &root.installation).await?;
        let staged = stage_grant(&mut ctx.tx, &project, &root.root).await?.is_some();
        let checks = checks(&d.items);
        let total: u64 = d.items.iter().map(|i| i.size).sum();
        let destination_ok = d.destination.as_deref().is_none_or(directory_ok);
        let intake = caps.iter().any(|c| c == "intake-v1");
        let body = json!({
            "projectId": project,
            "rootHandle": root.handle,
            "label": root.label,
            "installationOnline": root.online,
            "intakeSupported": intake,
            "delivery": delivery(),
            "saveAvailable": staged && caps.iter().any(|c| c == "batch-ops-v2")
                && super::super::file_batches::write_back_available(),
            "acceptable": intake && root.installation_active && delivery() == "available"
                && destination_ok && total <= TOTAL_BYTES && checks.iter().all(|(c, _)| *c == "ok"),
            "totalBytes": total,
            "limits": {"items": ITEMS, "itemBytes": ITEM_BYTES, "totalBytes": TOTAL_BYTES, "depth": DEPTH},
            "items": d.items.iter().zip(&checks).map(|(i, (c, r))| json!({
                "name": i.name, "sizeBytes": i.size, "check": c, "reason": r,
            })).collect::<Vec<_>>(),
        });
        ctx.tx.commit().await?;
        Ok(ok_json(body))
    }
    .await;
    respond(&id, result)
}

pub(super) async fn create(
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
        let d = declaration(obj, true, &mut errors);
        for (n, (c, r)) in checks(&d.items).iter().enumerate() {
            if *c != "ok" {
                errors.push(issue(
                    &format!("items.{n}.name"),
                    r.as_deref().unwrap_or("Not acceptable"),
                ));
            }
        }
        let total: u64 = d.items.iter().map(|i| i.size).sum();
        if total > TOTAL_BYTES {
            errors.push(issue("items", "At most 64 MiB in one intake"));
        }
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        if delivery() != "available" {
            return Err(unavailable());
        }
        let company = project_company(&mut ctx.tx, &project).await?;
        sqlx::query("SELECT pg_advisory_xact_lock(hashtext('folder_intakes:' || $1 || ':' || $2))")
            .bind(&project)
            .bind(&key)
            .execute(&mut *ctx.tx)
            .await?;
        let digest = request_digest(&d);
        let replay: Option<(String, String)> = sqlx::query_as(
            "SELECT id::text, request_digest FROM folder_intakes
              WHERE project_id=$1::text::uuid AND idempotency_key=$2",
        )
        .bind(&project)
        .bind(&key)
        .fetch_optional(&mut *ctx.tx)
        .await?;
        if let Some((intake, stored)) = replay {
            if stored != digest {
                return Err(Problem::KeyReuse);
            }
            let body = describe(&mut ctx.tx, &intake, &ctx.role, &ctx.user).await?;
            ctx.tx.commit().await?;
            return Ok(ok_json(body));
        }
        let handle = d.handle.clone().ok_or(Problem::Internal)?;
        let root = granted_root(&mut ctx.tx, &project, &handle)
            .await?
            .ok_or(Problem::Missing)?;
        if !root.installation_active {
            return Err(coded(
                "folder_root_inactive",
                "The installation that registered this folder is revoked; nothing was declared.",
            ));
        }
        if !capabilities(&mut ctx.tx, &root.installation)
            .await?
            .iter()
            .any(|c| c == "intake-v1")
        {
            return Err(unsupported("file intake"));
        }
        let intake: String = sqlx::query_scalar(
            "INSERT INTO folder_intakes (tenant_id, company_id, project_id, root_id, root_generation,
                grant_id, grant_version, pool_id, installation_id, intent, destination, item_count,
                total_bytes, idempotency_key, request_digest, created_by, expires_at)
             VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6::text::uuid,$7,
                     $8::text::uuid,$9::text::uuid,$10,$11,$12,$13,$14,$15,$16::text::uuid,
                     now() + interval '24 hours')
             RETURNING id::text",
        )
        .bind(&ctx.tenant)
        .bind(&company)
        .bind(&project)
        .bind(&root.root)
        .bind(root.generation)
        .bind(&root.grant)
        .bind(root.grant_version)
        .bind(&root.pool)
        .bind(&root.installation)
        .bind(&d.intent)
        .bind(&d.destination)
        .bind(d.items.len() as i32)
        .bind(total as i64)
        .bind(&key)
        .bind(&digest)
        .bind(&ctx.user)
        .fetch_one(&mut *ctx.tx)
        .await?;
        for (n, i) in d.items.iter().enumerate() {
            sqlx::query(
                "INSERT INTO folder_intake_items (tenant_id, intake_id, ordinal, name, observed_type,
                    expected_bytes, expected_digest)
                 VALUES ($1::text::uuid,$2::text::uuid,$3,$4,$5,$6,$7)",
            )
            .bind(&ctx.tenant)
            .bind(&intake)
            .bind(n as i32 + 1)
            .bind(&i.name)
            .bind(&i.observed_type)
            .bind(i.size as i64)
            .bind(&i.digest)
            .execute(&mut *ctx.tx)
            .await?;
        }
        Change {
            tenant: &ctx.tenant,
            user: &ctx.user,
            id: &rid,
            key: &intake,
            kind: "folder_intake",
            version: 1,
        }
        .record(
            &mut ctx.tx,
            "folder_intake.created",
            "FolderIntakeChanged",
            // File names stay out of activity; counts and sizes identify the intake.
            json!({"projectId": project, "rootHandle": handle, "items": d.items.len(), "totalBytes": total, "intent": d.intent}),
            json!({"projectId": project, "companyId": company, "rootHandle": handle,
                   "items": d.items.len(), "intent": d.intent}),
        )
        .await?;
        let body = describe(&mut ctx.tx, &intake, &ctx.role, &ctx.user).await?;
        ctx.tx.commit().await?;
        Ok((StatusCode::CREATED, Entity(body)).into_response())
    }
    .await;
    respond(&id, result)
}

// ------------------------------------------------------------------ bytes

struct Item {
    intake_id: String,
    project: String,
    company: String,
    state: String,
    expected: i64,
    digest: String,
    grant: String,
    grant_version: i32,
    root: String,
    generation: i32,
    pool: String,
    installation: String,
    past: bool,
    current: bool,
}

async fn locked_item(tx: &mut Tx, intake: &str, item: &str) -> Result<Item, Problem> {
    let r = sqlx::query(
        "SELECT n.id::text AS intake_id, n.project_id::text, n.company_id::text, it.state,
                it.expected_bytes, it.expected_digest, n.grant_id::text, n.grant_version,
                n.root_id::text, n.root_generation, n.pool_id::text, n.installation_id::text,
                n.expires_at <= now() AS past,
                coalesce(public.folder_intake_grant_current(n.tenant_id, n.grant_id, n.grant_version,
                    n.root_id, n.root_generation, n.installation_id), false) AS current
           FROM folder_intake_items it
           JOIN folder_intakes n ON n.tenant_id = it.tenant_id AND n.id = it.intake_id
          WHERE it.id = $2::text::uuid AND it.intake_id = $1::text::uuid
          FOR UPDATE OF it",
    )
    .bind(intake)
    .bind(item)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(Problem::Missing)?;
    Ok(Item {
        intake_id: r.try_get("intake_id")?,
        project: r.try_get("project_id")?,
        company: r.try_get("company_id")?,
        state: r.try_get("state")?,
        expected: r.try_get("expected_bytes")?,
        digest: r.try_get("expected_digest")?,
        grant: r.try_get("grant_id")?,
        grant_version: r.try_get("grant_version")?,
        root: r.try_get("root_id")?,
        generation: r.try_get("root_generation")?,
        pool: r.try_get("pool_id")?,
        installation: r.try_get("installation_id")?,
        past: r.try_get("past")?,
        current: r.try_get("current")?,
    })
}

fn changed() -> Problem {
    coded(
        "folder_grant_changed",
        "The grant, folder or installation changed since the intake was declared; nothing was sent.",
    )
}

async fn insert_transfer(
    tx: &mut Tx,
    tenant: &str,
    user: &str,
    item_id: &str,
    it: &Item,
    direction: &str,
) -> Result<String, Problem> {
    Ok(sqlx::query_scalar(
        "INSERT INTO folder_intake_transfers (tenant_id, company_id, project_id, intake_id, item_id,
            direction, actor_id, grant_id, grant_version, root_id, root_generation, pool_id,
            installation_id, expires_at)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,$6,
                 $7::text::uuid,$8::text::uuid,$9,$10::text::uuid,$11,$12::text::uuid,$13::text::uuid,
                 now() + interval '10 minutes')
         RETURNING id::text",
    )
    .bind(tenant)
    .bind(&it.company)
    .bind(&it.project)
    .bind(&it.intake_id)
    .bind(item_id)
    .bind(direction)
    .bind(user)
    .bind(&it.grant)
    .bind(it.grant_version)
    .bind(&it.root)
    .bind(it.generation)
    .bind(&it.pool)
    .bind(&it.installation)
    .fetch_one(&mut **tx)
    .await?)
}

/// Send one declared file's bytes. They are checked against the declaration, held in the private
/// relay and fetched by the installation, which pins them. Sending again (after an interruption,
/// a lost relay or an unknown outcome) resumes the same item; a pinned item is not sent twice.
pub(super) async fn upload(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((intake, item)): Path<(String, String)>,
    req: Request<Body>,
) -> Response {
    let result = async move {
        let (parts, body) = req.into_parts();
        let mut ctx = scope(&app, &parts.headers, None, "task.write").await?;
        let intake = uuid_param("intakeId", &intake)?;
        let item = uuid_param("itemId", &item)?;
        if delivery() != "available" {
            return Err(unavailable());
        }
        let it = locked_item(&mut ctx.tx, &intake, &item).await?;
        if it.state == "pinned" {
            let body = describe(&mut ctx.tx, &intake, &ctx.role, &ctx.user).await?;
            ctx.tx.commit().await?;
            return Ok(ok_json(body));
        }
        if it.past {
            return Err(coded(
                "folder_intake_expired",
                "The intake expired before this file was pinned; declare the files again.",
            ));
        }
        if !it.current {
            return Err(changed());
        }
        if it.state == "changed" {
            return Err(coded(
                "folder_intake_item_state",
                "This file was pinned and then changed on the installation; declare it again.",
            ));
        }
        if !capabilities(&mut ctx.tx, &it.installation)
            .await?
            .iter()
            .any(|c| c == "intake-v1")
        {
            return Err(unsupported("file intake"));
        }
        let bytes = body_bytes(body, it.expected as u64).await?;
        if bytes.len() as i64 != it.expected || sha(&bytes) != it.digest {
            return Err(Problem::Refused(
                StatusCode::UNPROCESSABLE_ENTITY,
                "folder_intake_digest_mismatch",
                "These bytes are not the declared size and digest; nothing was sent. Declare the file again if it changed.".into(),
            ));
        }
        let open: Option<String> = sqlx::query_scalar(
            "SELECT id::text FROM folder_intake_transfers
              WHERE item_id = $1::text::uuid AND direction = 'upload' AND status IN ('queued','leased')",
        )
        .bind(&item)
        .fetch_optional(&mut *ctx.tx)
        .await?;
        let transfer = match open {
            // Resume: the same verified bytes wait again for the transfer already queued.
            Some(t) => t,
            None => {
                if it.state != "pending" {
                    sqlx::query(
                        "UPDATE folder_intake_items SET state = 'pending', reason = NULL, updated_at = now()
                          WHERE id = $1::text::uuid",
                    )
                    .bind(&item)
                    .execute(&mut *ctx.tx)
                    .await?;
                }
                insert_transfer(&mut ctx.tx, &ctx.tenant, &ctx.user, &item, &it, "upload").await?
            }
        };
        if !relay_put(&upload_key(&transfer), bytes) {
            return Err(coded(
                "folder_intake_capacity",
                "The private relay is full; nothing was sent. Try again shortly.",
            ));
        }
        let body = describe(&mut ctx.tx, &intake, &ctx.role, &ctx.user).await?;
        if let Err(e) = ctx.tx.commit().await {
            relay_drop(&upload_key(&transfer));
            return Err(e.into());
        }
        Ok((StatusCode::ACCEPTED, Entity(body)).into_response())
    }
    .await;
    respond(&id, result)
}

const TRANSFER: &str = concat!(
    "SELECT ",
    transfer_cols!("t"),
    ", it.name, coalesce(public.folder_intake_grant_current(t.tenant_id, t.grant_id, t.grant_version,
        t.root_id, t.root_generation, t.installation_id), false) AS current
     FROM folder_intake_transfers t
     JOIN folder_intake_items it ON it.tenant_id = t.tenant_id AND it.id = t.item_id
    WHERE t.id = $1::text::uuid"
);

/// Ask the installation to send a pinned file back to you (the exact pinned revision, even after
/// a newer write to the same path).
pub(super) async fn download(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((intake, item)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let result = async move {
        let mut ctx = scope(&app, &headers, None, "task.write").await?;
        let intake = uuid_param("intakeId", &intake)?;
        let item = uuid_param("itemId", &item)?;
        if delivery() != "available" {
            return Err(unavailable());
        }
        let it = locked_item(&mut ctx.tx, &intake, &item).await?;
        if it.state != "pinned" {
            return Err(coded(
                "folder_intake_item_state",
                "Only a pinned file can be downloaded.",
            ));
        }
        if !it.current {
            return Err(changed());
        }
        let open: Option<(String, String)> = sqlx::query_as(
            "SELECT id::text, actor_id::text FROM folder_intake_transfers
              WHERE item_id = $1::text::uuid AND direction = 'download' AND status IN ('queued','leased')",
        )
        .bind(&item)
        .fetch_optional(&mut *ctx.tx)
        .await?;
        let transfer = match open {
            Some((t, actor)) if actor == ctx.user => t,
            Some(_) => {
                return Err(coded(
                    "folder_intake_item_busy",
                    "Someone else is downloading this file right now; try again in a minute.",
                ));
            }
            None => insert_transfer(&mut ctx.tx, &ctx.tenant, &ctx.user, &item, &it, "download").await?,
        };
        let row = sqlx::query(TRANSFER)
            .bind(&transfer)
            .fetch_one(&mut *ctx.tx)
            .await?;
        let body = transfer_dto(&row, &ctx.user)?;
        ctx.tx.commit().await?;
        Ok((StatusCode::ACCEPTED, Entity(body)).into_response())
    }
    .await;
    respond(&id, result)
}

pub(super) async fn transfer(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(transfer): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let transfer = uuid_param("transferId", &transfer)?;
        let row = sqlx::query(TRANSFER)
            .bind(&transfer)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .ok_or(Problem::Missing)?;
        let body = transfer_dto(&row, &ctx.user)?;
        ctx.tx.commit().await?;
        Ok(ok_json(body))
    }
    .await;
    respond(&id, result)
}

/// `filename*` for Content-Disposition: the base name, percent-encoded.
fn disposition(name: &str) -> String {
    let mut enc = String::new();
    for b in base(name).bytes() {
        if b.is_ascii_alphanumeric() || b"-._~".contains(&b) {
            enc.push(b as char);
        } else {
            enc += &format!("%{b:02X}");
        }
    }
    format!("attachment; filename*=UTF-8''{enc}")
}

/// The delivered bytes, for the person who asked, while the relay holds them and the grant is
/// unchanged. A stale link says so instead of serving anything.
pub(super) async fn content(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(transfer): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let transfer = uuid_param("transferId", &transfer)?;
        let row = sqlx::query(TRANSFER)
            .bind(&transfer)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .ok_or(Problem::Missing)?;
        if row.try_get::<&str, _>("t_actor")? != ctx.user
            || row.try_get::<&str, _>("t_direction")? != "download"
        {
            return Err(Problem::Missing);
        }
        let name: String = row.try_get("name")?;
        let delivered = row.try_get::<Option<&str>, _>("t_outcome")? == Some("delivered");
        let current: bool = row.try_get("current")?;
        ctx.tx.commit().await?;
        let bytes = delivered
            .then(|| relay_get(&download_key(&transfer)))
            .flatten()
            .filter(|_| current && delivery() == "available")
            .ok_or_else(|| {
                coded(
                    "folder_intake_download_expired",
                    "This download link is no longer valid: the bytes were held for 5 minutes only, or the grant changed. Ask for the file again.",
                )
            })?;
        Ok((
            [
                (header::CONTENT_TYPE, "application/octet-stream".to_owned()),
                (header::CACHE_CONTROL, "no-store".to_owned()),
                (header::CONTENT_DISPOSITION, disposition(&name)),
            ],
            bytes,
        )
            .into_response())
    }
    .await;
    respond(&id, result)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn d(name: &str, size: u64) -> Declared {
        Declared {
            name: name.into(),
            observed_type: "text/plain".into(),
            size,
            digest: format!("sha256:{}", "0".repeat(64)),
        }
    }

    #[test]
    fn checks_name_each_problem() {
        let c = checks(&[
            d("a.md", 1),
            d("A.md", 1),
            d("../x", 1),
            d("big.bin", ITEM_BYTES + 1),
            d("notes", 1),
            d("notes/1.md", 1),
            d("a/b/c/d/e/f/g/h/i.md", 1),
            d("ok.txt", 1),
        ]);
        let kinds: Vec<_> = c.iter().map(|(k, _)| *k).collect();
        assert_eq!(
            kinds,
            [
                "collision",
                "collision",
                "invalid_name",
                "too_large",
                "collision",
                "ok",
                "invalid_name",
                "ok"
            ]
        );
    }

    #[test]
    fn display_state_derives_staged_published_and_expired() {
        assert_eq!(display_state("pinned", false, false, None, None), "pinned");
        assert_eq!(
            display_state("pinned", false, false, Some("staging"), None),
            "staged"
        );
        assert_eq!(
            display_state("pinned", true, false, Some("published"), Some("applied")),
            "published"
        );
        assert_eq!(
            display_state("pinned", false, false, Some("discarded"), None),
            "pinned"
        );
        assert_eq!(display_state("pending", true, false, None, None), "expired");
        assert_eq!(display_state("pending", true, true, None, None), "pending");
        assert_eq!(
            display_state("unknown", false, false, None, None),
            "unknown"
        );
    }

    #[test]
    fn types_are_lower_case_mime() {
        assert!(type_ok("text/plain"));
        assert!(type_ok("application/vnd.ms-excel"));
        assert!(!type_ok("Text/Plain"));
        assert!(!type_ok("text"));
        assert!(!type_ok("text/"));
    }

    #[test]
    fn disposition_encodes_the_base_name() {
        assert_eq!(
            disposition("docs/my file.txt"),
            "attachment; filename*=UTF-8''my%20file.txt"
        );
    }
}
