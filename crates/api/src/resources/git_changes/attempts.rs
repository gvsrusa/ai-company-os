//! Inspections, attempt reads, mutation review and confirmation.
use super::super::change::Change;
use super::*;
use axum::{
    extract::{Path, Request, State},
    response::{IntoResponse, Response},
};
use std::collections::HashMap;

/// At most this many paths per reviewed change.
const PATHS: usize = 200;

fn conflict(code: &'static str, detail: &str, issues: Vec<Value>) -> Problem {
    Problem::CodedConflict(
        code,
        detail.into(),
        (!issues.is_empty()).then(|| json!(issues)),
    )
}

fn accepted(body: Value) -> Response {
    let mut r = Entity(body).into_response();
    *r.status_mut() = StatusCode::ACCEPTED;
    r
}

// ------------------------------------------------------------------ inspect

pub(super) async fn inspect(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((project, handle)): Path<(String, String)>,
    req: Request,
) -> Response {
    let rid = id.clone();
    let result = async move {
        // An inspection reads and changes nothing: anyone who may read the project may inspect.
        let mut ctx = scope(&app, req.headers(), None, "project.read").await?;
        let project = uuid_param("projectId", &project)?;
        let handle = uuid_param("rootHandle", &handle)?;
        let obj = input::object(&req)?;
        let mut errors = Vec::new();
        input::check_keys(obj, &[], &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        let root = sqlx::query(
            "SELECT f.id::text, f.generation, f.installation_id::text, f.pool_id::text,
                    f.company_id::text, g.id::text AS grant_id, g.version,
                    coalesce(c.capabilities, '{}') AS caps
               FROM project_folder_grants g
               JOIN folder_roots f ON f.tenant_id = g.tenant_id AND f.id = g.root_id
               JOIN worker_installations i ON i.tenant_id = f.tenant_id AND i.id = f.installation_id
               LEFT JOIN folder_installation_capabilities c
                 ON c.tenant_id = i.tenant_id AND c.installation_id = i.id
              WHERE g.project_id = $1::text::uuid AND f.handle = $2::text::uuid
                AND g.revoked_at IS NULL AND f.status = 'active' AND i.status = 'active'",
        )
        .bind(&project)
        .bind(&handle)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
        let caps: Vec<String> = root.try_get("caps")?;
        if !caps.iter().any(|c| c == "git-index-v1") {
            return Err(conflict(
                "git_inspection_unsupported",
                "This folder's installation does not inspect Git worktrees (git-index-v1); nothing was inspected.",
                vec![],
            ));
        }
        let attempt: String = sqlx::query_scalar(
            "INSERT INTO git_index_attempts (tenant_id, company_id, project_id, actor_id, pool_id,
                installation_id, root_id, root_generation, grant_id, grant_version, kind, expires_at)
             VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,
                     $6::text::uuid,$7::text::uuid,$8,$9::text::uuid,$10,'inspect',
                     now() + interval '5 minutes')
             RETURNING id::text",
        )
        .bind(&ctx.tenant)
        .bind(root.try_get::<&str, _>("company_id")?)
        .bind(&project)
        .bind(&ctx.user)
        .bind(root.try_get::<&str, _>("pool_id")?)
        .bind(root.try_get::<&str, _>("installation_id")?)
        .bind(root.try_get::<&str, _>("id")?)
        .bind(root.try_get::<i32, _>("generation")?)
        .bind(root.try_get::<&str, _>("grant_id")?)
        .bind(root.try_get::<i32, _>("version")?)
        .fetch_one(&mut *ctx.tx)
        .await?;
        Change {
            tenant: &ctx.tenant,
            user: &ctx.user,
            id: &rid,
            key: &attempt,
            kind: "git_index_attempt",
            version: 1,
        }
        .record(
            &mut ctx.tx,
            "git_inspection.requested",
            "GitInspectionRequested",
            json!({"projectId": project}),
            json!({"projectId": project, "rootHandle": handle}),
        )
        .await?;
        let a = load(&mut ctx.tx, &attempt).await?;
        let body = describe(&mut ctx.tx, &a, &ctx.role).await?;
        ctx.tx.commit().await?;
        Ok(accepted(body))
    }
    .await;
    respond(&id, result)
}

// ------------------------------------------------------------------ read

