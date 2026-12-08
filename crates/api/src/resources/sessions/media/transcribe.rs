//! Transcription attempts: a separate reviewed effect from sending.
//!
//! An attempt confirms the reviewed transcription destination (its consent digest). No speech
//! backend is qualified on any deployment of this build, so every attempt is recorded
//! `unavailable` with the destination's stable code: no byte left, no request was sent and
//! nothing was charged. The person keeps their recording and types the text themselves. The
//! draft transcript columns, its revision and the editing guard (migration 0239) are what a
//! qualified backend will fill; nothing here invents text.
use super::consent::{consent_stale, ensure_live, review_now, reviewed_digest};
use super::{not_staged, owned, refused, ts};
use crate::resources::sessions::records::{session, uuid_field};
use crate::resources::{Tx, input, scope, uuid_param};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    tenants::issue,
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::Value;
use std::sync::LazyLock;

const ATTEMPT_JSON: &str = concat!(
    "json_build_object('id',t.id,'mediaId',t.media_id,'clientAttemptId',t.client_attempt_id,
      'consentRevision',t.consent_revision,'state',t.state,'code',t.code,'reason',t.reason,
      'backend',t.backend,'location',t.location,'destination',t.destination,
      'requestsSent',t.requests_sent,
      'charge',json_build_object('settlement',t.settlement,'capMicros',t.cap_micros,
                                 'settledMicros',t.settled_micros),
      'transcript',CASE WHEN t.transcript IS NULL THEN NULL
                        ELSE json_build_object('revision',t.transcript_revision,
                                               'text',t.transcript,'label','draft') END,
      'createdAt',",
    ts!("t.created_at"),
    ",'completedAt',",
    ts!("t.completed_at"),
    ")::text"
);

static ATTEMPT_ONE: LazyLock<String> = LazyLock::new(|| {
    format!(
        "SELECT {ATTEMPT_JSON} FROM cowork_session_media_transcriptions t
          WHERE t.session_id=$3::text::uuid AND t.media_id=$1::text::uuid AND t.id=$2::text::uuid"
    )
});

async fn attempt_json(
    tx: &mut Tx,
    session: &str,
    media: &str,
    attempt: &str,
) -> Result<Value, Problem> {
    let raw: String = sqlx::query_scalar(ATTEMPT_ONE.as_str())
        .bind(media)
        .bind(attempt)
        .bind(session)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)?;
    serde_json::from_str(&raw).map_err(|_| Problem::Internal)
}

/// `POST S/media/{id}/transcriptions`: transcribe the reviewed recording, or record honestly
/// that nothing can.
pub(super) async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((session_id, media_id)): Path<(String, String)>,
    req: Request,
) -> Response {
    async move {
        let mut ctx = scope(&app, req.headers(), None, "task.write").await?;
        let sid = uuid_param("sessionId", &session_id)?;
        let mid = uuid_param("mediaId", &media_id)?;
        let obj = input::object(&req)?;
        let mut errors = Vec::new();
        let client = uuid_field(obj, "clientAttemptId", &mut errors);
        let consent = match obj.get("consentDigest").and_then(Value::as_str) {
            Some(d) if d.len() == 71 && d.starts_with("sha256:") => Some(d.to_owned()),
            _ => {
                errors.push(issue(
                    "consentDigest",
                    "Expected the reviewed consent digest",
                ));
                None
            }
        };
        input::check_keys(obj, &["clientAttemptId", "consentDigest"], &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        let (Some(client), Some(consent)) = (client, consent) else {
            return Err(Problem::Internal);
        };
        session(&mut ctx.tx, &sid, false).await?;
        let m = owned(&mut ctx.tx, &sid, &mid, &ctx.user).await?;
        let prior: Option<(String, String)> = sqlx::query_as(
            "SELECT id::text,consent_digest FROM cowork_session_media_transcriptions
              WHERE media_id=$1::text::uuid AND user_id=$2::text::uuid
                AND client_attempt_id=$3::text::uuid",
        )
        .bind(&mid)
        .bind(&ctx.user)
        .bind(&client)
        .fetch_optional(&mut *ctx.tx)
        .await?;
        if let Some((attempt, stored)) = prior {
            if stored != consent {
                return Err(refused(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "idempotency_key_reuse",
                    "This attempt ID was already used for another review. Nothing changed.",
                ));
            }
            let v = attempt_json(&mut ctx.tx, &sid, &mid, &attempt).await?;
            ctx.tx.commit().await?;
            return Ok(Entity(v).into_response());
        }
        if m.state != "staged" {
            return Err(not_staged(&m.state));
        }
        ensure_live(&mut ctx.tx, &mid).await?;
        let reviewed = reviewed_digest(&mut ctx.tx, &mid, m.consent_revision, "transcribe").await?;
        let now = review_now(&mut ctx.tx, &sid, &mid, &m.modality, &m.privacy, &m.digest).await?;
        if reviewed.as_deref() != Some(consent.as_str())
            || now.transcription["consentDigest"].as_str() != Some(consent.as_str())
        {
            return Err(consent_stale());
        }
        let d = &now.transcription["destination"];
        // No backend is wired in this build: an available destination would be a defect.
        if d["state"] == "available" {
            return Err(Problem::Internal);
        }
        let attempt: String = sqlx::query_scalar(
            "INSERT INTO cowork_session_media_transcriptions
               (tenant_id,session_id,media_id,user_id,client_attempt_id,consent_revision,
                consent_digest,state,code,reason,requests_sent,settlement,completed_at)
             VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,
                     $6,$7,'unavailable',$8,$9,0,'none',now())
             RETURNING id::text",
        )
        .bind(&ctx.tenant)
        .bind(&sid)
        .bind(&mid)
        .bind(&ctx.user)
        .bind(&client)
        .bind(m.consent_revision)
        .bind(&consent)
        .bind(d["code"].as_str())
        .bind(d["reason"].as_str())
        .fetch_one(&mut *ctx.tx)
        .await?;
        let v = attempt_json(&mut ctx.tx, &sid, &mid, &attempt).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>((StatusCode::CREATED, Entity(v)).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// `GET S/media/{id}/transcriptions/{attempt}`: the caller's own attempt (personal).
pub(super) async fn read(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((session_id, media_id, attempt_id)): Path<(String, String, String)>,
    req: Request,
) -> Response {
    async move {
        let mut ctx = scope(&app, req.headers(), None, "project.read").await?;
        let sid = uuid_param("sessionId", &session_id)?;
        let mid = uuid_param("mediaId", &media_id)?;
        let aid = uuid_param("attemptId", &attempt_id)?;
        session(&mut ctx.tx, &sid, false).await?;
        let v = attempt_json(&mut ctx.tx, &sid, &mid, &aid).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(v).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}
