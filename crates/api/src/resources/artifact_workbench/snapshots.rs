//! Named snapshots of one source or successor revision, their comparison with the current head,
//! and restore through the 22c save path.
//!
//! A snapshot is a reference: the criterion selection, the source identity, the edit document and
//! revision, and the digest the bytes had when it was taken. Every read, comparison and restore
//! re-resolves the selection under the caller's current access, checks the source identity and
//! re-hashes the revision's bytes. Restore needs `task.write`, `If-Match: "<head>"` (the head the
//! person compared against) and an Idempotency-Key; it submits the historical bytes to
//! [`commit`], so a changed head is 412 `artifact_edit_head_changed` with the current head (and
//! nothing is written), bytes equal to the head are reported `unchanged`, and the receipt binds the
//! snapshot, historical revision, checked head and the new successor.
use super::*;
use axum::extract::Request;
use axum::http::StatusCode;

struct Snap {
    id: String,
    name: String,
    sel: Sel,
    ident: Ident,
    document: Option<String>,
    revision: i32,
    sha: String,
    bytes: i32,
    created: String,
}

macro_rules! snap_columns {
    () => {
        "s.id::text,s.name,s.task_id::text,s.sel_position,s.sel_criterion,
    s.sel_task_version,s.sel_transition_id::text,s.evidence_id::text,s.source_kind,
    s.artifact_id::text,s.event_seq,s.source_sha256,s.document_id::text,s.revision,s.sha256,
    s.size_bytes,to_char(s.created_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')"
    };
}

fn snap(r: &sqlx::postgres::PgRow) -> Result<Snap, sqlx::Error> {
    Ok(Snap {
        id: r.try_get(0)?,
        name: r.try_get(1)?,
        sel: Sel {
            task: r.try_get(2)?,
            position: r.try_get(3)?,
            criterion: r.try_get(4)?,
            version: r.try_get(5)?,
            transition: r.try_get(6)?,
            evidence: r.try_get(7)?,
        },
        ident: Ident {
            kind: r.try_get(8)?,
            artifact: r.try_get(9)?,
            seq: r.try_get(10)?,
            sha256: r.try_get(11)?,
        },
        document: r.try_get(12)?,
        revision: r.try_get(13)?,
        sha: r.try_get(14)?,
        bytes: r.try_get(15)?,
        created: r.try_get(16)?,
    })
}

/// The snapshot as the caller may see it now: its address always, its source only when readable.
fn snap_dto(s: &Snap, r: &Resolved) -> Value {
    let readable = r.readable();
    json!({"snapshotId":s.id,"name":s.name,"taskId":s.sel.task,"selection":s.sel.dto(),
        "state":r.state,"reason":r.reason,
        "source": if readable { r.doc["source"].clone() } else { Value::Null },
        "documentId":s.document,"revision":s.revision,"sha256":s.sha,"bytes":s.bytes,
        "createdAt":s.created})
}

async fn load(ctx: &mut TenantScope, project: &str, key: &str) -> Result<Snap, Problem> {
    let key = uuid_param("snapshotId", key)?;
    let row = sqlx::query(concat!(
        "SELECT ",
        snap_columns!(),
        " FROM artifact_workbench_snapshots s
          WHERE s.tenant_id=$1::text::uuid AND s.project_id=$2::text::uuid AND s.id=$3::text::uuid
            AND s.user_id=$4::text::uuid"
    ))
    .bind(&ctx.tenant)
    .bind(project)
    .bind(&key)
    .bind(&ctx.user)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::MissingDetail(
        "No such snapshot: it was never yours, or its source was deleted.",
    ))?;
    Ok(snap(&row)?)
}

/// Re-resolve a snapshot and read its bytes again (404 when it is not readable now).
async fn reopen(ctx: &mut TenantScope, s: &Snap) -> Result<(Resolved, Value, String), Problem> {
    let r = resolve(ctx, &s.sel, Some(&s.ident)).await?;
    let Some(e) = r.editable.as_ref().filter(|_| r.readable()) else {
        return Err(Problem::MissingDetail(
            "This snapshot cannot be opened now: its evidence is not readable by you, or it changed.",
        ));
    };
    if r.doc["documentId"].as_str() != s.document.as_deref() && s.revision > 0 {
        return Err(Problem::Missing);
    }
    let (entry, text) = content(ctx, e, i64::from(s.revision)).await?;
    if entry["sha256"].as_str() != Some(s.sha.as_str()) {
        return Err(Problem::Missing);
    }
    Ok((r, entry, text))
}