struct Attempt {
    id: String,
    kind: String,
    project: String,
    company: String,
    pool: String,
    installation: String,
    root: String,
    handle: String,
    label: String,
    generation: i32,
    grant: (String, i32),
    status: String,
    outcome: Option<String>,
    reason: Option<String>,
    attempts: i32,
    created: String,
    finished: Option<String>,
    inspection: Option<String>,
    action: Option<String>,
    instruction: Option<Value>,
    review_digest: Option<String>,
    result: Option<Value>,
}

fn json_col(r: &sqlx::postgres::PgRow, col: &str) -> Result<Option<Value>, Problem> {
    r.try_get::<Option<&str>, _>(col)?
        .map(|t| serde_json::from_str(t).map_err(|_| Problem::Internal))
        .transpose()
}

async fn load(tx: &mut Tx, id: &str) -> Result<Attempt, Problem> {
    let r = sqlx::query(concat!(
        "SELECT a.id::text, a.kind, a.project_id::text, a.company_id::text, a.pool_id::text,
                a.installation_id::text, a.root_id::text, f.handle::text, f.label,
                a.root_generation, a.grant_id::text, a.grant_version, a.status, a.outcome, a.reason,
                a.attempts, a.inspection_id::text, a.action, a.instruction::text, a.review_digest,
                a.result::text, ",
        iso!("a.created_at"),
        " AS created, ",
        iso!("a.finished_at"),
        " AS finished
           FROM git_index_attempts a
           JOIN folder_roots f ON f.tenant_id = a.tenant_id AND f.id = a.root_id
          WHERE a.id = $1::text::uuid"
    ))
    .bind(id)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(Problem::Missing)?;
    Ok(Attempt {
        id: r.try_get("id")?,
        kind: r.try_get("kind")?,
        project: r.try_get("project_id")?,
        company: r.try_get("company_id")?,
        pool: r.try_get("pool_id")?,
        installation: r.try_get("installation_id")?,
        root: r.try_get("root_id")?,
        handle: r.try_get("handle")?,
        label: r.try_get("label")?,
        generation: r.try_get("root_generation")?,
        grant: (r.try_get("grant_id")?, r.try_get("grant_version")?),
        status: r.try_get("status")?,
        outcome: r.try_get("outcome")?,
        reason: r.try_get("reason")?,
        attempts: r.try_get("attempts")?,
        created: r.try_get("created")?,
        finished: r.try_get("finished")?,
        inspection: r.try_get("inspection_id")?,
        action: r.try_get("action")?,
        instruction: json_col(&r, "instruction")?,
        review_digest: r.try_get("review_digest")?,
        result: json_col(&r, "result")?,
    })
}

/// What a change of this attempt's root needs now: the capability, a current read grant at the
/// inspected generation, and a current publish grant on the dedicated installation.
struct Gates {
    capable: bool,
    current: bool,
    publish: Option<(String, i32)>,
}

async fn gates(tx: &mut Tx, a: &Attempt) -> Result<Gates, Problem> {
    let r = sqlx::query(
        "SELECT coalesce((SELECT 'git-index-v1' = ANY (c.capabilities)
                            FROM folder_installation_capabilities c
                           WHERE c.installation_id = $1::text::uuid), false) AS capable,
                public.folder_intake_grant_current(auth.current_tenant_id(), $2::text::uuid, $3,
                    $4::text::uuid, $5, $1::text::uuid) AS current,
                (SELECT w.id::text || ':' || w.version FROM project_folder_write_grants w
                  WHERE w.project_id = $6::text::uuid AND w.root_id = $4::text::uuid
                    AND w.capability = 'publish' AND w.installation_id = $1::text::uuid
                    AND public.file_batch_grant_current(w.tenant_id, w.id, w.version, 'publish'))
                  AS publish",
    )
    .bind(&a.installation)
    .bind(&a.grant.0)
    .bind(a.grant.1)
    .bind(&a.root)
    .bind(a.generation)
    .bind(&a.project)
    .fetch_one(&mut **tx)
    .await?;
    let publish = r.try_get::<Option<String>, _>("publish")?.and_then(|s| {
        let (id, v) = s.split_once(':')?;
        Some((id.to_owned(), v.parse().ok()?))
    });
    Ok(Gates {
        capable: r.try_get("capable")?,
        current: r.try_get("current")?,
        publish,
    })
}

