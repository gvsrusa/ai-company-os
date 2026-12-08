//! Disconnect, chat drafts and the web sign-in handoff (ADR-0232).
//!
//! `POST /v1/channel-bindings/{id}/disconnect`: the bound person, or an owner or admin, ends a
//! binding at its current revision. It is serialized with claims (the binding row lock): queued
//! sends are fenced, a send already claimed is marked in flight at disconnect and keeps its real
//! outcome, and the next command from that chat finds no binding. Copies Telegram already
//! delivered stay in the chat; the response counts them.
//!
//! `GET /v1/channel-drafts/{id}`: a draft prepared from a chat, only for its person while they
//! can still read its project. A forwarded link shows nothing to anyone else.
//!
//! `POST /v1/companies/{id}/channels/handoffs` and `POST /v1/channel-handoffs/redeem`: a
//! short-lived opaque nonce with an approved local return path. A new one supersedes the last;
//! redeeming needs ordinary sign-in as the same person and the destination checks access itself.
use super::{
    HANDOFF_SECONDS, bindings, coded, input, random_token, scope, sha256_hex, uuid_param,
};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    resources::ensure_company,
    tenants::issue,
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::Row;

pub(super) async fn disconnect(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(binding): Path<String>,
    req: Request,
) -> Response {
    async move {
        let mut ctx = scope(&app, req.headers(), None, "task.write").await?;
        let binding = uuid_param("bindingId", &binding)?;
        let body = input::object(&req)?;
        let mut errors = Vec::new();
        let expected = body
            .get("expectedRevision")
            .and_then(Value::as_i64)
            .filter(|n| (1..=i64::from(i32::MAX)).contains(n));
        if expected.is_none() {
            errors.push(issue("expectedRevision", "Expected the binding's current revision"));
        }
        input::check_keys(body, &["expectedRevision"], &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        // RLS: the person's own binding, or any binding for an owner or admin.
        let (status, revision): (String, i32) = sqlx::query_as(
            "SELECT status, revision FROM channel_bindings WHERE id=$1::text::uuid FOR UPDATE",
        )
        .bind(&binding)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
        if status != "active" {
            return Err(coded(
                "channel_binding_disconnected",
                "This chat binding is already disconnected.",
            ));
        }
        if i64::from(revision) != expected.unwrap_or_default() {
            return Err(Problem::PreconditionFailed(
                "The binding changed since you opened it.",
                Some(revision),
            ));
        }
        sqlx::query(
            "UPDATE channel_bindings SET status='disconnected', revision=revision+1,
                disconnected_at=now(), disconnected_by=auth.current_user_id()
              WHERE id=$1::text::uuid",
        )
        .bind(&binding)
        .execute(&mut *ctx.tx)
        .await?;
        let fenced = sqlx::query(
            "UPDATE channel_outbound_attempts SET state='fenced', body=NULL, reason='binding_disconnected',
                finished_at=now() WHERE binding_id=$1::text::uuid AND state='queued'",
        )
        .bind(&binding)
        .execute(&mut *ctx.tx)
        .await?
        .rows_affected();
        let in_flight = sqlx::query(
            "UPDATE channel_outbound_attempts SET in_flight_at_disconnect=true
              WHERE binding_id=$1::text::uuid AND state='sending'",
        )
        .bind(&binding)
        .execute(&mut *ctx.tx)
        .await?
        .rows_affected();
        let dto = bindings(&mut ctx.tx, &ctx.role, None, Some(&binding))
            .await?
            .pop()
            .ok_or(Problem::Internal)?;
        ctx.tx.commit().await?;
        let remain = dto["deliveries"]["delivered"].clone();
        Ok::<_, Problem>(
            Entity(json!({
                "binding": dto,
                "fenced": fenced,
                "inFlight": in_flight,
                "remainWithProvider": remain,
            }))
            .into_response(),
        )
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

pub(super) async fn draft(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(draft): Path<String>,
    req: Request,
) -> Response {
    async move {
        let mut ctx = scope(&app, req.headers(), None, "company.read").await?;
        let draft = uuid_param("draftId", &draft)?;
        // RLS: the draft's own person; the project join rechecks they can still read it.
        let r = sqlx::query(concat!(
            r#"SELECT d.id::text, d.company_id::text, d.project_id::text, p.name AS project_name,
                   d.intent, d.binding_id::text, b.status AS binding_status, "#,
            iso!("d.created_at"),
            r#" AS created_at
              FROM channel_drafts d
              JOIN projects p ON p.tenant_id=d.tenant_id AND p.id=d.project_id
              LEFT JOIN channel_bindings b ON b.tenant_id=d.tenant_id AND b.id=d.binding_id
             WHERE d.id=$1::text::uuid"#
        ))
        .bind(&draft)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
        let dto = json!({
            "id": r.try_get::<&str,_>("id")?,
            "companyId": r.try_get::<&str,_>("company_id")?,
            "projectId": r.try_get::<&str,_>("project_id")?,
            "projectName": r.try_get::<&str,_>("project_name")?,
            "intent": r.try_get::<&str,_>("intent")?,
            "createdAt": r.try_get::<&str,_>("created_at")?,
            "binding": {
                "id": r.try_get::<&str,_>("binding_id")?,
                "status": r.try_get::<Option<&str>,_>("binding_status")?.unwrap_or("disconnected"),
            },
            "viewer": {"canCompose": aicos_authz::can(&ctx.role, "task.write")},
        });
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(dto).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// An approved local return path: this tenant's pages, plain path segments only.
fn return_path(tenant: &str, path: &str) -> bool {
    let Some(rest) = path.strip_prefix(&format!("/t/{tenant}")) else {
        return false;
    };
    path.len() <= 300
        && (rest.is_empty()
            || rest.strip_prefix('/').is_some_and(|r| {
                r.split('/').all(|seg| {
                    !seg.is_empty()
                        && seg
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
                })
            }))
}

pub(super) async fn handoff(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    req: Request,
) -> Response {
    async move {
        let mut ctx = scope(&app, req.headers(), None, "company.read").await?;
        let company = uuid_param("companyId", &company)?;
        let body = input::object(&req)?;
        let mut errors = Vec::new();
        let path = body
            .get("returnPath")
            .and_then(Value::as_str)
            .filter(|p| return_path(&ctx.tenant, p))
            .map(str::to_owned);
        if path.is_none() {
            errors.push(issue(
                "returnPath",
                "Expected a page of this organization (/t/<tenant>/…, plain path segments)",
            ));
        }
        input::check_keys(body, &["returnPath"], &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        ensure_company(&mut ctx.tx, &company).await?;
        sqlx::query(
            "UPDATE channel_web_handoffs SET state='superseded', nonce_hash=NULL
              WHERE user_id=auth.current_user_id() AND state='pending'",
        )
        .execute(&mut *ctx.tx)
        .await?;
        let nonce = random_token(32)?;
        let row = sqlx::query(concat!(
            "INSERT INTO channel_web_handoffs (tenant_id, company_id, user_id, nonce_hash, return_path, expires_at)
             VALUES ($1::text::uuid,$2::text::uuid,auth.current_user_id(),$3,$4,now() + make_interval(secs => $5))
             RETURNING id::text, ",
            iso!("expires_at"),
            " AS expires_at"
        ))
        .bind(&ctx.tenant)
        .bind(&company)
        .bind(sha256_hex(&nonce))
        .bind(&path)
        .bind(f64::from(HANDOFF_SECONDS))
        .fetch_one(&mut *ctx.tx)
        .await?;
        let dto = json!({
            "id": row.try_get::<&str,_>("id")?,
            "nonce": nonce,
            "path": format!("/t/{}/handoff/{nonce}", ctx.tenant),
            "returnPath": path,
            "expiresAt": row.try_get::<&str,_>("expires_at")?,
        });
        ctx.tx.commit().await?;
        Ok::<_, Problem>((StatusCode::CREATED, Entity(dto)).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

pub(super) async fn redeem(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    req: Request,
) -> Response {
    async move {
        let mut ctx = scope(&app, req.headers(), None, "company.read").await?;
        let body = input::object(&req)?;
        let mut errors = Vec::new();
        let nonce = body
            .get("nonce")
            .and_then(Value::as_str)
            .filter(|n| {
                n.len() == 43
                    && n.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
            })
            .map(str::to_owned);
        if nonce.is_none() {
            errors.push(issue("nonce", "Expected a sign-in handoff code"));
        }
        input::check_keys(body, &["nonce"], &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        // RLS: only the person who created it can find it; anyone else gets a miss.
        let (handoff, path, open): (String, String, bool) = sqlx::query_as(
            "SELECT id::text, return_path, state='pending' AND expires_at > now()
               FROM channel_web_handoffs WHERE nonce_hash=$1 FOR UPDATE",
        )
        .bind(sha256_hex(nonce.as_deref().unwrap_or_default()))
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
        if !open {
            return Err(coded(
                "channel_handoff_expired",
                "This sign-in link expired. Refresh the code on the other device and scan it again.",
            ));
        }
        sqlx::query(
            "UPDATE channel_web_handoffs SET state='redeemed', nonce_hash=NULL, redeemed_at=now()
              WHERE id=$1::text::uuid",
        )
        .bind(&handoff)
        .execute(&mut *ctx.tx)
        .await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(json!({"returnPath": path})).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

#[cfg(test)]
mod tests {
    use super::return_path;

    #[test]
    fn return_paths_stay_on_this_tenant() {
        let t = "0b7f6a2e-1111-4222-8333-444455556666";
        assert!(return_path(t, &format!("/t/{t}")));
        assert!(return_path(t, &format!("/t/{t}/c/abc/integrations/channels")));
        assert!(!return_path(t, "/t/other/c"));
        assert!(!return_path(t, &format!("/t/{t}x")));
        assert!(!return_path(t, &format!("/t/{t}//evil.example")));
        assert!(!return_path(t, &format!("/t/{t}/../x")));
        assert!(!return_path(t, &format!("/t/{t}/a?next=https://x")));
        assert!(!return_path(t, "https://evil.example/t/"));
    }
}
