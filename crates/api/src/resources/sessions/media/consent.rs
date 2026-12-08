//! Review where media would go, then send it exactly as reviewed.
//!
//! A preview records, for each purpose (`send`, `transcribe`), the destination with its location,
//! model, estimate and cap, audience and retention, and a digest over all of it plus the media
//! digest and privacy class. Confirming presents that digest; the API recomputes it from what is
//! true now and refuses (412) when anything moved, so a changed destination, audience or price
//! invalidates the consent and nothing leaves.
use super::{media_json, not_staged, owned, refused, with_actions};
use crate::resources::sessions::records::{
    body_text, canonical, message_json, revision_field, session, session_json, uuid_field,
};
use crate::resources::{Tx, input, scope, uuid_param};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    tenants::issue,
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};

pub(super) const SESSION_RETENTION: &str = "Kept with this conversation and readable by its members; removed 30 days after the conversation's last use, when it is deleted, or at once when you revoke it.";

pub(super) fn sha256(text: &str) -> String {
    format!(
        "sha256:{}",
        hex::encode(ring::digest::digest(&ring::digest::SHA256, text.as_bytes()))
    )
}

fn destination(kind: &str) -> Value {
    json!({"kind":kind,"state":"available","code":null,"reason":null,"location":null,
           "destination":null,"model":null,"audience":null,"estimateMicros":null,
           "capMicros":null,"retention":null,"cloudFallback":"notApplicable"})
}

fn unavailable(kind: &str, code: &str, reason: &str, private_only: bool) -> Value {
    let mut d = destination(kind);
    d["state"] = json!(if private_only {
        "denied"
    } else {
        "unavailable"
    });
    d["code"] = json!(code);
    d["reason"] = json!(reason);
    if private_only {
        d["cloudFallback"] = json!("denied");
    }
    d
}

/// The session itself: the bytes become an attachment readable by its role holders and stay on
/// the platform. Nothing is charged.
fn session_destination(audience: usize) -> Value {
    let mut d = destination("session");
    d["location"] = json!("platform");
    d["destination"] = json!("This conversation");
    d["audience"] = json!(audience);
    d["estimateMicros"] = json!(0);
    d["capMicros"] = json!(0);
    d["retention"] = json!(SESSION_RETENTION);
    d
}

/// A model route taking the bytes as input. This build's adapters send no image bytes
/// (`Operation::ImageInput` is not sendable, ADR-0225) and no model operation takes audio, so no
/// route can be qualified for it: the destination says so rather than pretending.
pub(super) fn model_destination(modality: &str, privacy: &str) -> Value {
    let private_only = privacy == "privateOnly";
    let reason = match modality {
        "image" if !aicos_models::capability::Operation::ImageInput.sendable() => {
            "No model adapter in this build sends image bytes, so no route is qualified for image input. Nothing is sent to a model."
        }
        "image" => {
            "Sending session images to a model is not wired in this build. Nothing is sent to a model."
        }
        _ => "No model operation in this build accepts audio input. Nothing is sent to a model.",
    };
    let reason = if private_only {
        format!("{reason} This item is private-only, so a cloud model would not be used either.")
    } else {
        reason.to_owned()
    };
    unavailable(
        "model",
        "media_model_input_unavailable",
        &reason,
        private_only,
    )
}

/// A speech-to-text backend. None is qualified on any deployment of this build; a private-only
/// recording is never sent to a cloud backend instead.
pub(super) fn transcription_destination(modality: &str, privacy: &str) -> Value {
    if modality != "audio" {
        return unavailable(
            "transcription",
            "transcription_not_applicable",
            "Only audio is transcribed.",
            false,
        );
    }
    if privacy == "privateOnly" {
        return unavailable(
            "transcription",
            "transcription_private_backend_unavailable",
            "This recording is private-only and no private speech-to-text backend is qualified here. A cloud backend is not used instead; nothing leaves.",
            true,
        );
    }
    unavailable(
        "transcription",
        "transcription_backend_unavailable",
        "No speech-to-text backend is qualified on this deployment, so nothing can transcribe this audio. Type what you said, or send the audio itself.",
        false,
    )
}

