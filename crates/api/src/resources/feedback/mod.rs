//! ADR-0239 (Cowork 27): review a redacted support report and confirm its delivery.
//!
//! A person drafts a report in a company (module, description, optional contact and screenshot,
//! selected diagnostics). The server redacts it on every save, so what is stored is what can be
//! sent. A preview binds the exact payload digest to the report revision and the company's
//! current support destination revision; submit sends only that reviewed payload, once, under an
//! `Idempotency-Key`, through a claimed attempt committed before any byte leaves. `delivered`
//! requires the intake's authenticated acceptance ID. An ambiguous outcome stays `unknown` and
//! is reconciled by the attempt's key. A missing or unqualified destination keeps the draft.
/// ISO-8601 UTC text of a timestamp column, as a static SQL fragment.
macro_rules! iso {
    ($c:literal) => {
        concat!(
            "to_char(",
            $c,
            " AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')"
        )
    };
}

mod delivery;
mod destination;
mod intake;
mod redact;
mod reports;

use super::{Tx, input, scope, service_scope, uuid_param};
use crate::{App, http::Problem};
use axum::{
    Router,
    routing::{get, post, put},
};
use serde_json::{Value, json};
use sqlx::Row;

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/companies/{company_id}/feedback",
            get(destination::overview),
        )
        .route(
            "/v1/companies/{company_id}/feedback/destination",
            put(destination::configure),
        )
        .route(
            "/v1/companies/{company_id}/feedback/reports",
            post(reports::create),
        )
        .route(
            "/v1/feedback/reports/{report_id}",
            get(reports::read).patch(reports::edit),
        )
        .route(
            "/v1/feedback/reports/{report_id}/screenshot",
            get(reports::screenshot).put(reports::attach),
        )
        .route(
            "/v1/feedback/reports/{report_id}/preview",
            post(reports::preview),
        )
        .route(
            "/v1/feedback/reports/{report_id}/discard",
            post(reports::discard),
        )
        .route(
            "/v1/feedback/reports/{report_id}/submit",
            post(delivery::submit),
        )
        .route(
            "/v1/feedback/reports/{report_id}/reconcile",
            post(delivery::reconcile),
        )
}

/// Modules a report may name.
const MODULES: [&str; 9] = [
    "cowork",
    "tasks",
    "runs",
    "approvals",
    "knowledge",
    "integrations",
    "channels",
    "settings",
    "other",
];
/// Longest description, in UTF-16 code units (as Zod counts).
const DESCRIPTION_MAX: usize = 4000;
const CONTACT_MAX: usize = 254;
/// Most diagnostics one request may select.
const MAX_DIAGNOSTICS_INPUT: usize = redact::MAX_DIAGNOSTICS;
/// Largest screenshot, in bytes.
const SCREENSHOT_MAX: usize = 512 * 1024;
/// Reports one overview lists (most recently changed first).
const LIST_LIMIT: i64 = 50;
/// Attempts one report shows (newest first).
const ATTEMPTS_LIMIT: i64 = 20;
/// The payload format sent to the intake.
const FORMAT: &str = "aicos-support-report-v1";

fn coded(code: &'static str, detail: &str) -> Problem {
    Problem::CodedConflict(code, detail.to_owned(), None)
}

fn sha256_hex(b: &[u8]) -> String {
    hex::encode(ring::digest::digest(&ring::digest::SHA256, b))
}

fn digest(b: &[u8]) -> String {
    format!("sha256:{}", sha256_hex(b))
}

/// This process's identity: a `sending` attempt claimed by another process (before a restart)
/// can be reconciled at once.
fn boot_id() -> &'static str {
    use ring::rand::SecureRandom;
    static BOOT: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    BOOT.get_or_init(|| {
        let mut b = [0u8; 16];
        let _ = ring::rand::SystemRandom::new().fill(&mut b);
        hex::encode(b)
    })
}

/// The company's support destination.
struct Destination {
    id: String,
    label: String,
    url: String,
    token_ref: String,
    acceptance_key_ref: String,
    revision: i32,
    updated_at: String,
}

/// No row lock: under RLS `FOR SHARE` would also apply the UPDATE policy and hide the row from
/// members. A concurrent change is harmless: the attempt pins the destination revision it read.
const DESTINATION: &str = concat!(
    "SELECT id::text, label, intake_url, token_ref, acceptance_key_ref, revision, ",
    iso!("updated_at"),
    " AS updated_at FROM feedback_destinations WHERE company_id=$1::text::uuid"
);

