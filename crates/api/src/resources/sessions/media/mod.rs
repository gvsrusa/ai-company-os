//! Cowork 14g (ADR-0245): consented media in a session, dictation into an editable draft and
//! temporary-byte disposal.
//!
//! - [`intake`]: stage an image or audio file, or an opted-in recording (`POST S/media`), list the
//!   caller's staged media and the session's attachments, and read the bytes of either.
//! - [`consent`]: preview every destination with its location, model, charge and retention
//!   (`POST S/media/{id}/preview`), and send the media pinned to one new message exactly as
//!   reviewed (`POST S/media/{id}/send`).
//! - [`transcribe`]: a transcription attempt is its own reviewed effect. Without a qualified
//!   speech backend the attempt is recorded `unavailable`; nothing leaves and nothing is charged.
//! - [`dispose`]: discard staged media or revoke a sent attachment (`DELETE S/media/{id}`), and
//!   the sweeper that disposes of anything still staged 24 hours after intake.
//!
//! Staged media is the uploader's alone (RLS); a sent attachment is readable by the session's
//! role holders. Writes need `task.write` and a role on the visible session; reads need
//! `project.read`.
mod consent;
pub(crate) mod dispose;
mod intake;
mod sniff;
mod transcribe;

use crate::App;
use crate::http::Problem;
use crate::resources::Tx;
use axum::{
    Router,
    http::StatusCode,
    routing::{get, post},
};
use serde_json::Value;
use std::sync::LazyLock;

pub const BYTES_MAX: usize = 512 * 1024;
pub const DIMENSION_MAX: u32 = 8192;
pub const DURATION_MAX_MS: u64 = 600_000;
pub const STAGING_HOURS: i64 = 24;
pub const TYPES: [&str; 9] = [
    "image/png",
    "image/jpeg",
    "image/webp",
    "image/gif",
    "audio/wav",
    "audio/ogg",
    "audio/webm",
    "audio/mpeg",
    "audio/mp4",
];

pub fn router() -> Router<App> {
    let s = "/v1/cowork-sessions/{session_id}/media";
    Router::new()
        .route(s, get(intake::list).post(intake::stage))
        .route(
            &format!("{s}/{{media_id}}"),
            axum::routing::delete(dispose::remove),
        )
        .route(&format!("{s}/{{media_id}}/content"), get(intake::content))
        .route(&format!("{s}/{{media_id}}/preview"), post(consent::preview))
        .route(&format!("{s}/{{media_id}}/send"), post(consent::send))
        .route(
            &format!("{s}/{{media_id}}/transcriptions"),
            post(transcribe::create),
        )
        .route(
            &format!("{s}/{{media_id}}/transcriptions/{{attempt_id}}"),
            get(transcribe::read),
        )
}

pub(super) fn refused(status: StatusCode, code: &'static str, detail: &str) -> Problem {
    Problem::Refused(status, code, detail.to_owned())
}

/// ISO-8601 UTC (milliseconds) of a timestamp column.
macro_rules! ts {
    ($c:literal) => {
        concat!(
            "to_char(",
            $c,
            " AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')"
        )
    };
}
use ts;

/// One media item (`m`) as JSON text; `canSend`/`canDispose` are set per caller afterwards.
const MEDIA_JSON: &str = concat!(
    "json_build_object('id',m.id,'sessionId',m.session_id,'uploaderId',m.user_id,
      'clientUploadId',m.client_upload_id,'modality',m.modality,'source',m.source,
      'privacyClass',m.privacy_class,'fileName',m.file_name,'declaredType',m.declared_type,
      'sniffedType',m.sniffed_type,'byteSize',m.byte_size,'digest',m.digest,
      'dimensions',CASE WHEN m.width IS NULL THEN NULL
                        ELSE json_build_object('width',m.width,'height',m.height) END,
      'durationMs',m.duration_ms,'state',m.state,'revision',m.revision,
      'consentRevision',m.consent_revision,'messageId',m.message_id,'sentAt',",
    ts!("m.sent_at"),
    ",'expiresAt',CASE WHEN m.state='staged' THEN ",
    ts!("m.expires_at"),
    " END,'createdAt',",
    ts!("m.created_at"),
    ",'disposal',(SELECT json_build_object('reason',d.reason,'disposedAt',",
    ts!("d.disposed_at"),
    ",'bytesRemoved',d.bytes_removed,'attemptsClosed',d.attempts_closed,'digest',d.digest,
          'byteSize',d.byte_size)
        FROM cowork_session_media_disposals d WHERE d.tenant_id=m.tenant_id AND d.media_id=m.id),
      'canSend',false,'canDispose',false)::text"
);

