//! Stage media, list it and read its bytes.
use super::sniff::{declared_matches, sniff};
use super::{
    BYTES_MAX, DIMENSION_MAX, DURATION_MAX_MS, STAGING_HOURS, TYPES, media_json, media_list,
    refused, with_actions,
};
use crate::resources::sessions::records::{session, uuid_field};
use crate::resources::{input, scope, uuid_param};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    tenants::{issue, type_name},
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use serde_json::{Map, Value, json};

fn digest(b: &[u8]) -> String {
    format!(
        "sha256:{}",
        hex::encode(ring::digest::digest(&ring::digest::SHA256, b))
    )
}

fn one_of<'a>(
    obj: &'a Map<String, Value>,
    key: &str,
    allowed: &[&str],
    errors: &mut Vec<Value>,
) -> Option<&'a str> {
    match obj.get(key).and_then(Value::as_str) {
        Some(s) if allowed.contains(&s) => Some(s),
        _ => {
            errors.push(issue(
                key,
                &format!("Expected one of {}", allowed.join(", ")),
            ));
            None
        }
    }
}

struct Intake {
    client: String,
    modality: String,
    source: String,
    opt_in: bool,
    privacy: String,
    file_name: Option<String>,
    declared: String,
    bytes: Vec<u8>,
}

fn parse(obj: &Map<String, Value>) -> Result<Intake, Problem> {
    use base64::Engine;
    let mut errors = Vec::new();
    let client = uuid_field(obj, "clientUploadId", &mut errors);
    let modality = one_of(obj, "modality", &["image", "audio"], &mut errors);
    let source = one_of(obj, "source", &["file", "recording"], &mut errors);
    let privacy = one_of(
        obj,
        "privacyClass",
        &["standard", "privateOnly"],
        &mut errors,
    );
    let opt_in = match obj.get("recordingOptIn") {
        None => false,
        Some(Value::Bool(b)) => *b,
        other => {
            errors.push(issue(
                "recordingOptIn",
                &format!(
                    "Invalid input: expected boolean, received {}",
                    type_name(other)
                ),
            ));
            false
        }
    };
    let file_name = match obj.get("fileName") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if (1..=200).contains(&s.chars().count()) => Some(s.clone()),
        _ => {
            errors.push(issue("fileName", "Expected null or 1 to 200 characters"));
            None
        }
    };
    let declared = match obj.get("declaredType").and_then(Value::as_str) {
        Some(s) if (3..=100).contains(&s.len()) => Some(s.to_owned()),
        _ => {
            errors.push(issue("declaredType", "Expected the file's media type"));
            None
        }
    };
    let bytes = match obj.get("dataBase64").and_then(Value::as_str) {
        Some(s) => match base64::engine::general_purpose::STANDARD.decode(s) {
            Ok(b) if !b.is_empty() => Some(b),
            _ => {
                errors.push(issue("dataBase64", "Expected base64 bytes"));
                None
            }
        },
        None => {
            errors.push(issue("dataBase64", "Expected base64 bytes"));
            None
        }
    };
    if source == Some("recording") && !(modality == Some("audio") && opt_in) {
        errors.push(issue(
            "recordingOptIn",
            "Recording needs your explicit opt-in, and only audio is recorded",
        ));
    }
    input::check_keys(
        obj,
        &[
            "clientUploadId",
            "modality",
            "source",
            "recordingOptIn",
            "privacyClass",
            "fileName",
            "declaredType",
            "dataBase64",
        ],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    match (client, modality, source, privacy, declared, bytes) {
        (Some(client), Some(m), Some(s), Some(p), Some(declared), Some(bytes)) => Ok(Intake {
            client,
            modality: m.to_owned(),
            source: s.to_owned(),
            opt_in,
            privacy: p.to_owned(),
            file_name,
            declared,
            bytes,
        }),
        _ => Err(Problem::Internal),
    }
}

fn too_large(detail: &str) -> Problem {
    refused(
        StatusCode::PAYLOAD_TOO_LARGE,
        "session_media_too_large",
        detail,
    )
}
fn unsupported(detail: &str) -> Problem {
    refused(
        StatusCode::UNPROCESSABLE_ENTITY,
        "session_media_unsupported",
        detail,
    )
}

