//! `POST /v1/team-mail/{message_id}/acknowledgement`: a current steward of the recipient
//! assignment confirms receipt of a delivered message (201; a repeat returns the same receipt,
//! 200). It changes nothing else: no child starts, no charge, no approval.
//!
//! `POST /v1/team-mail/{message_id}/attachments/{position}/revocation`: the acting sender
//! withdraws one reference (201; a repeat returns the same revocation, 200). Later reads of its
//! bytes are refused; the envelope, delivery and reference stay as they were.
use super::{coded, input, message, position_param, recipient_required, scope, uuid_param};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    resources::change::Change,
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::json;

pub(super) async fn acknowledge(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    acknowledge_inner(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn acknowledge_inner(
    app: &App,
    id: &RequestId,
    key: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let key = uuid_param("messageId", key)?;
    if let Ok(body) = input::object(&req) {
        let mut errors = vec![];
        input::check_keys(body, &[], &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
    }
    let m = message(&mut ctx.tx, &ctx.role, &key).await?;
    if m["viewer"]["isRecipient"] != true {
        return Err(recipient_required());
    }
    if m["delivery"]["state"] != "delivered" {
        return Err(coded(
            "team_mail_undelivered",
            "This message was not delivered, so there is nothing to acknowledge.",
        ));
    }
    if !m["acknowledgement"].is_null() {
        ctx.tx.commit().await?;
        return Ok((StatusCode::OK, Entity(m)).into_response());
    }
    let inserted = sqlx::query(
        "INSERT INTO team_mail_acknowledgements (tenant_id, company_id, envelope_id, recipient_key, acknowledged_by)
         SELECT e.tenant_id, e.company_id, e.id, e.recipient_key, $2::text::uuid
           FROM team_mail_envelopes e WHERE e.id=$1::text::uuid
         ON CONFLICT (tenant_id, envelope_id) DO NOTHING",
    )
    .bind(&key)
    .bind(&ctx.user)
    .execute(&mut *ctx.tx)
    .await?
    .rows_affected();
    if inserted == 1 {
        Change {
            tenant: &ctx.tenant,
            user: &ctx.user,
            id,
            key: &key,
            kind: "team_mail",
            version: 1,
        }
        .record(
            &mut ctx.tx,
            "team_mail.acknowledged",
            "TeamMailAcknowledged",
            json!({"recipientKey":m["recipient"]["assignment"]["key"]}),
            json!({"messageId":key}),
        )
        .await?;
    }
    let dto = message(&mut ctx.tx, &ctx.role, &key).await?;
    ctx.tx.commit().await?;
    let status = if inserted == 1 {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    Ok((status, Entity(dto)).into_response())
}

pub(super) async fn revoke(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((key, position)): Path<(String, String)>,
    req: Request,
) -> Response {
    revoke_inner(&app, &id, &key, &position, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn revoke_inner(
    app: &App,
    id: &RequestId,
    key: &str,
    position: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let key = uuid_param("messageId", key)?;
    let position = position_param(position)?;
    let body = input::object(&req)?;
    let mut errors = vec![];
    let reason = input::text(body.get("reason"), "reason", 1, 500, &mut errors)
        .unwrap_or_default()
        .to_owned();
    input::check_keys(body, &["reason"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let m = message(&mut ctx.tx, &ctx.role, &key).await?;
    if m["viewer"]["isSender"] != true {
        return Err(Problem::Refused(
            StatusCode::FORBIDDEN,
            "team_mail_sender_unauthorized",
            "Only the person who sent this message revokes its attachments. Nothing changed."
                .into(),
        ));
    }
    let a = m["attachments"]
        .as_array()
        .and_then(|list| list.iter().find(|a| a["position"] == position))
        .ok_or(Problem::Missing)?;
    if !a["revocation"].is_null() {
        ctx.tx.commit().await?;
        return Ok((StatusCode::OK, Entity(m)).into_response());
    }
    let inserted = sqlx::query(
        "INSERT INTO team_mail_attachment_revocations (tenant_id, company_id, envelope_id, position, revoked_by, reason)
         SELECT e.tenant_id, e.company_id, e.id, $2, $3::text::uuid, $4
           FROM team_mail_envelopes e WHERE e.id=$1::text::uuid
         ON CONFLICT (tenant_id, envelope_id, position) DO NOTHING",
    )
    .bind(&key)
    .bind(position)
    .bind(&ctx.user)
    .bind(&reason)
    .execute(&mut *ctx.tx)
    .await?
    .rows_affected();
    if inserted == 1 {
        Change {
            tenant: &ctx.tenant,
            user: &ctx.user,
            id,
            key: &key,
            kind: "team_mail",
            version: 1,
        }
        .record(
            &mut ctx.tx,
            "team_mail.attachment_revoked",
            "TeamMailAttachmentRevoked",
            json!({"position":position}),
            json!({"messageId":key,"position":position}),
        )
        .await?;
    }
    let dto = message(&mut ctx.tx, &ctx.role, &key).await?;
    ctx.tx.commit().await?;
    let status = if inserted == 1 {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    Ok((status, Entity(dto)).into_response())
}