fn writer(role: &str) -> bool {
    matches!(role, "owner" | "admin" | "member")
}

async fn describe(tx: &mut Tx, a: &Attempt, role: &str) -> Result<Value, Problem> {
    let g = gates(tx, a).await?;
    let availability = if !write_back_available() {
        "unavailable"
    } else if !g.capable {
        "unsupported"
    } else if !writer(role) || g.publish.is_none() || !g.current {
        "not_permitted"
    } else {
        "available"
    };
    let mut changes = Vec::new();
    let mut mutation = Value::Null;
    if a.kind == "inspect" {
        for r in sqlx::query(concat!(
            "SELECT id::text, action, status, outcome, ",
            iso!("created_at"),
            " AS created FROM git_index_attempts WHERE inspection_id = $1::text::uuid
              ORDER BY created_at DESC, id LIMIT 20"
        ))
        .bind(&a.id)
        .fetch_all(&mut **tx)
        .await?
        {
            changes.push(json!({
                "id": r.try_get::<&str,_>("id")?,
                "action": r.try_get::<&str,_>("action")?,
                "status": r.try_get::<&str,_>("status")?,
                "outcome": r.try_get::<Option<&str>,_>("outcome")?,
                "createdAt": r.try_get::<&str,_>("created")?,
            }));
        }
    } else {
        let ins = a.instruction.clone().unwrap_or_default();
        let receipts: Vec<Value> = sqlx::query(
            "SELECT reference, path, outcome, status, observed, reason FROM git_index_receipts
              WHERE attempt_id = $1::text::uuid ORDER BY reference",
        )
        .bind(&a.id)
        .fetch_all(&mut **tx)
        .await?
        .iter()
        .map(|r| {
            Ok(json!({
                "reference": r.try_get::<&str,_>("reference")?,
                "path": r.try_get::<&str,_>("path")?,
                "outcome": r.try_get::<&str,_>("outcome")?,
                "status": r.try_get::<&str,_>("status")?,
                "observed": r.try_get::<Option<&str>,_>("observed")?,
                "reason": r.try_get::<Option<&str>,_>("reason")?,
            }))
        })
        .collect::<Result<_, Problem>>()?;
        mutation = json!({
            "inspectionId": a.inspection,
            "action": a.action,
            "worktreeId": ins["worktreeId"],
            "worktree": ins["worktree"],
            "head": ins["head"],
            "indexChecksum": ins["indexChecksum"],
            "reviewDigest": a.review_digest,
            "paths": ins["paths"].as_array().into_iter().flatten()
                .map(|p| json!({"reference": p["reference"], "path": p["path"]}))
                .collect::<Vec<_>>(),
            "receipts": receipts,
            "indexChecksumAfter": a.result.as_ref().map(|r| r["indexChecksum"].clone()).unwrap_or(Value::Null),
        });
    }
    let inspection = match (&a.kind[..], &a.result) {
        ("inspect", Some(r)) => r.clone(),
        _ => Value::Null,
    };
    Ok(json!({
        "id": a.id,
        "kind": a.kind,
        "projectId": a.project,
        "rootHandle": a.handle,
        "rootLabel": a.label,
        "generation": a.generation,
        "installationId": a.installation,
        "status": a.status,
        "outcome": a.outcome,
        "reason": a.reason,
        "attempt": a.attempts,
        "createdAt": a.created,
        "finishedAt": a.finished,
        "inspection": inspection,
        "mutation": mutation,
        "changes": changes,
        "mutationAvailability": availability,
    }))
}

pub(super) async fn get(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(attempt): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let attempt = uuid_param("attemptId", &attempt)?;
        let a = load(&mut ctx.tx, &attempt).await?;
        let body = describe(&mut ctx.tx, &a, &ctx.role).await?;
        ctx.tx.commit().await?;
        Ok(ok_json(body))
    }
    .await;
    respond(&id, result)
}

// ------------------------------------------------------------------ review

struct Selection {
    worktree: String,
    action: String,
    paths: Vec<String>,
}