/// `POST S/media`: stage one file or opted-in recording. The bytes are sniffed (type, dimensions,
/// duration), bounded and stored apart from the handle; a retry with the same `clientUploadId`
/// and the same bytes returns the same item (200).
pub(super) async fn stage(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(session_id): Path<String>,
    req: Request,
) -> Response {
    stage_inner(&app, &session_id, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn stage_inner(app: &App, session_id: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let sid = uuid_param("sessionId", session_id)?;
    let x = parse(input::object(&req)?)?;
    if x.bytes.len() > BYTES_MAX {
        return Err(too_large(&format!(
            "Media is limited to {} KiB here. Nothing was stored.",
            BYTES_MAX / 1024
        )));
    }
    let Some(sniffed) = sniff(&x.bytes) else {
        return Err(unsupported(
            "These bytes are not a supported image (PNG, JPEG, WebP, GIF) or audio file (WAV, Ogg, WebM, MP3, M4A). Nothing was stored.",
        ));
    };
    if sniffed.modality != x.modality || !declared_matches(&x.declared, sniffed.mime) {
        return Err(refused(
            StatusCode::UNPROCESSABLE_ENTITY,
            "session_media_type_mismatch",
            &format!(
                "The file says it is {} but its bytes are {}. Nothing was stored.",
                x.declared, sniffed.mime
            ),
        ));
    }
    if let Some((w, h)) = sniffed.dimensions
        && (w > DIMENSION_MAX || h > DIMENSION_MAX)
    {
        return Err(too_large(&format!(
            "Images are limited to {DIMENSION_MAX} pixels a side; this one is {w}×{h}. Nothing was stored."
        )));
    }
    if sniffed.duration_ms.is_some_and(|d| d > DURATION_MAX_MS) {
        return Err(too_large(
            "Audio is limited to 10 minutes. Nothing was stored.",
        ));
    }
    let s = session(&mut ctx.tx, &sid, false).await?;
    let hash = digest(&x.bytes);
    let prior: Option<(String, String)> = sqlx::query_as(
        "SELECT id::text,digest FROM cowork_session_media
          WHERE session_id=$1::text::uuid AND user_id=$2::text::uuid
            AND client_upload_id=$3::text::uuid",
    )
    .bind(&sid)
    .bind(&ctx.user)
    .bind(&x.client)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    if let Some((mid, stored)) = prior {
        if stored != hash {
            return Err(refused(
                StatusCode::UNPROCESSABLE_ENTITY,
                "idempotency_key_reuse",
                "This upload ID was already used for other bytes. Nothing was stored; the original stands.",
            ));
        }
        let v = media_json(&mut ctx.tx, &sid, &mid).await?;
        ctx.tx.commit().await?;
        return Ok(Entity(with_actions(v, &ctx.user, true)).into_response());
    }
    let (w, h) = sniffed.dimensions.unzip();
    let mid: String = sqlx::query_scalar(
        "INSERT INTO cowork_session_media
           (tenant_id,company_id,session_id,user_id,client_upload_id,modality,source,
            recording_opt_in,privacy_class,file_name,declared_type,sniffed_type,byte_size,digest,
            width,height,duration_ms)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,$6,$7,
                 $8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
         RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(&s.company)
    .bind(&sid)
    .bind(&ctx.user)
    .bind(&x.client)
    .bind(&x.modality)
    .bind(&x.source)
    .bind(x.opt_in)
    .bind(&x.privacy)
    .bind(&x.file_name)
    .bind(x.declared.to_ascii_lowercase())
    .bind(sniffed.mime)
    .bind(x.bytes.len() as i32)
    .bind(&hash)
    .bind(w.map(|v| v as i32))
    .bind(h.map(|v| v as i32))
    .bind(sniffed.duration_ms.map(|v| v as i32))
    .fetch_one(&mut *ctx.tx)
    .await?;
    sqlx::query(
        "INSERT INTO cowork_session_media_bytes (tenant_id,session_id,media_id,bytes)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4)",
    )
    .bind(&ctx.tenant)
    .bind(&sid)
    .bind(&mid)
    .bind(&x.bytes)
    .execute(&mut *ctx.tx)
    .await?;
    let v = media_json(&mut ctx.tx, &sid, &mid).await?;
    ctx.tx.commit().await?;
    Ok((
        StatusCode::CREATED,
        Entity(with_actions(v, &ctx.user, true)),
    )
        .into_response())
}

/// `GET S/media`: the caller's staged media and the session's attachments.
pub(super) async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(session_id): Path<String>,
    req: Request,
) -> Response {
    async move {
        let mut ctx = scope(&app, req.headers(), None, "project.read").await?;
        let sid = uuid_param("sessionId", &session_id)?;
        session(&mut ctx.tx, &sid, false).await?;
        let writer = aicos_authz::can(&ctx.role, "task.write");
        let items: Vec<Value> = media_list(&mut ctx.tx, &sid)
            .await?
            .into_iter()
            .map(|v| with_actions(v, &ctx.user, writer))
            .collect();
        ctx.tx.commit().await?;
        Ok::<_, Problem>(
            Entity(json!({
                "sessionId": sid,
                "items": items,
                "limits": {
                    "bytesMax": BYTES_MAX,
                    "dimensionMax": DIMENSION_MAX,
                    "durationMaxMs": DURATION_MAX_MS,
                    "stagingHours": STAGING_HOURS,
                    "types": TYPES,
                },
                "canSend": writer,
            }))
            .into_response(),
        )
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// `GET S/media/{id}/content`: the exact bytes, to the uploader while staged and to the session's
/// role holders once sent; never cached, never rendered as a document.
pub(super) async fn content(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((session_id, media_id)): Path<(String, String)>,
    req: Request,
) -> Response {
    async move {
        let mut ctx = scope(&app, req.headers(), None, "project.read").await?;
        let sid = uuid_param("sessionId", &session_id)?;
        let mid = uuid_param("mediaId", &media_id)?;
        session(&mut ctx.tx, &sid, false).await?;
        let (mime, hash): (String, String) = sqlx::query_as(
            "SELECT sniffed_type,digest FROM cowork_session_media
              WHERE session_id=$1::text::uuid AND id=$2::text::uuid",
        )
        .bind(&sid)
        .bind(&mid)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
        let bytes: Vec<u8> = sqlx::query_scalar(
            "SELECT bytes FROM cowork_session_media_bytes WHERE media_id=$1::text::uuid",
        )
        .bind(&mid)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or_else(|| super::not_staged("disposed"))?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(
            (
                [
                    (header::CONTENT_TYPE, mime),
                    (header::CACHE_CONTROL, "private, no-store".to_owned()),
                    (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_owned()),
                    (header::ETAG, format!("\"{hash}\"")),
                    (
                        header::CONTENT_SECURITY_POLICY,
                        "default-src 'none'; sandbox".to_owned(),
                    ),
                ],
                bytes,
            )
                .into_response(),
        )
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}
