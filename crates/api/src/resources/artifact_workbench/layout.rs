//! `PUT /v1/projects/{projectId}/artifact-workbench` (task.write; If-Match: the layout revision,
//! `"0"` when there is none): replace the caller's tabs, their order, panes, pins, shown revisions,
//! split mode and active tabs.
//!
//! A tab keeps its selection for life (a different selection is a new tab). A new tab must name a
//! task of this project whose criterion evidence the caller may read now. Closing a tab that holds
//! a draft needs an explicit **Discard draft** (`discardDrafts`); otherwise nothing changes and the
//! pending drafts are named (`artifact_workbench_draft_pending`), so the client asks **Save**,
//! **Discard draft** or **Cancel close**. A stale revision changes nothing and returns the current
//! layout (`artifact_workbench_layout_changed`).
use super::*;
use axum::extract::Request;
use axum::http::StatusCode;
use std::collections::{HashMap, HashSet};

struct TabIn {
    id: String,
    pane: String,
    pinned: bool,
    sel: Sel,
    selected: i32,
}

struct Body {
    split: String,
    primary: Option<String>,
    secondary: Option<String>,
    tabs: Vec<TabIn>,
    discard: Vec<String>,
}

fn uuid_at(v: Option<&Value>, at: &str, errors: &mut Vec<Value>) -> Option<String> {
    match v {
        Some(Value::String(s)) if super::super::valid_dto_uuid(s) => Some(s.to_lowercase()),
        _ => {
            errors.push(crate::tenants::issue(at, "Invalid UUID"));
            None
        }
    }
}

fn body(req: &Request) -> Result<Body, Problem> {
    let obj = super::super::input::object(req)?;
    let mut errors = vec![];
    let split = match obj.get("split").and_then(Value::as_str) {
        Some(s @ ("single" | "split")) => s.to_owned(),
        _ => {
            errors.push(crate::tenants::issue(
                "split",
                "Invalid option: expected one of \"single\"|\"split\"",
            ));
            String::new()
        }
    };
    let (mut primary, mut secondary) = (None, None);
    match obj.get("active") {
        Some(Value::Object(a)) => {
            for (k, slot) in [("primary", &mut primary), ("secondary", &mut secondary)] {
                match a.get(k) {
                    None | Some(Value::Null) => {}
                    v => *slot = uuid_at(v, &format!("active.{k}"), &mut errors),
                }
            }
            if a.keys().any(|k| k != "primary" && k != "secondary") {
                errors.push(crate::tenants::issue("active", "Unrecognized key"));
            }
        }
        _ => errors.push(crate::tenants::issue(
            "active",
            "Invalid input: expected object",
        )),
    }
    let mut tabs = vec![];
    match obj.get("tabs") {
        Some(Value::Array(items)) if items.len() <= TABS_MAX => {
            for (i, item) in items.iter().enumerate() {
                let at = format!("tabs.{i}");
                let Some(o) = item.as_object() else {
                    errors.push(crate::tenants::issue(&at, "Invalid input: expected object"));
                    continue;
                };
                let id = uuid_at(o.get("tabId"), &format!("{at}.tabId"), &mut errors);
                let task = uuid_at(o.get("taskId"), &format!("{at}.taskId"), &mut errors);
                let pane = match o.get("pane").and_then(Value::as_str) {
                    Some(p @ ("primary" | "secondary")) => p.to_owned(),
                    _ => {
                        errors.push(crate::tenants::issue(
                            &format!("{at}.pane"),
                            "Invalid option: expected one of \"primary\"|\"secondary\"",
                        ));
                        String::new()
                    }
                };
                let pinned = match o.get("pinned") {
                    Some(Value::Bool(b)) => *b,
                    _ => {
                        errors.push(crate::tenants::issue(
                            &format!("{at}.pinned"),
                            "Invalid input: expected boolean",
                        ));
                        false
                    }
                };
                let selected = match o.get("selectedRevision").and_then(Value::as_i64) {
                    Some(n) if (0..=100_000).contains(&n) => n as i32,
                    _ => {
                        errors.push(crate::tenants::issue(
                            &format!("{at}.selectedRevision"),
                            "Expected a revision number from 0 to 100000.",
                        ));
                        0
                    }
                };
                let sel = selection_body(
                    task.as_deref().unwrap_or(""),
                    o.get("selection"),
                    &format!("{at}.selection"),
                    &mut errors,
                );
                super::super::input::check_keys(
                    o,
                    &[
                        "tabId",
                        "pane",
                        "pinned",
                        "taskId",
                        "selection",
                        "selectedRevision",
                    ],
                    &mut errors,
                );
                if let (Some(id), Some(_), Some(sel)) = (id, task, sel) {
                    tabs.push(TabIn {
                        id,
                        pane,
                        pinned,
                        sel,
                        selected,
                    });
                }
            }
        }
        Some(Value::Array(_)) => errors.push(crate::tenants::issue(
            "tabs",
            &format!("Too big: expected array to have <={TABS_MAX} items"),
        )),
        _ => errors.push(crate::tenants::issue(
            "tabs",
            "Invalid input: expected array",
        )),
    }
    let mut discard = vec![];
    match obj.get("discardDrafts") {
        None => {}
        Some(Value::Array(items)) if items.len() <= TABS_MAX => {
            for (i, v) in items.iter().enumerate() {
                if let Some(id) = uuid_at(Some(v), &format!("discardDrafts.{i}"), &mut errors) {
                    discard.push(id);
                }
            }
        }
        _ => errors.push(crate::tenants::issue(
            "discardDrafts",
            "Invalid input: expected an array of at most 12 tab IDs",
        )),
    }
    super::super::input::check_keys(
        obj,
        &["split", "active", "tabs", "discardDrafts"],
        &mut errors,
    );
    let mut seen = HashSet::new();
    for (i, t) in tabs.iter().enumerate() {
        if !seen.insert(t.id.clone()) {
            errors.push(crate::tenants::issue(
                &format!("tabs.{i}.tabId"),
                "Each tab appears once.",
            ));
        }
    }
    for (k, active) in [("primary", &primary), ("secondary", &secondary)] {
        if let Some(a) = active
            && !tabs.iter().any(|t| &t.id == a && t.pane == k)
        {
            errors.push(crate::tenants::issue(
                &format!("active.{k}"),
                "The active tab of a pane must be one of its tabs.",
            ));
        }
    }
    if !errors.is_empty() {
        return Err(super::super::input::invalid(errors));
    }
    Ok(Body {
        split,
        primary,
        secondary,
        tabs,
        discard,
    })
}