/// The effect of one purpose and the digest binding a confirmation to it.
pub(super) fn effect(
    purpose: &str,
    media: &str,
    media_digest: &str,
    privacy: &str,
    destination: Value,
    alternatives: Vec<Value>,
    audience_ids: &[String],
) -> Value {
    let available = destination["state"] == "available";
    let digest = sha256(
        &json!({
            "purpose": purpose,
            "media": media,
            "mediaDigest": media_digest,
            "privacyClass": privacy,
            "destination": destination,
            "alternatives": alternatives,
            "audience": audience_ids,
        })
        .to_string(),
    );
    json!({"destination":destination,"alternatives":alternatives,"available":available,
           "consentDigest":digest})
}

/// Who can read an attachment of this session now: its owner and participants (sorted ids).
async fn audience(tx: &mut Tx, session: &str) -> Result<Vec<String>, Problem> {
    let ids: Vec<String> = sqlx::query_scalar(
        "SELECT s.owner_id::text FROM cowork_sessions s WHERE s.id=$1::text::uuid
         UNION SELECT pa.user_id::text FROM cowork_session_participants pa
          WHERE pa.session_id=$1::text::uuid
         ORDER BY 1",
    )
    .bind(session)
    .fetch_all(&mut **tx)
    .await?;
    Ok(ids)
}

pub(super) struct Reviewed {
    pub send: Value,
    pub transcription: Value,
}

/// Both effects as they stand now for one media item.
pub(super) async fn review_now(
    tx: &mut Tx,
    session: &str,
    media: &str,
    modality: &str,
    privacy: &str,
    media_digest: &str,
) -> Result<Reviewed, Problem> {
    let ids = audience(tx, session).await?;
    let send = effect(
        "send",
        media,
        media_digest,
        privacy,
        session_destination(ids.len()),
        vec![model_destination(modality, privacy)],
        &ids,
    );
    let transcription = effect(
        "transcribe",
        media,
        media_digest,
        privacy,
        transcription_destination(modality, privacy),
        vec![],
        &[],
    );
    Ok(Reviewed {
        send,
        transcription,
    })
}

/// Staged media past its 24-hour deadline is no longer reviewed or sent (the sweeper removes its
/// bytes on its next pass).
pub(super) async fn ensure_live(tx: &mut Tx, media: &str) -> Result<(), Problem> {
    let live: bool = sqlx::query_scalar(
        "SELECT expires_at > now() FROM cowork_session_media WHERE id=$1::text::uuid",
    )
    .bind(media)
    .fetch_one(&mut **tx)
    .await?;
    if live {
        Ok(())
    } else {
        Err(not_staged("expired"))
    }
}

