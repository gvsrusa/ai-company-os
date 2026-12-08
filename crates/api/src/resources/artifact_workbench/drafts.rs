//! The recoverable draft of one tab (personal, bounded, last write wins).
//!
//! `PUT …/tabs/{tabId}/draft` (task.write) stores `{baseRevision, content}`: the edit revision the
//! person started from (checked to exist and re-hashed now), the head seen now, and the bytes.
//! The tab's selection is re-resolved first: a draft is kept only for text the caller may edit
//! now. `DELETE` is **Discard draft** (204 whether or not one existed).
use super::*;
use axum::extract::Request;
use axum::http::StatusCode;

async fn own_tab(
    ctx: &mut TenantScope,
    project: &str,
    tab: &str,
) -> Result<(String, Tab), Problem> {
    let Some((workbench, ..)) = layout_row(ctx, project, false).await? else {
        return Err(Problem::Missing);
    };
    let t = tabs(ctx, &workbench)
        .await?
        .into_iter()
        .find(|t| t.id == tab)
        .ok_or(Problem::Missing)?;
    Ok((workbench, t))
}

pub(super) async fn write(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((key, tab)): Path<(String, String)>,
    req: Request,
) -> Response {
    let result = async move {
        let mut ctx = scope(&app, req.headers(), None, "task.write").await?;
        let (company, project) = project(&mut ctx, &key).await?;
        let tab = uuid_param("tabId", &tab)?;
        let obj = super::super::input::object(&req)?;
        let mut errors = vec![];
        let base = match obj.get("baseRevision").and_then(Value::as_i64) {
            Some(n) if (0..=100_000).contains(&n) => n,
            _ => {
                errors.push(crate::tenants::issue(
                    "baseRevision",
                    "Expected a revision number from 0 to 100000.",
                ));
                0
            }
        };
        let text = match obj.get("content") {
            Some(Value::String(s)) if s.len() > super::super::artifact_edits::CONTENT_MAX => {
                return Err(Problem::LargeBody);
            }
            Some(Value::String(s)) if s.contains('\0') => {
                errors.push(crate::tenants::issue("content", "Text cannot contain NUL."));
                String::new()
            }
            Some(Value::String(s)) => s.clone(),
            _ => {
                errors.push(crate::tenants::issue(
                    "content",
                    "Invalid input: expected string",
                ));
                String::new()
            }
        };
        super::super::input::check_keys(obj, &["baseRevision", "content"], &mut errors);
        if !errors.is_empty() {
            return Err(super::super::input::invalid(errors));
        }
        let (workbench, t) = own_tab(&mut ctx, &project, &tab).await?;
        let r = resolve(&mut ctx, &t.sel, Some(&t.ident)).await?;
        let Some(e) = r.editable.as_ref().filter(|_| r.state == "editable") else {
            if r.reason.as_deref() == Some("denied") {
                return Err(Problem::ForbiddenDetail(
                    "You may no longer read this evidence, so no draft was kept.",
                ));
            }
            return Err(Problem::CodedConflict(
                "artifact_workbench_tab_unavailable",
                format!(
                    "This tab cannot be edited now ({}). No draft was kept.",
                    r.state
                ),
                None,
            ));
        };
        let head = r.doc["head"]["revision"].as_i64().unwrap_or(0);
        if base > head {
            return Err(super::super::input::invalid(vec![crate::tenants::issue(
                "baseRevision",
                "That revision does not exist.",
            )]));
        }
        // The base is read again and its digest checked.
        let (entry, _) = content(&mut ctx, e, base).await?;
        let sha = super::super::artifact_derivatives::source::digest(text.as_bytes());
        let row = sqlx::query(
            "INSERT INTO artifact_workbench_drafts
               (tenant_id,company_id,workbench_id,tab_id,user_id,base_revision,base_sha256,
                head_revision,sha256,size_bytes,bytes)
             VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,
                     $6,$7,$8,$9,$10,$11)
             ON CONFLICT (tenant_id,workbench_id,tab_id) DO UPDATE
               SET base_revision=EXCLUDED.base_revision,base_sha256=EXCLUDED.base_sha256,
                   head_revision=EXCLUDED.head_revision,sha256=EXCLUDED.sha256,
                   size_bytes=EXCLUDED.size_bytes,bytes=EXCLUDED.bytes,
                   revision=artifact_workbench_drafts.revision+1,updated_at=now()
             RETURNING revision,
               to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')",
        )
        .bind(&ctx.tenant)
        .bind(&company)
        .bind(&workbench)
        .bind(&tab)
        .bind(&ctx.user)
        .bind(base as i32)
        .bind(entry["sha256"].as_str().unwrap_or_default())
        .bind(head as i32)
        .bind(&sha)
        .bind(text.len() as i32)
        .bind(text.as_bytes())
        .fetch_one(&mut *ctx.tx)
        .await?;
        touch(&mut ctx, &project).await?;
        let d = Draft {
            base: base as i32,
            base_sha: entry["sha256"].as_str().unwrap_or_default().to_owned(),
            head: head as i32,
            sha,
            text,
            revision: row.try_get(0)?,
            updated: row.try_get(1)?,
        };
        ctx.tx.commit().await?;
        Ok::<_, Problem>((StatusCode::OK, HEADERS, Entity(draft_dto(&d))).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

pub(super) async fn discard(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((key, tab)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "task.write").await?;
        let (_, project) = project(&mut ctx, &key).await?;
        let tab = uuid_param("tabId", &tab)?;
        let (workbench, _) = own_tab(&mut ctx, &project, &tab).await?;
        sqlx::query(
            "DELETE FROM artifact_workbench_drafts
              WHERE tenant_id=$1::text::uuid AND workbench_id=$2::text::uuid AND tab_id=$3::text::uuid",
        )
        .bind(&ctx.tenant)
        .bind(&workbench)
        .bind(&tab)
        .execute(&mut *ctx.tx)
        .await?;
        touch(&mut ctx, &project).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(StatusCode::NO_CONTENT.into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}