fn selection(obj: &Map<String, Value>, errors: &mut Vec<Value>) -> Option<Selection> {
    let worktree = string_field(obj, "worktreeId", errors).map(str::to_owned);
    if worktree.as_deref().is_some_and(|w| {
        w.len() != 32
            || !w
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    }) {
        errors.push(issue(
            "worktreeId",
            "Expected a worktree id from the inspection",
        ));
    }
    let action = string_field(obj, "action", errors).map(str::to_owned);
    if action
        .as_deref()
        .is_some_and(|a| !matches!(a, "stage" | "unstage" | "discard"))
    {
        errors.push(issue("action", "Expected stage, unstage or discard"));
    }
    let mut paths: Vec<String> = Vec::new();
    match obj.get("paths").and_then(Value::as_array) {
        Some(list) if (1..=PATHS).contains(&list.len()) => {
            for (n, v) in list.iter().enumerate() {
                match v.as_str() {
                    Some(p) if valid_path(p) && !paths.iter().any(|q| q == p) => {
                        paths.push(p.to_owned())
                    }
                    _ => errors.push(issue(&format!("paths.{n}"), "A distinct relative path")),
                }
            }
        }
        _ => errors.push(issue("paths", &format!("1-{PATHS} paths"))),
    }
    paths.sort();
    Some(Selection {
        worktree: worktree?,
        action: action?,
        paths,
    })
}