pub(super) async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let (_, project) = project(&mut ctx, &key).await?;
        let rows = sqlx::query(concat!(
            "SELECT ",
            snap_columns!(),
            " FROM artifact_workbench_snapshots s
              WHERE s.tenant_id=$1::text::uuid AND s.project_id=$2::text::uuid
                AND s.user_id=$3::text::uuid
              ORDER BY s.created_at DESC, s.id LIMIT $4"
        ))
        .bind(&ctx.tenant)
        .bind(&project)
        .bind(&ctx.user)
        .bind(SNAPSHOTS_LISTED)
        .fetch_all(&mut *ctx.tx)
        .await?;
        let mut items = vec![];
        for row in &rows {
            let s = snap(row)?;
            let r = resolve(&mut ctx, &s.sel, Some(&s.ident)).await?;
            items.push(snap_dto(&s, &r));
        }
        ctx.tx.commit().await?;
        Ok::<_, Problem>((HEADERS, Entity(json!({"items":items}))).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

pub(super) async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    let result = async move {
        let mut ctx = scope(&app, req.headers(), None, "task.write").await?;
        let (company, project) = project(&mut ctx, &key).await?;
        let obj = super::super::input::object(&req)?;
        let mut errors = vec![];
        let tab = match obj.get("tabId") {
            Some(Value::String(s)) if super::super::valid_dto_uuid(s) => s.to_lowercase(),
            _ => {
                errors.push(crate::tenants::issue("tabId", "Invalid UUID"));
                String::new()
            }
        };
        let revision = match obj.get("revision").and_then(Value::as_i64) {
            Some(n) if (0..=100_000).contains(&n) => n,
            _ => {
                errors.push(crate::tenants::issue(
                    "revision",
                    "Expected a revision number from 0 to 100000.",
                ));
                0
            }
        };
        let name = match obj.get("name").and_then(Value::as_str).map(str::trim) {
            Some(s) if (1..=120).contains(&s.chars().count()) => s.to_owned(),
            _ => {
                errors.push(crate::tenants::issue(
                    "name",
                    "Expected 1 to 120 characters.",
                ));
                String::new()
            }
        };
        super::super::input::check_keys(obj, &["tabId", "revision", "name"], &mut errors);
        if !errors.is_empty() {
            return Err(super::super::input::invalid(errors));
        }
        let Some((workbench, ..)) = layout_row(&mut ctx, &project, false).await? else {
            return Err(Problem::Missing);
        };
        let t = tabs(&mut ctx, &workbench)
            .await?
            .into_iter()
            .find(|t| t.id == tab)
            .ok_or(Problem::Missing)?;
        let r = resolve(&mut ctx, &t.sel, Some(&t.ident)).await?;
        let Some(e) = r.editable.as_ref().filter(|_| r.readable()) else {
            return Err(Problem::CodedConflict(
                "artifact_workbench_tab_unavailable",
                format!(
                    "This tab cannot be read now ({}). No snapshot was taken.",
                    r.state
                ),
                None,
            ));
        };
        // The named revision, read again and re-hashed: a snapshot only references verified bytes.
        let (entry, _) = content(&mut ctx, e, revision).await?;
        let document = (revision > 0).then(|| e.document.clone()).flatten();
        let row = sqlx::query(concat!(
            "WITH s AS (
               INSERT INTO artifact_workbench_snapshots
                 (tenant_id,company_id,project_id,user_id,name,task_id,sel_position,sel_criterion,
                  sel_task_version,sel_transition_id,evidence_id,source_kind,artifact_id,event_seq,
                  source_sha256,document_id,revision,sha256,size_bytes)
               VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,
                       $6::text::uuid,$7,$8,$9,$10::text::uuid,$11::text::uuid,$12,$13::text::uuid,
                       $14,$15,$16::text::uuid,$17,$18,$19)
               RETURNING *)
             SELECT ",
            snap_columns!(),
            " FROM s"
        ))
        .bind(&ctx.tenant)
        .bind(&company)
        .bind(&project)
        .bind(&ctx.user)
        .bind(&name)
        .bind(&t.sel.task)
        .bind(t.sel.position)
        .bind(&t.sel.criterion)
        .bind(t.sel.version)
        .bind(&t.sel.transition)
        .bind(&t.sel.evidence)
        .bind(&t.ident.kind)
        .bind(&t.ident.artifact)
        .bind(t.ident.seq)
        .bind(&t.ident.sha256)
        .bind(&document)
        .bind(revision as i32)
        .bind(entry["sha256"].as_str().unwrap_or_default())
        .bind(entry["bytes"].as_i64().unwrap_or(0) as i32)
        .fetch_one(&mut *ctx.tx)
        .await?;
        let s = snap(&row)?;
        touch(&mut ctx, &project).await?;
        let dto = snap_dto(&s, &r);
        ctx.tx.commit().await?;
        Ok::<_, Problem>((StatusCode::CREATED, HEADERS, Entity(dto)).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

pub(super) async fn read(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((key, snapshot)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let (_, project) = project(&mut ctx, &key).await?;
        let s = load(&mut ctx, &project, &snapshot).await?;
        let (r, entry, text) = reopen(&mut ctx, &s).await?;
        ctx.tx.commit().await?;
        let dto = json!({"snapshot":snap_dto(&s, &r),"revision":entry,
            "editableKind":r.doc["editableKind"],"text":text});
        Ok::<_, Problem>((HEADERS, Entity(dto)).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

pub(super) async fn compare(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((key, snapshot)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let (_, project) = project(&mut ctx, &key).await?;
        let s = load(&mut ctx, &project, &snapshot).await?;
        let (r, entry, text) = reopen(&mut ctx, &s).await?;
        let e = r.editable.as_ref().ok_or(Problem::Missing)?;
        let head_n = r.doc["head"]["revision"].as_i64().unwrap_or(0);
        let (head, head_text) = content(&mut ctx, e, head_n).await?;
        ctx.tx.commit().await?;
        let identical = entry["sha256"] == head["sha256"];
        let diff = if identical {
            Value::Null
        } else {
            tokio::task::spawn_blocking(move || {
                aicos_workspace::diff::line_diff(&text, &head_text, 400, 500, 1_000_000, 3)
            })
            .await
            .map_err(|_| Problem::Internal)?
        };
        let dto = json!({"snapshot":snap_dto(&s, &r),"historical":entry,"head":head,
            "identical":identical,"diff":diff});
        Ok::<_, Problem>(
            (
                HEADERS,
                [(header::ETAG, format!("\"{head_n}\""))],
                Entity(dto),
            )
                .into_response(),
        )
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

/// A stored restore receipt as the contract's `ArtifactWorkbenchRestoreReceipt`.
async fn receipt_dto(
    ctx: &mut TenantScope,
    key: &str,
    replayed: bool,
) -> Result<Option<(Value, String)>, Problem> {
    let row = sqlx::query(
        "SELECT r.id::text,r.snapshot_id::text,r.historical_revision,r.historical_sha256,
                r.checked_head,r.checked_head_sha256,r.outcome,r.document_id::text,
                r.successor_revision,r.request_sha256,
                to_char(r.created_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')
           FROM artifact_workbench_restores r
          WHERE r.tenant_id=$1::text::uuid AND r.user_id=$2::text::uuid AND r.idempotency_key=$3",
    )
    .bind(&ctx.tenant)
    .bind(&ctx.user)
    .bind(key)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    let Some(r) = row else { return Ok(None) };
    let document: Option<String> = r.try_get(7)?;
    let successor: Option<i32> = r.try_get(8)?;
    let entry = match (&document, successor) {
        (Some(doc), Some(n)) => {
            let row = sqlx::query(concat!(
                "SELECT ",
                crate::resources::artifact_edits::revision_columns!(),
                " FROM artifact_edit_revisions
                  WHERE tenant_id=$1::text::uuid AND document_id=$2::text::uuid AND revision=$3"
            ))
            .bind(&ctx.tenant)
            .bind(doc)
            .bind(n)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .ok_or(Problem::Missing)?;
            super::super::artifact_edits::revision_entry(&row)?
        }
        _ => Value::Null,
    };
    let dto = json!({"state":r.try_get::<String,_>(6)?,"receiptId":r.try_get::<String,_>(0)?,
        "snapshotId":r.try_get::<String,_>(1)?,
        "historical":{"revision":r.try_get::<i32,_>(2)?,"sha256":r.try_get::<String,_>(3)?},
        "checkedHead":{"revision":r.try_get::<i32,_>(4)?,"sha256":r.try_get::<String,_>(5)?},
        "documentId":document,"successor":entry,"replayed":replayed,
        "restoredAt":r.try_get::<String,_>(10)?});
    Ok(Some((dto, r.try_get(9)?)))
}

fn receipt_response(dto: Value) -> Response {
    let status = if dto["state"] == "restored" {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    (status, HEADERS, Entity(dto)).into_response()
}

pub(super) async fn restore(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((key, snapshot)): Path<(String, String)>,
    req: Request,
) -> Response {
    restore_inner(&app, &id, key, snapshot, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn restore_inner(
    app: &App,
    id: &RequestId,
    key: String,
    snapshot: String,
    req: Request,
) -> Result<Response, Problem> {
    // The destination write, authorized on its own: auditors and readers stop here.
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let (_, project) = project(&mut ctx, &key).await?;
    let expected = if_match(
        req.headers(),
        "If-Match must be the quoted head revision you compared the snapshot with.",
    )?;
    let idem = idempotency_key(req.headers())?;
    let obj = super::super::input::object(&req)?;
    let mut errors = vec![];
    let confirmed = match obj.get("snapshotSha256") {
        Some(Value::String(s)) if super::super::input::content_digest(s) => s.clone(),
        _ => {
            errors.push(crate::tenants::issue(
                "snapshotSha256",
                "Invalid string: must match pattern",
            ));
            String::new()
        }
    };
    super::super::input::check_keys(obj, &["snapshotSha256"], &mut errors);
    if !errors.is_empty() {
        return Err(super::super::input::invalid(errors));
    }
    let s = load(&mut ctx, &project, &snapshot).await?;
    if confirmed != s.sha {
        return Err(Problem::CodedConflict(
            "artifact_workbench_snapshot_mismatch",
            "These are not the bytes of this snapshot. Nothing was restored; compare it again."
                .into(),
            Some(json!([{"path":"snapshotSha256","message":"Not this snapshot's digest."}])),
        ));
    }
    // One restore or save per caller and key at a time (the 22c lock).
    sqlx::query(
        "SELECT pg_advisory_xact_lock(hashtextextended('artifact_edit:' || $1 || ':' || $2, 0))",
    )
    .bind(&ctx.user)
    .bind(&idem)
    .execute(&mut *ctx.tx)
    .await?;
    // The full selection, re-authorized now, and the historical bytes re-hashed.
    let r = resolve(&mut ctx, &s.sel, Some(&s.ident)).await?;
    let Some(e) = r.editable.filter(|_| r.state == "editable") else {
        if r.reason.as_deref() == Some("denied") {
            return Err(Problem::ForbiddenDetail(
                "You may no longer read this evidence's source, so nothing was restored.",
            ));
        }
        return Err(Problem::CodedConflict(
            "artifact_edit_unavailable",
            format!(
                "This snapshot's evidence cannot be edited now ({}). Nothing was restored.",
                r.state
            ),
            None,
        ));
    };
    let request = super::super::artifact_derivatives::source::digest(
        format!("restore\n{}\n{expected}\n{}", s.id, s.sha).as_bytes(),
    );
    if let Some((dto, hash)) = receipt_dto(&mut ctx, &idem, true).await? {
        if hash != request {
            return Err(Problem::KeyReuse);
        }
        ctx.tx.commit().await?;
        return Ok(receipt_response(dto));
    }
    let (_, text) = content(&mut ctx, &e, i64::from(s.revision)).await?;
    if super::super::artifact_derivatives::source::digest(text.as_bytes()) != s.sha {
        return Err(Problem::Missing);
    }
    let company = r.company.clone();
    let scope_ids = (r.company.clone(), r.project.clone());
    let task = s.sel.task.clone();
    let head = &r.doc["head"];
    let at_head = head["revision"].as_i64() == Some(i64::from(expected));
    let (outcome, document, successor, head_sha) =
        if at_head && head["sha256"].as_str() == Some(s.sha.as_str()) {
            // The checked head already holds these bytes: report it, write no successor.
            (
                "unchanged",
                r.doc["documentId"].as_str().map(str::to_owned),
                None,
                s.sha.clone(),
            )
        } else {
            match commit(&mut ctx, &task, e, &scope_ids, expected, &idem, &text).await? {
                Commit::Saved {
                    document, entry, ..
                } => (
                    "restored",
                    Some(document),
                    entry["revision"].as_i64().map(|n| n as i32),
                    entry["baseSha256"].as_str().unwrap_or_default().to_owned(),
                ),
                // An intervening save: nothing is written; compare again against the returned head.
                Commit::HeadChanged { head, draft } => return Ok(head_changed(id, head, draft)),
                Commit::Unchanged { document, head } => (
                    "unchanged",
                    document,
                    None,
                    head["sha256"].as_str().unwrap_or_default().to_owned(),
                ),
            }
        };
    sqlx::query(
        "INSERT INTO artifact_workbench_restores
           (tenant_id,company_id,snapshot_id,user_id,historical_revision,historical_sha256,
            checked_head,checked_head_sha256,outcome,document_id,successor_revision,
            idempotency_key,request_sha256)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6,$7,$8,$9,
                 $10::text::uuid,$11,$12,$13)",
    )
    .bind(&ctx.tenant)
    .bind(&company)
    .bind(&s.id)
    .bind(&ctx.user)
    .bind(s.revision)
    .bind(&s.sha)
    .bind(expected)
    .bind(&head_sha)
    .bind(outcome)
    .bind(&document)
    .bind(successor)
    .bind(&idem)
    .bind(&request)
    .execute(&mut *ctx.tx)
    .await?;
    touch(&mut ctx, &project).await?;
    let (dto, _) = receipt_dto(&mut ctx, &idem, false)
        .await?
        .ok_or(Problem::Internal)?;
    ctx.tx.commit().await?;
    Ok(receipt_response(dto))
}