async fn destination(tx: &mut Tx, company: &str) -> Result<Option<Destination>, Problem> {
    let row = sqlx::query(DESTINATION)
        .bind(company)
        .fetch_optional(&mut **tx)
        .await?;
    row.map(|r| -> Result<Destination, Problem> {
        Ok(Destination {
            id: r.try_get("id")?,
            label: r.try_get("label")?,
            url: r.try_get("intake_url")?,
            token_ref: r.try_get("token_ref")?,
            acceptance_key_ref: r.try_get("acceptance_key_ref")?,
            revision: r.try_get("revision")?,
            updated_at: r.try_get("updated_at")?,
        })
    })
    .transpose()
}

fn origin(url: &str) -> String {
    url::Url::parse(url)
        .map(|u| u.origin().ascii_serialization())
        .unwrap_or_default()
}

/// The destination as a person may see it: label, host and revision; the URL and secret
/// references only for owners and admins.
fn destination_dto(app: &App, d: &Destination, managing: bool) -> Value {
    let secret = |v: &str| if managing { json!(v) } else { Value::Null };
    json!({
        "id": d.id,
        "label": d.label,
        "host": origin(&d.url),
        "revision": d.revision,
        "updatedAt": d.updated_at,
        "available": intake::adapter(app, &d.url).is_some(),
        "intakeUrl": secret(&d.url),
        "tokenRef": secret(&d.token_ref),
        "acceptanceKeyRef": secret(&d.acceptance_key_ref),
    })
}

/// A person's report as stored.
struct Report {
    id: String,
    company: String,
    module: String,
    description: Option<String>,
    contact: Option<String>,
    diagnostics: Vec<(String, String)>,
    redactions: Value,
    status: String,
    revision: i32,
    reviewed: Option<Reviewed>,
    created_at: String,
    updated_at: String,
    finished_at: Option<String>,
}

struct Reviewed {
    revision: i32,
    digest: String,
    destination: String,
    destination_revision: i32,
    at: String,
}

macro_rules! report_sql {
    () => {
        concat!(
    r#"SELECT id::text, company_id::text, module, description, contact, diagnostics::text AS diagnostics,
       redactions::text AS redactions, status, revision, reviewed_revision, reviewed_digest,
       reviewed_destination_id::text AS reviewed_destination, reviewed_destination_revision, "#,
    iso!("reviewed_at"),
    " AS reviewed_at, ",
    iso!("created_at"),
    " AS created_at, ",
    iso!("updated_at"),
    " AS updated_at, ",
    iso!("finished_at"),
    " AS finished_at FROM feedback_reports WHERE id=$1::text::uuid"
        )
    };
}

fn report_of(r: &sqlx::postgres::PgRow) -> Result<Report, Problem> {
    let diagnostics: Value = serde_json::from_str(&r.try_get::<String, _>("diagnostics")?)
        .map_err(|_| Problem::Internal)?;
    let diagnostics = diagnostics
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|d| {
                    Some((
                        d["key"].as_str()?.to_owned(),
                        d["value"].as_str()?.to_owned(),
                    ))
                })
                .collect()
        })
        .unwrap_or_default();
    let reviewed = match (
        r.try_get::<Option<i32>, _>("reviewed_revision")?,
        r.try_get::<Option<String>, _>("reviewed_digest")?,
        r.try_get::<Option<String>, _>("reviewed_destination")?,
        r.try_get::<Option<i32>, _>("reviewed_destination_revision")?,
        r.try_get::<Option<String>, _>("reviewed_at")?,
    ) {
        (Some(revision), Some(digest), Some(destination), Some(destination_revision), Some(at)) => {
            Some(Reviewed {
                revision,
                digest,
                destination,
                destination_revision,
                at,
            })
        }
        _ => None,
    };
    Ok(Report {
        id: r.try_get("id")?,
        company: r.try_get("company_id")?,
        module: r.try_get("module")?,
        description: r.try_get("description")?,
        contact: r.try_get("contact")?,
        diagnostics,
        redactions: serde_json::from_str(&r.try_get::<String, _>("redactions")?)
            .map_err(|_| Problem::Internal)?,
        status: r.try_get("status")?,
        revision: r.try_get("revision")?,
        reviewed,
        created_at: r.try_get("created_at")?,
        updated_at: r.try_get("updated_at")?,
        finished_at: r.try_get("finished_at")?,
    })
}

/// The caller's report (RLS: only the reporting person sees it), optionally locked.
async fn load(tx: &mut Tx, id: &str, lock: bool) -> Result<Report, Problem> {
    let sql = if lock {
        concat!(report_sql!(), " FOR UPDATE")
    } else {
        report_sql!()
    };
    let row = sqlx::query(sql)
        .bind(id)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)?;
    report_of(&row)
}

struct Shot {
    content_type: String,
    size: i32,
    sha256: String,
}

async fn shot(tx: &mut Tx, report: &str) -> Result<Option<Shot>, Problem> {
    Ok(sqlx::query_as::<_, (String, i32, String)>(
        "SELECT content_type, byte_size, sha256 FROM feedback_screenshots WHERE report_id=$1::text::uuid",
    )
    .bind(report)
    .fetch_optional(&mut **tx)
    .await?
    .map(|(content_type, size, sha256)| Shot {
        content_type,
        size,
        sha256,
    }))
}