/// `POST S/media/{id}/preview`: record what the person reviews now (a new consent revision).
pub(super) async fn preview(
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
        input::check_keys(obj, &[], &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        session(&mut ctx.tx, &sid, false).await?;
        let m = owned(&mut ctx.tx, &sid, &mid, &ctx.user).await?;
        if m.state != "staged" {
            return Err(not_staged(&m.state));
        }
        ensure_live(&mut ctx.tx, &mid).await?;
        let r = review_now(&mut ctx.tx, &sid, &mid, &m.modality, &m.privacy, &m.digest).await?;
        let revision = m.consent_revision + 1;
        for (purpose, e) in [("send", &r.send), ("transcribe", &r.transcription)] {
            sqlx::query(
                "INSERT INTO cowork_session_media_consents
                   (tenant_id,session_id,media_id,revision,purpose,user_id,destination,available,
                    refusal_code,consent_digest)
                 VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6::text::uuid,$7::text::jsonb,$8,$9,$10)",
            )
            .bind(&ctx.tenant)
            .bind(&sid)
            .bind(&mid)
            .bind(revision)
            .bind(purpose)
            .bind(&ctx.user)
            .bind(e["destination"].to_string())
            .bind(e["available"].as_bool().unwrap_or(false))
            .bind(e["destination"]["code"].as_str())
            .bind(e["consentDigest"].as_str())
            .execute(&mut *ctx.tx)
            .await?;
        }
        sqlx::query(
            "UPDATE cowork_session_media SET consent_revision=$2,updated_at=now()
              WHERE id=$1::text::uuid",
        )
        .bind(&mid)
        .bind(revision)
        .execute(&mut *ctx.tx)
        .await?;
        let media = with_actions(media_json(&mut ctx.tx, &sid, &mid).await?, &ctx.user, true);
        ctx.tx.commit().await?;
        Ok::<_, Problem>(
            Entity(json!({
                "media": media,
                "consentRevision": revision,
                "privacyClass": m.privacy,
                "send": r.send,
                "transcription": r.transcription,
            }))
            .into_response(),
        )
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

pub(super) fn consent_stale() -> Problem {
    refused(
        StatusCode::PRECONDITION_FAILED,
        "session_media_consent_stale",
        "Where this media would go, who could read it or what it would cost changed since you reviewed it. Nothing was sent: review it again.",
    )
}

/// The latest reviewed digest for `purpose`, or `None` before any preview.
pub(super) async fn reviewed_digest(
    tx: &mut Tx,
    media: &str,
    revision: i32,
    purpose: &str,
) -> Result<Option<String>, Problem> {
    Ok(sqlx::query_scalar(
        "SELECT consent_digest FROM cowork_session_media_consents
          WHERE media_id=$1::text::uuid AND revision=$2 AND purpose=$3",
    )
    .bind(media)
    .bind(revision)
    .bind(purpose)
    .fetch_optional(&mut **tx)
    .await?)
}

fn content_digest(body: &str, media: &str, media_digest: &str) -> String {
    sha256(&format!(
        "{}\u{1}media:{media}:{media_digest}",
        canonical(body, &[])
    ))
}

/// `POST S/media/{id}/send`: append one message with this media pinned, exactly as reviewed.
/// The message follows the ordinary append rules (the session's revision as precondition, a
/// client message ID for retries, a content digest that also binds the media).
pub(super) async fn send(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((session_id, media_id)): Path<(String, String)>,
    req: Request,
) -> Response {
    send_inner(&app, &session_id, &media_id, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn send_inner(
    app: &App,
    session_id: &str,
    media_id: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let sid = uuid_param("sessionId", session_id)?;
    let mid = uuid_param("mediaId", media_id)?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let client = uuid_field(obj, "clientMessageId", &mut errors);
    let expected = revision_field(obj, "expectedRevision", &mut errors);
    let body = body_text(obj, 1, &mut errors);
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
    input::check_keys(
        obj,
        &[
            "clientMessageId",
            "expectedRevision",
            "body",
            "consentDigest",
        ],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let (Some(client), Some(expected), Some(body), Some(consent)) =
        (client, expected, body, consent)
    else {
        return Err(Problem::Internal);
    };
    let s = session(&mut ctx.tx, &sid, true).await?;
    let m = owned(&mut ctx.tx, &sid, &mid, &ctx.user).await?;
    let digest = content_digest(body, &mid, &m.digest);
    // A retry of the same send returns what it committed, whatever changed since.
    let prior: Option<(String, String)> = sqlx::query_as(
        "SELECT id::text,content_digest FROM cowork_session_messages
          WHERE session_id=$1::text::uuid AND author_id=$2::text::uuid
            AND client_message_id=$3::text::uuid",
    )
    .bind(&sid)
    .bind(&ctx.user)
    .bind(&client)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    if let Some((message, stored)) = prior {
        if stored != digest {
            return Err(refused(
                StatusCode::UNPROCESSABLE_ENTITY,
                "idempotency_key_reuse",
                "This message ID was already sent with other text or media. Nothing was sent; the original message stands.",
            ));
        }
        let media = with_actions(media_json(&mut ctx.tx, &sid, &mid).await?, &ctx.user, true);
        let message = message_json(&mut ctx.tx, &message).await?;
        let session = session_json(&mut ctx.tx, &sid).await?;
        ctx.tx.commit().await?;
        return Ok(Entity(
            json!({"media":media,"message":message,"session":session,"replayed":true}),
        )
        .into_response());
    }
    if m.state != "staged" {
        return Err(not_staged(&m.state));
    }
    ensure_live(&mut ctx.tx, &mid).await?;
    let reviewed = reviewed_digest(&mut ctx.tx, &mid, m.consent_revision, "send").await?;
    let now = review_now(&mut ctx.tx, &sid, &mid, &m.modality, &m.privacy, &m.digest).await?;
    if reviewed.as_deref() != Some(consent.as_str())
        || now.send["consentDigest"].as_str() != Some(consent.as_str())
    {
        return Err(consent_stale());
    }
    if expected != s.revision {
        return Err(Problem::PreconditionFailed(
            "This session has new messages since you wrote yours. Nothing was sent: review them, then send again.",
            Some(s.revision),
        ));
    }
    let sequence = s.revision + 1;
    let message: String = sqlx::query_scalar(
        "INSERT INTO cowork_session_messages
           (tenant_id,session_id,sequence,author_id,client_message_id,body,content_digest)
         VALUES ($1::text::uuid,$2::text::uuid,$3,$4::text::uuid,$5::text::uuid,$6,$7)
         RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(&sid)
    .bind(sequence)
    .bind(&ctx.user)
    .bind(&client)
    .bind(body)
    .bind(&digest)
    .fetch_one(&mut *ctx.tx)
    .await?;
    sqlx::query(
        "UPDATE cowork_sessions SET revision=$2,last_used_at=clock_timestamp() WHERE id=$1::text::uuid",
    )
    .bind(&sid)
    .bind(sequence)
    .execute(&mut *ctx.tx)
    .await?;
    sqlx::query(
        "UPDATE cowork_session_media
            SET state='sent',message_id=$2::text::uuid,sent_at=now(),revision=revision+1,
                updated_at=now()
          WHERE id=$1::text::uuid",
    )
    .bind(&mid)
    .bind(&message)
    .execute(&mut *ctx.tx)
    .await?;
    let media = with_actions(media_json(&mut ctx.tx, &sid, &mid).await?, &ctx.user, true);
    let message = message_json(&mut ctx.tx, &message).await?;
    let session = session_json(&mut ctx.tx, &sid).await?;
    ctx.tx.commit().await?;
    Ok((
        StatusCode::CREATED,
        [(header::ETAG, format!("\"{sequence}\""))],
        Entity(json!({"media":media,"message":message,"session":session,"replayed":false})),
    )
        .into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_changed_audience_or_destination_changes_the_digest() {
        let ids = vec!["a".to_owned()];
        let one = effect(
            "send",
            "m",
            "sha256:x",
            "standard",
            session_destination(1),
            vec![],
            &ids,
        );
        let two_ids = vec!["a".to_owned(), "b".to_owned()];
        let two = effect(
            "send",
            "m",
            "sha256:x",
            "standard",
            session_destination(2),
            vec![],
            &two_ids,
        );
        assert_ne!(one["consentDigest"], two["consentDigest"]);
        let again = effect(
            "send",
            "m",
            "sha256:x",
            "standard",
            session_destination(1),
            vec![],
            &ids,
        );
        assert_eq!(one["consentDigest"], again["consentDigest"]);
        let other = effect(
            "transcribe",
            "m",
            "sha256:x",
            "standard",
            session_destination(1),
            vec![],
            &ids,
        );
        assert_ne!(one["consentDigest"], other["consentDigest"]);
    }

    #[test]
    fn nothing_unqualified_is_offered() {
        let image = model_destination("image", "standard");
        assert_eq!(image["state"], "unavailable");
        assert_eq!(image["code"], "media_model_input_unavailable");
        let private = model_destination("audio", "privateOnly");
        assert_eq!(
            (private["state"].as_str(), private["cloudFallback"].as_str()),
            (Some("denied"), Some("denied"))
        );
        let t = transcription_destination("audio", "standard");
        assert_eq!(t["code"], "transcription_backend_unavailable");
        let p = transcription_destination("audio", "privateOnly");
        assert_eq!(p["code"], "transcription_private_backend_unavailable");
        assert_eq!(
            transcription_destination("image", "standard")["code"],
            "transcription_not_applicable"
        );
        let s = session_destination(3);
        assert_eq!(
            (s["state"].as_str(), s["capMicros"].as_i64()),
            (Some("available"), Some(0))
        );
    }
}