/// The caller's view of one media item: what they may do with it now.
pub(super) fn with_actions(mut v: Value, user: &str, writer: bool) -> Value {
    let own = v["uploaderId"].as_str() == Some(user);
    let state = v["state"].as_str().unwrap_or("").to_owned();
    v["canSend"] = Value::Bool(writer && own && state == "staged");
    v["canDispose"] = Value::Bool(writer && own && matches!(state.as_str(), "staged" | "sent"));
    v
}

/// One visible media item of the session, or 404 (another person's staged media, another
/// session's, another tenant's or none).
static MEDIA_ONE: LazyLock<String> = LazyLock::new(|| {
    format!(
        "SELECT {MEDIA_JSON} FROM cowork_session_media m
          WHERE m.session_id=$1::text::uuid AND m.id=$2::text::uuid"
    )
});
static MEDIA_ALL: LazyLock<String> = LazyLock::new(|| {
    format!(
        "SELECT {MEDIA_JSON} FROM cowork_session_media m
          WHERE m.session_id=$1::text::uuid ORDER BY m.created_at, m.id LIMIT 500"
    )
});

pub(super) async fn media_json(tx: &mut Tx, session: &str, media: &str) -> Result<Value, Problem> {
    let raw: String = sqlx::query_scalar(MEDIA_ONE.as_str())
        .bind(session)
        .bind(media)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)?;
    serde_json::from_str(&raw).map_err(|_| Problem::Internal)
}

pub(super) async fn media_list(tx: &mut Tx, session: &str) -> Result<Vec<Value>, Problem> {
    let rows: Vec<String> = sqlx::query_scalar(MEDIA_ALL.as_str())
        .bind(session)
        .fetch_all(&mut **tx)
        .await?;
    rows.iter()
        .map(|r| serde_json::from_str(r).map_err(|_| Problem::Internal))
        .collect()
}

/// Locks one media item of the caller's (uploader) in the session; 404 otherwise.
pub(super) struct Owned {
    pub state: String,
    pub consent_revision: i32,
    pub modality: String,
    pub privacy: String,
    pub digest: String,
}

pub(super) async fn owned(
    tx: &mut Tx,
    session: &str,
    media: &str,
    user: &str,
) -> Result<Owned, Problem> {
    let row: (String, i32, String, String, String) = sqlx::query_as(
        "SELECT state,consent_revision,modality,privacy_class,digest
           FROM cowork_session_media
          WHERE session_id=$1::text::uuid AND id=$2::text::uuid AND user_id=$3::text::uuid
          FOR UPDATE",
    )
    .bind(session)
    .bind(media)
    .bind(user)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(Problem::Missing)?;
    Ok(Owned {
        state: row.0,
        consent_revision: row.1,
        modality: row.2,
        privacy: row.3,
        digest: row.4,
    })
}

/// A staged item that was disposed of (or sent) answers with its own state.
pub(super) fn not_staged(state: &str) -> Problem {
    match state {
        "sent" => refused(
            StatusCode::CONFLICT,
            "session_media_already_sent",
            "This media was already sent. Nothing changed.",
        ),
        _ => refused(
            StatusCode::GONE,
            "session_media_disposed",
            "This media was discarded or expired and its bytes were removed. Attach it again to use it.",
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::with_actions;
    use serde_json::json;

    #[test]
    fn only_the_uploader_with_send_authority_acts() {
        let staged = json!({"uploaderId":"u1","state":"staged"});
        let a = with_actions(staged.clone(), "u1", true);
        assert_eq!(
            (a["canSend"].as_bool(), a["canDispose"].as_bool()),
            (Some(true), Some(true))
        );
        let b = with_actions(staged.clone(), "u2", true);
        assert_eq!(
            (b["canSend"].as_bool(), b["canDispose"].as_bool()),
            (Some(false), Some(false))
        );
        let c = with_actions(staged, "u1", false);
        assert_eq!(c["canSend"].as_bool(), Some(false));
        let sent = with_actions(json!({"uploaderId":"u1","state":"sent"}), "u1", true);
        assert_eq!(
            (sent["canSend"].as_bool(), sent["canDispose"].as_bool()),
            (Some(false), Some(true))
        );
        let gone = with_actions(json!({"uploaderId":"u1","state":"expired"}), "u1", true);
        assert_eq!(gone["canDispose"].as_bool(), Some(false));
    }
}