async fn shot_bytes(tx: &mut Tx, report: &str) -> Result<Option<Vec<u8>>, Problem> {
    Ok(
        sqlx::query_scalar("SELECT bytes FROM feedback_screenshots WHERE report_id=$1::text::uuid")
            .bind(report)
            .fetch_optional(&mut **tx)
            .await?,
    )
}

fn diagnostics_json(d: &[(String, String)]) -> Value {
    Value::Array(
        d.iter()
            .map(|(k, v)| json!({"key": k, "value": v}))
            .collect(),
    )
}

/// The exact bytes the intake receives for this report revision. The screenshot travels as
/// base64 of its stored bytes.
fn payload(r: &Report, shot: Option<(&Shot, &[u8])>) -> Vec<u8> {
    use base64::Engine;
    let screenshot = shot.map(|(s, bytes)| {
        json!({
            "contentType": s.content_type,
            "size": s.size,
            "sha256": s.sha256,
            "dataBase64": base64::engine::general_purpose::STANDARD.encode(bytes),
        })
    });
    json!({
        "format": FORMAT,
        "module": r.module,
        "description": r.description,
        "contact": r.contact,
        "diagnostics": diagnostics_json(&r.diagnostics),
        "screenshot": screenshot,
    })
    .to_string()
    .into_bytes()
}

/// The payload as a person reviews it: everything sent, the screenshot as its type, size and
/// digest (the image itself is read from the screenshot route).
fn payload_view(r: &Report, shot: Option<&Shot>) -> Value {
    json!({
        "format": FORMAT,
        "module": r.module,
        "description": r.description,
        "contact": r.contact,
        "diagnostics": diagnostics_json(&r.diagnostics),
        "screenshot": shot.map(|s| json!({"contentType": s.content_type, "size": s.size, "sha256": s.sha256})),
    })
}

const ATTEMPTS: &str = concat!(
    r#"SELECT id::text, state, reason, provider_status, acceptance_id, payload_digest,
       destination_id::text AS destination_id, destination_revision, report_revision, send_count, "#,
    iso!("claimed_at"),
    " AS claimed_at, ",
    iso!("last_checked_at"),
    " AS last_checked_at, ",
    iso!("finished_at"),
    r#" AS finished_at,
       (state='sending' AND boot_id=$2 AND claimed_at > now() - interval '60 seconds') AS in_flight
  FROM feedback_delivery_attempts WHERE report_id=$1::text::uuid
 ORDER BY claimed_at DESC, id DESC LIMIT $3"#
);

fn attempt_dto(r: &sqlx::postgres::PgRow) -> Result<Value, Problem> {
    let state: String = r.try_get("state")?;
    let in_flight: bool = r.try_get("in_flight")?;
    Ok(json!({
        "id": r.try_get::<String,_>("id")?,
        "deliveryKey": r.try_get::<String,_>("id")?,
        "state": state,
        "reason": r.try_get::<Option<String>,_>("reason")?,
        "providerStatus": r.try_get::<Option<i32>,_>("provider_status")?,
        "acceptanceId": r.try_get::<Option<String>,_>("acceptance_id")?,
        "payloadDigest": r.try_get::<String,_>("payload_digest")?,
        "destinationId": r.try_get::<String,_>("destination_id")?,
        "destinationRevision": r.try_get::<i32,_>("destination_revision")?,
        "reportRevision": r.try_get::<i32,_>("report_revision")?,
        "sendCount": r.try_get::<i32,_>("send_count")?,
        "claimedAt": r.try_get::<String,_>("claimed_at")?,
        "lastCheckedAt": r.try_get::<Option<String>,_>("last_checked_at")?,
        "finishedAt": r.try_get::<Option<String>,_>("finished_at")?,
        "reconcilable": state == "unknown" || (state == "sending" && !in_flight),
    }))
}

async fn attempts(tx: &mut Tx, report: &str) -> Result<Vec<Value>, Problem> {
    sqlx::query(ATTEMPTS)
        .bind(report)
        .bind(boot_id())
        .bind(ATTEMPTS_LIMIT)
        .fetch_all(&mut **tx)
        .await?
        .iter()
        .map(attempt_dto)
        .collect()
}

/// How a person reads a report's delivery: from its latest attempt.
fn delivery_of(status: &str, latest: Option<&Value>) -> &'static str {
    if status == "discarded" {
        return "discarded";
    }
    match latest.and_then(|a| a["state"].as_str()) {
        Some("delivered") => "delivered",
        Some("sending") => "pending",
        Some("unknown") => "unknown",
        Some("rejected") => "rejected",
        Some("not_sent") => "not_sent",
        _ => "draft",
    }
}