fn base(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// A reviewed change: what the preview shows and the exact instruction the worker receives.
struct Review {
    digest: String,
    worktree: Value,
    head: String,
    checksum: String,
    paths: Vec<Value>,
    instruction: Value,
    publish: (String, i32),
}

async fn review(tx: &mut Tx, a: &Attempt, sel: &Selection) -> Result<Review, Problem> {
    if a.kind != "inspect" || a.status != "completed" {
        return Err(conflict(
            "git_inspection_not_ready",
            "Review changes from a completed inspection; this one has not finished or is not an inspection.",
            vec![],
        ));
    }
    if !write_back_available() {
        return Err(unavailable());
    }
    let g = gates(tx, a).await?;
    if !g.capable {
        return Err(conflict(
            "git_inspection_unsupported",
            "This folder's installation no longer changes Git indexes (git-index-v1); nothing changed.",
            vec![],
        ));
    }
    if !g.current {
        return Err(coded(
            "folder_grant_changed",
            "The folder, its grant or its installation changed since this inspection; inspect it again. Nothing changed.",
        ));
    }
    let publish = g.publish.ok_or_else(|| grant_required("publish"))?;
    let result = a.result.clone().unwrap_or_default();
    let Some(w) = result["worktrees"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|w| w["id"] == json!(sel.worktree))
    else {
        return Err(conflict(
            "git_change_unsupported",
            "That worktree is not in this inspection.",
            vec![issue("worktreeId", "Not in this inspection")],
        ));
    };
    let entries: HashMap<&str, &Value> = w["entries"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|e| Some((e["path"].as_str()?, e)))
        .collect();
    let (diff_key, side) = match &sel.action[..] {
        "unstage" => ("stagedDiff", "staged"),
        _ => ("unstagedDiff", "unstaged"),
    };
    let mut problems = Vec::new();
    let mut paths = Vec::new();
    let mut tuples = Vec::new();
    for (n, p) in sel.paths.iter().enumerate() {
        let at = format!("paths.{n}");
        let Some(e) = entries.get(p.as_str()) else {
            problems.push(issue(&at, &format!("{p} has no change in this worktree")));
            continue;
        };
        if let Some(why) = e["unsupported"].as_str() {
            problems.push(issue(
                &at,
                &format!("{p} cannot be reviewed exactly ({why})"),
            ));
            continue;
        }
        if e[side].is_null() || e[diff_key].is_null() {
            let what = if side == "staged" {
                "a staged"
            } else {
                "an unstaged"
            };
            problems.push(issue(
                &at,
                &format!("{p} has no {what} change to {}", sel.action),
            ));
            continue;
        }
        let reference = format!("{:04}", n + 1);
        let (head, index, working) = (
            e["head"].as_str().unwrap_or_default(),
            e["index"].as_str().unwrap_or_default(),
            e["working"].as_str().unwrap_or_default(),
        );
        let (before, after) = before_after(&sel.action, head, index, working);
        let untracked = sel.action == "discard" && index == "absent";
        paths.push(json!({
            "reference": reference, "path": p, "head": head, "index": index, "working": working,
            "before": before, "after": after, "removesUntracked": untracked,
            "confirmName": if untracked { Some(base(p)) } else { None },
            "diff": e[diff_key],
        }));
        tuples.push((
            reference,
            p.clone(),
            head.to_owned(),
            index.to_owned(),
            working.to_owned(),
        ));
    }
    if !problems.is_empty() {
        return Err(conflict(
            "git_change_unsupported",
            "Some selected paths cannot be changed exactly as reviewed; nothing changed.",
            problems,
        ));
    }
    let head = w["head"]["oid"].as_str().unwrap_or("unborn").to_owned();
    let checksum = w["indexChecksum"].as_str().unwrap_or("absent").to_owned();
    let wt = w["id"].as_str().unwrap_or_default();
    let digest = change_digest(
        &sel.action,
        &a.installation,
        &a.handle,
        a.generation,
        wt,
        &head,
        &checksum,
        &tuples,
    );
    let instruction = json!({
        "action": sel.action,
        "worktreeId": wt,
        "worktree": w["path"],
        "head": head,
        "indexChecksum": checksum,
        "reviewDigest": digest,
        "paths": tuples.iter().map(|(r, p, h, i, wk)| json!({"reference": r, "path": p, "head": h, "index": i, "working": wk})).collect::<Vec<_>>(),
    });
    Ok(Review {
        digest,
        worktree: json!({"id": wt, "path": w["path"], "head": w["head"]}),
        head,
        checksum,
        paths,
        instruction,
        publish,
    })
}

fn preview_body(a: &Attempt, sel: &Selection, r: &Review) -> Value {
    json!({
        "inspectionId": a.id,
        "rootHandle": a.handle,
        "rootLabel": a.label,
        "generation": a.generation,
        "action": sel.action,
        "worktree": r.worktree,
        "head": r.head,
        "indexChecksum": r.checksum,
        "reviewDigest": r.digest,
        "paths": r.paths,
    })
}

pub(super) async fn preview(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(attempt): Path<String>,
    req: Request,
) -> Response {
    let result = async move {
        let mut ctx = scope(&app, req.headers(), None, "task.write").await?;
        let attempt = uuid_param("attemptId", &attempt)?;
        let obj = input::object(&req)?;
        let mut errors = Vec::new();
        let sel = selection(obj, &mut errors);
        input::check_keys(obj, &["worktreeId", "action", "paths"], &mut errors);
        let Some(sel) = sel.filter(|_| errors.is_empty()) else {
            return Err(input::invalid(errors));
        };
        let a = load(&mut ctx.tx, &attempt).await?;
        let r = review(&mut ctx.tx, &a, &sel).await?;
        ctx.tx.commit().await?;
        Ok(ok_json(preview_body(&a, &sel, &r)))
    }
    .await;
    respond(&id, result)
}

pub(super) async fn confirm(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(attempt): Path<String>,
    req: Request,
) -> Response {
    let rid = id.clone();
    let result = async move {
        let mut ctx = scope(&app, req.headers(), None, "task.write").await?;
        let attempt = uuid_param("attemptId", &attempt)?;
        let key = idempotency_key(req.headers())?;
        let obj = input::object(&req)?;
        let mut errors = Vec::new();
        let sel = selection(obj, &mut errors);
        let reviewed = string_field(obj, "reviewDigest", &mut errors).map(str::to_owned);
        if reviewed.as_deref().is_some_and(|d| !input::content_digest(d)) {
            errors.push(issue("reviewDigest", "Expected sha256:<64 lowercase hex>"));
        }
        let mut names: HashMap<String, String> = HashMap::new();
        match obj.get("confirmations").and_then(Value::as_array) {
            Some(list) if list.len() <= PATHS => {
                for (n, c) in list.iter().enumerate() {
                    let at = format!("confirmations.{n}");
                    let Some(c) = c.as_object() else {
                        errors.push(issue(&at, "Expected {path, name}"));
                        continue;
                    };
                    input::check_keys(c, &["path", "name"], &mut errors);
                    let p = string_field(c, "path", &mut errors).map(str::to_owned);
                    let name = string_field(c, "name", &mut errors).map(str::to_owned);
                    if let (Some(p), Some(name)) = (p, name)
                        && names.insert(p, name).is_some()
                    {
                        errors.push(issue(&at, "One confirmation per path"));
                    }
                }
            }
            _ => errors.push(issue("confirmations", &format!("At most {PATHS} confirmations"))),
        }
        input::check_keys(obj, &["worktreeId", "action", "paths", "reviewDigest", "confirmations"], &mut errors);
        let (Some(sel), Some(reviewed)) = (sel, reviewed) else {
            return Err(input::invalid(errors));
        };
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        let a = load(&mut ctx.tx, &attempt).await?;
        sqlx::query("SELECT pg_advisory_xact_lock(hashtext('git_index:' || $1 || ':' || $2))")
            .bind(&a.project)
            .bind(&key)
            .execute(&mut *ctx.tx)
            .await?;
        // A replay of the same confirmation answers with the change it queued.
        if let Some(row) = sqlx::query(
            "SELECT id::text, review_digest FROM git_index_attempts
              WHERE project_id = $1::text::uuid AND request_key = $2",
        )
        .bind(&a.project)
        .bind(&key)
        .fetch_optional(&mut *ctx.tx)
        .await?
        {
            if row.try_get::<Option<String>, _>("review_digest")?.as_deref() != Some(&reviewed[..]) {
                return Err(Problem::KeyReuse);
            }
            let m = load(&mut ctx.tx, row.try_get("id")?).await?;
            let body = describe(&mut ctx.tx, &m, &ctx.role).await?;
            ctx.tx.commit().await?;
            return Ok(ok_json(body));
        }
        let r = review(&mut ctx.tx, &a, &sel).await?;
        if r.digest != reviewed {
            return Err(conflict(
                "git_change_review_changed",
                "The inspection, worktree or a grant changed since you reviewed this change; review it again. Nothing changed.",
                vec![],
            ));
        }
        // Removing an untracked file needs its own typed confirmation, and nothing else does.
        let mut unconfirmed = Vec::new();
        let mut needed = 0;
        for p in &r.paths {
            if p["removesUntracked"] == json!(true) {
                needed += 1;
                let path = p["path"].as_str().unwrap_or_default();
                if names.get(path).map(String::as_str) != Some(base(path)) {
                    unconfirmed.push(issue(
                        "confirmations",
                        &format!("Type the exact file name {} to remove the untracked file {path}.", base(path)),
                    ));
                }
            }
        }
        if !unconfirmed.is_empty() || names.len() != needed {
            return Err(conflict(
                "git_change_confirmation_required",
                "Each untracked file to remove needs its exact name typed, and only those; nothing changed.",
                unconfirmed,
            ));
        }
        let change: String = sqlx::query_scalar(
            "INSERT INTO git_index_attempts (tenant_id, company_id, project_id, actor_id, pool_id,
                installation_id, root_id, root_generation, grant_id, grant_version, kind,
                inspection_id, write_grant_id, write_grant_version, action, instruction,
                review_digest, request_key, expires_at)
             VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,
                     $6::text::uuid,$7::text::uuid,$8,$9::text::uuid,$10,'mutate',$11::text::uuid,
                     $12::text::uuid,$13,$14,$15::text::jsonb,$16,$17, now() + interval '15 minutes')
             RETURNING id::text",
        )
        .bind(&ctx.tenant)
        .bind(&a.company)
        .bind(&a.project)
        .bind(&ctx.user)
        .bind(&a.pool)
        .bind(&a.installation)
        .bind(&a.root)
        .bind(a.generation)
        .bind(&a.grant.0)
        .bind(a.grant.1)
        .bind(&a.id)
        .bind(&r.publish.0)
        .bind(r.publish.1)
        .bind(&sel.action)
        .bind(r.instruction.to_string())
        .bind(&r.digest)
        .bind(&key)
        .fetch_one(&mut *ctx.tx)
        .await?;
        Change {
            tenant: &ctx.tenant,
            user: &ctx.user,
            id: &rid,
            key: &change,
            kind: "git_index_attempt",
            version: 1,
        }
        .record(
            &mut ctx.tx,
            "git_index_change.requested",
            "GitIndexChangeRequested",
            json!({"projectId": a.project, "action": sel.action, "paths": r.paths.len()}),
            json!({"projectId": a.project, "inspectionId": a.id, "reviewDigest": r.digest}),
        )
        .await?;
        let m = load(&mut ctx.tx, &change).await?;
        let body = describe(&mut ctx.tx, &m, &ctx.role).await?;
        ctx.tx.commit().await?;
        Ok(accepted(body))
    }
    .await;
    respond(&id, result)
}