fn layout_changed(id: &RequestId, current: Value) -> Response {
    let n = current["revision"].as_i64().unwrap_or(0);
    let body = json!({"type":"urn:aicos:problem:artifact_workbench_layout_changed",
        "title":"Precondition Failed","status":412,"code":"artifact_workbench_layout_changed",
        "detail":format!("Your workbench changed (revision {n}) since this page loaded, for example in another window. Nothing was changed; the current layout is returned."),
        "correlationId":id.0,"workbench":current});
    let mut res = (
        StatusCode::PRECONDITION_FAILED,
        HEADERS,
        [(header::ETAG, format!("\"{n}\""))],
        Entity(body),
    )
        .into_response();
    res.headers_mut().insert(
        header::CONTENT_TYPE,
        axum::http::HeaderValue::from_static("application/problem+json; charset=utf-8"),
    );
    res
}

fn unavailable(detail: String, at: String) -> Problem {
    Problem::CodedConflict(
        "artifact_workbench_tab_unavailable",
        detail,
        Some(json!([{"path":at,"message":"Not available to open in this workbench."}])),
    )
}

pub(super) async fn update(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    inner(&app, &id, key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn inner(app: &App, id: &RequestId, key: String, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let (company, project) = project(&mut ctx, &key).await?;
    let expected = if_match(
        req.headers(),
        "If-Match must be the quoted workbench revision you loaded, such as \"0\" for none.",
    )?;
    let b = body(&req)?;
    // The caller's layout, locked; created on the first update.
    let (workbench, created) = match layout_row(&mut ctx, &project, true).await? {
        Some((wb, revision, ..)) => {
            if revision != expected {
                let current = workbench_dto(&mut ctx, &project).await?;
                return Ok(layout_changed(id, current));
            }
            (wb, false)
        }
        None => {
            if expected != 0 {
                let current = workbench_dto(&mut ctx, &project).await?;
                return Ok(layout_changed(id, current));
            }
            let made: Option<String> = sqlx::query_scalar(
                "INSERT INTO artifact_workbenches (tenant_id,company_id,project_id,user_id,split)
                 VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5)
                 ON CONFLICT (tenant_id,project_id,user_id) DO NOTHING RETURNING id::text",
            )
            .bind(&ctx.tenant)
            .bind(&company)
            .bind(&project)
            .bind(&ctx.user)
            .bind(&b.split)
            .fetch_optional(&mut *ctx.tx)
            .await?;
            match made {
                Some(wb) => (wb, true),
                None => {
                    let current = workbench_dto(&mut ctx, &project).await?;
                    return Ok(layout_changed(id, current));
                }
            }
        }
    };
    let existing: HashMap<String, Tab> = tabs(&mut ctx, &workbench)
        .await?
        .into_iter()
        .map(|t| (t.id.clone(), t))
        .collect();
    let known: HashSet<&String> = existing
        .keys()
        .chain(b.tabs.iter().map(|t| &t.id))
        .collect();
    if let Some(i) = b.discard.iter().position(|d| !known.contains(d)) {
        return Err(super::super::input::invalid(vec![crate::tenants::issue(
            &format!("discardDrafts.{i}"),
            "Not a tab of this workbench.",
        )]));
    }
    // Dirty close: a closed tab's draft goes only by an explicit Discard draft.
    let pending: Vec<&String> = existing
        .values()
        .filter(|t| t.draft.is_some() && !b.tabs.iter().any(|n| n.id == t.id))
        .map(|t| &t.id)
        .filter(|t| !b.discard.contains(t))
        .collect();
    if !pending.is_empty() {
        return Err(Problem::CodedConflict(
            "artifact_workbench_draft_pending",
            "A tab you are closing has unsaved changes. Nothing was changed: save it, discard the draft, or cancel the close.".into(),
            Some(json!(pending.iter().map(|t| json!({"path":format!("tabs.{t}"),"message":"Unsaved draft"})).collect::<Vec<_>>())),
        ));
    }
    let mut ids = HashMap::new();
    for (i, t) in b.tabs.iter().enumerate() {
        let at = format!("tabs.{i}");
        match existing.get(&t.id) {
            Some(old) => {
                if old.sel != t.sel {
                    return Err(super::super::input::invalid(vec![crate::tenants::issue(
                        &format!("{at}.selection"),
                        "A tab keeps the selection it was opened with; open a new tab instead.",
                    )]));
                }
                // A shown revision is checked against what the caller can read now.
                if t.selected != old.selected {
                    let r = resolve(&mut ctx, &t.sel, Some(&old.ident)).await?;
                    if !r.readable()
                        || i64::from(t.selected) > r.doc["head"]["revision"].as_i64().unwrap_or(0)
                    {
                        return Err(unavailable(
                            "That revision cannot be shown in this tab now. Nothing was changed."
                                .into(),
                            format!("{at}.selectedRevision"),
                        ));
                    }
                }
            }
            None => {
                let in_project: Option<String> = sqlx::query_scalar(
                    "SELECT project_id::text FROM tasks WHERE id=$1::text::uuid AND tenant_id=$2::text::uuid",
                )
                .bind(&t.sel.task)
                .bind(&ctx.tenant)
                .fetch_optional(&mut *ctx.tx)
                .await?;
                match in_project {
                    None => return Err(Problem::Missing),
                    Some(p) if p != project => {
                        return Err(unavailable(
                            "That task is in another project; open it in that project's workbench. Nothing was changed.".into(),
                            format!("{at}.taskId"),
                        ));
                    }
                    Some(_) => {}
                }
                let r = resolve(&mut ctx, &t.sel, None).await?;
                let (true, Some(e)) = (r.readable(), r.editable.as_ref()) else {
                    if r.reason.as_deref() == Some("denied") {
                        return Err(Problem::ForbiddenDetail(
                            "You may not read this evidence, so it cannot be opened in a tab.",
                        ));
                    }
                    return Err(unavailable(
                        format!(
                            "This evidence cannot be opened as text now ({}). Nothing was changed.",
                            r.state
                        ),
                        format!("{at}.selection"),
                    ));
                };
                if i64::from(t.selected) > r.doc["head"]["revision"].as_i64().unwrap_or(0) {
                    return Err(unavailable(
                        "That revision does not exist yet. Nothing was changed.".into(),
                        format!("{at}.selectedRevision"),
                    ));
                }
                ids.insert(t.id.clone(), ident_of(e));
            }
        }
    }
    // Closed tabs (their drafts cascade, explicitly discarded above) and discarded drafts.
    let keep: Vec<String> = b.tabs.iter().map(|t| t.id.clone()).collect();
    sqlx::query(
        "DELETE FROM artifact_workbench_drafts
          WHERE tenant_id=$1::text::uuid AND workbench_id=$2::text::uuid
            AND tab_id = ANY($3::text[]::uuid[])",
    )
    .bind(&ctx.tenant)
    .bind(&workbench)
    .bind(&b.discard)
    .execute(&mut *ctx.tx)
    .await?;
    sqlx::query(
        "DELETE FROM artifact_workbench_tabs
          WHERE tenant_id=$1::text::uuid AND workbench_id=$2::text::uuid
            AND NOT (tab_id = ANY($3::text[]::uuid[]))",
    )
    .bind(&ctx.tenant)
    .bind(&workbench)
    .bind(&keep)
    .execute(&mut *ctx.tx)
    .await?;
    for (ord, t) in b.tabs.iter().enumerate() {
        match ids.get(&t.id) {
            None => {
                sqlx::query(
                    "UPDATE artifact_workbench_tabs SET ord=$4,pane=$5,pinned=$6,selected_revision=$7
                      WHERE tenant_id=$1::text::uuid AND workbench_id=$2::text::uuid
                        AND tab_id=$3::text::uuid",
                )
                .bind(&ctx.tenant)
                .bind(&workbench)
                .bind(&t.id)
                .bind(ord as i32)
                .bind(&t.pane)
                .bind(t.pinned)
                .bind(t.selected)
                .execute(&mut *ctx.tx)
                .await?;
            }
            Some(ident) => {
                sqlx::query(
                    "INSERT INTO artifact_workbench_tabs
                       (tenant_id,company_id,project_id,workbench_id,user_id,tab_id,ord,pane,pinned,
                        task_id,sel_position,sel_criterion,sel_task_version,sel_transition_id,
                        evidence_id,source_kind,artifact_id,event_seq,source_sha256,selected_revision)
                     VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,
                             $5::text::uuid,$6::text::uuid,$7,$8,$9,$10::text::uuid,$11,$12,$13,
                             $14::text::uuid,$15::text::uuid,$16,$17::text::uuid,$18,$19,$20)",
                )
                .bind(&ctx.tenant)
                .bind(&company)
                .bind(&project)
                .bind(&workbench)
                .bind(&ctx.user)
                .bind(&t.id)
                .bind(ord as i32)
                .bind(&t.pane)
                .bind(t.pinned)
                .bind(&t.sel.task)
                .bind(t.sel.position)
                .bind(&t.sel.criterion)
                .bind(t.sel.version)
                .bind(&t.sel.transition)
                .bind(&t.sel.evidence)
                .bind(&ident.kind)
                .bind(&ident.artifact)
                .bind(ident.seq)
                .bind(&ident.sha256)
                .bind(t.selected)
                .execute(&mut *ctx.tx)
                .await
                .map_err(|e| match &e {
                    // A tab ID already used by another of the caller's workbenches.
                    sqlx::Error::Database(d) if d.code().as_deref() == Some("23505") => {
                        unavailable(
                            "That tab ID is already used; open the tab with a new ID.".into(),
                            "tabs".into(),
                        )
                    }
                    _ => Problem::from(e),
                })?;
            }
        }
    }
    macro_rules! layout_update {
        ($bump:literal) => {
            concat!(
                "UPDATE artifact_workbenches SET ",
                $bump,
                "split=$3,active_primary=$4::text::uuid,
                        active_secondary=$5::text::uuid,last_used_at=now()
                  WHERE tenant_id=$1::text::uuid AND id=$2::text::uuid"
            )
        };
    }
    sqlx::query(if created {
        layout_update!("")
    } else {
        layout_update!("revision=revision+1,")
    })
    .bind(&ctx.tenant)
    .bind(&workbench)
    .bind(&b.split)
    .bind(&b.primary)
    .bind(&b.secondary)
    .execute(&mut *ctx.tx)
    .await?;
    let dto = workbench_dto(&mut ctx, &project).await?;
    ctx.tx.commit().await?;
    Ok(with_etag(StatusCode::OK, dto))
}