/// The full report DTO as its person reads it.
async fn report_dto(tx: &mut Tx, r: &Report) -> Result<Value, Problem> {
    let s = shot(tx, &r.id).await?;
    let list = attempts(tx, &r.id).await?;
    let current = destination(tx, &r.company).await?;
    let review = r.reviewed.as_ref().map(|v| {
        let fresh = v.revision == r.revision
            && current
                .as_ref()
                .is_some_and(|d| d.id == v.destination && d.revision == v.destination_revision);
        json!({
            "reportRevision": v.revision,
            "payloadDigest": v.digest,
            "destinationId": v.destination,
            "destinationRevision": v.destination_revision,
            "reviewedAt": v.at,
            "current": fresh,
        })
    });
    let editable = r.status == "draft";
    Ok(json!({
        "id": r.id,
        "companyId": r.company,
        "module": r.module,
        "description": r.description,
        "contact": r.contact,
        "diagnostics": diagnostics_json(&r.diagnostics),
        "redactions": r.redactions,
        "screenshot": s.map(|s| json!({"contentType": s.content_type, "size": s.size, "sha256": s.sha256})),
        "status": r.status,
        "delivery": delivery_of(&r.status, list.first()),
        "revision": r.revision,
        "review": review,
        "attempts": list,
        "createdAt": r.created_at,
        "updatedAt": r.updated_at,
        "finishedAt": r.finished_at,
        "viewer": {
            "canEdit": editable,
            "canSubmit": editable,
            "canDiscard": editable,
        },
    }))
}

/// `expectedRevision`, required on every report mutation.
fn expected_revision(body: &serde_json::Map<String, Value>, errors: &mut Vec<Value>) -> i32 {
    match body
        .get("expectedRevision")
        .and_then(Value::as_i64)
        .filter(|n| (1..=i64::from(i32::MAX)).contains(n))
    {
        Some(n) => n as i32,
        None => {
            errors.push(crate::tenants::issue(
                "expectedRevision",
                "Expected the report's current revision",
            ));
            0
        }
    }
}

fn stale(current: i32) -> Problem {
    Problem::PreconditionFailed(
        "The report changed since you opened it. Review the current version and try again.",
        Some(current),
    )
}

/// A report whose payload is fixed (submitted, delivered or discarded) is not changed again.
fn ensure_draft(r: &Report) -> Result<(), Problem> {
    match r.status.as_str() {
        "draft" => Ok(()),
        "submitted" => Err(coded(
            "feedback_already_submitted",
            "This report was already sent and its delivery is not settled yet; it cannot change now.",
        )),
        _ => Err(coded(
            "feedback_report_closed",
            "This report was already delivered or discarded.",
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn report() -> Report {
        Report {
            id: "r".into(),
            company: "c".into(),
            module: "cowork".into(),
            description: Some("It broke".into()),
            contact: None,
            diagnostics: vec![("error_code".into(), "not_found".into())],
            redactions: json!({}),
            status: "draft".into(),
            revision: 1,
            reviewed: None,
            created_at: String::new(),
            updated_at: String::new(),
            finished_at: None,
        }
    }

    #[test]
    fn payload_bytes_are_stable_and_carry_only_report_fields() {
        let r = report();
        let a = payload(&r, None);
        assert_eq!(a, payload(&r, None));
        assert_eq!(
            String::from_utf8(a).unwrap(),
            r#"{"format":"aicos-support-report-v1","module":"cowork","description":"It broke","contact":null,"diagnostics":[{"key":"error_code","value":"not_found"}],"screenshot":null}"#
        );
        let s = Shot {
            content_type: "image/png".into(),
            size: 3,
            sha256: "ab".into(),
        };
        let with = String::from_utf8(payload(&r, Some((&s, b"abc")))).unwrap();
        assert!(with.contains(r#""dataBase64":"YWJj""#));
        assert_ne!(digest(with.as_bytes()), digest(&payload(&r, None)));
    }

    #[test]
    fn delivery_reads_the_latest_attempt() {
        assert_eq!(delivery_of("draft", None), "draft");
        assert_eq!(
            delivery_of("submitted", Some(&json!({"state":"sending"}))),
            "pending"
        );
        assert_eq!(
            delivery_of("submitted", Some(&json!({"state":"unknown"}))),
            "unknown"
        );
        assert_eq!(
            delivery_of("draft", Some(&json!({"state":"rejected"}))),
            "rejected"
        );
        assert_eq!(
            delivery_of("delivered", Some(&json!({"state":"delivered"}))),
            "delivered"
        );
        assert_eq!(delivery_of("discarded", None), "discarded");
    }

    #[test]
    fn digests_are_prefixed_sha256() {
        let d = digest(b"x");
        assert!(d.starts_with("sha256:") && d.len() == 71);
    }
}
