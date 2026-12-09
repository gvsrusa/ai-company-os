//! A person's support report: create, read, edit, attach or remove a screenshot, preview what
//! would be sent, and discard. Every save redacts on the server; every edit is a new revision
//! that clears the review. Only the reporting person reads or changes a report (RLS).
use super::{
    CONTACT_MAX, DESCRIPTION_MAX, MAX_DIAGNOSTICS_INPUT, MODULES, Report, SCREENSHOT_MAX,
    destination, destination_dto, digest, ensure_draft, expected_revision, input, load, payload,
    payload_view, redact, report_dto, scope, sha256_hex, shot, shot_bytes, stale, uuid_param,
};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    resources::ensure_company,
    tenants::issue,
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use serde_json::{Map, Value, json};

/// Validated report fields from a create or edit body (absent fields stay `None`).
#[derive(Default)]
struct Fields {
    module: Option<String>,
    description: Option<String>,
    /// `Some(None)` clears the contact.
    contact: Option<Option<String>>,
    diagnostics: Option<Vec<(String, String)>>,
}

fn fields(body: &Map<String, Value>, creating: bool, errors: &mut Vec<Value>) -> Fields {
    let mut f = Fields::default();
    match body.get("module") {
        Some(Value::String(m)) if MODULES.contains(&m.as_str()) => f.module = Some(m.clone()),
        None if !creating => {}
        _ => errors.push(issue(
            "module",
            &format!("Expected one of: {}", MODULES.join(", ")),
        )),
    }
    if creating || body.contains_key("description") {
        f.description = input::text(
            body.get("description"),
            "description",
            1,
            DESCRIPTION_MAX,
            errors,
        )
        .map(str::to_owned);
    }
    match body.get("contact") {
        None => {}
        Some(Value::Null) => f.contact = Some(None),
        v => {
            f.contact =
                input::text(v, "contact", 1, CONTACT_MAX, errors).map(|s| Some(s.to_owned()))
        }
    }
    match body.get("diagnostics") {
        None if creating => f.diagnostics = Some(Vec::new()),
        None => {}
        Some(Value::Array(items)) if items.len() <= MAX_DIAGNOSTICS_INPUT => {
            let mut out = Vec::new();
            for (i, item) in items.iter().enumerate() {
                let path = format!("diagnostics.{i}");
                let Some(o) = item.as_object() else {
                    errors.push(issue(&path, "Expected an object with key and value"));
                    continue;
                };
                if o.keys().any(|k| k != "key" && k != "value") {
                    errors.push(issue(&path, "Only key and value are allowed"));
                    continue;
                }
                let key = o.get("key").and_then(Value::as_str);
                let value = o.get("value").and_then(Value::as_str);
                match (key, value) {
                    (Some(k), Some(v))
                        if redact::KEYS.contains(&k) && (1..=200).contains(&v.chars().count()) =>
                    {
                        out.push((k.to_owned(), v.to_owned()));
                    }
                    (Some(k), _) if !redact::KEYS.contains(&k) => errors.push(issue(
                        &format!("{path}.key"),
                        &format!("Expected one of: {}", redact::KEYS.join(", ")),
                    )),
                    _ => errors.push(issue(
                        &format!("{path}.value"),
                        "Expected a value of 1 to 200 characters",
                    )),
                }
            }
            f.diagnostics = Some(out);
        }
        _ => errors.push(issue(
            "diagnostics",
            &format!("Expected at most {MAX_DIAGNOSTICS_INPUT} diagnostics"),
        )),
    }
    f
}

/// Redacted columns: (description, diagnostics JSON, redaction summary).
fn redacted(
    description: &str,
    diagnostics: &[(String, String)],
    previous_removed: Option<&Value>,
) -> (String, Value, Value) {
    let (text, n) = redact::description(description);
    // A replacement can be longer than what it replaced; the stored text stays within bounds.
    let text: String = text.chars().take(DESCRIPTION_MAX).collect();
    let r = redact::diagnostics(diagnostics, chrono::Utc::now());
    let mut removed: Vec<Value> = r
        .removed
        .iter()
        .map(|(k, why)| json!({"key": k, "reason": why}))
        .collect();
    // A removal the person made themselves is not a redaction; earlier server removals stay
    // listed until the diagnostics are replaced.
    if let Some(Value::Array(prev)) = previous_removed {
        for p in prev {
            if !removed.contains(p) {
                removed.push(p.clone());
            }
        }
    }
    (
        text,
        super::diagnostics_json(&r.kept),
        json!({"removed": removed, "descriptionRedactions": n}),
    )
}

pub(super) async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    req: Request,
) -> Response {
    create_inner(&app, company, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn create_inner(app: &App, company: String, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let company = uuid_param("companyId", &company)?;
    let body = input::object(&req)?;
    let mut errors = Vec::new();
    let f = fields(body, true, &mut errors);
    input::check_keys(
        body,
        &["module", "description", "contact", "diagnostics"],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let path = req.uri().path().to_owned();
    let idem = crate::idempotency::PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        &path,
        &Value::Object(body.clone()),
    )?;
    if let Some((code, body)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return Ok((code, Entity(body)).into_response());
    }
    ensure_company(&mut ctx.tx, &company).await?;
    let (description, diagnostics, redactions) = redacted(
        f.description.as_deref().unwrap_or_default(),
        f.diagnostics.as_deref().unwrap_or_default(),
        None,
    );
    let id: String = sqlx::query_scalar(
        "INSERT INTO feedback_reports (tenant_id, company_id, user_id, module, description, contact,
            diagnostics, redactions)
         VALUES ($1::text::uuid,$2::text::uuid,auth.current_user_id(),$3,$4,$5,$6::text::jsonb,$7::text::jsonb)
         RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(&company)
    .bind(f.module.as_deref().unwrap_or("other"))
    .bind(&description)
    .bind(f.contact.flatten())
    .bind(diagnostics.to_string())
    .bind(redactions.to_string())
    .fetch_one(&mut *ctx.tx)
    .await?;
    let r = load(&mut ctx.tx, &id, false).await?;
    let dto = report_dto(&mut ctx.tx, &r).await?;
    idem.store(&mut ctx.tx, &dto).await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(dto)).into_response())
}

pub(super) async fn read(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(report): Path<String>,
    req: Request,
) -> Response {
    async move {
        let mut ctx = scope(&app, req.headers(), None, "company.read").await?;
        let report = uuid_param("reportId", &report)?;
        let r = load(&mut ctx.tx, &report, false).await?;
        let dto = report_dto(&mut ctx.tx, &r).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(dto).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// Bump the report to a new revision with no review (the trigger insists on both).
async fn bump(tx: &mut super::Tx, r: &Report) -> Result<(), Problem> {
    sqlx::query(
        "UPDATE feedback_reports SET revision=revision+1, reviewed_revision=NULL, reviewed_digest=NULL,
            reviewed_destination_id=NULL, reviewed_destination_revision=NULL, reviewed_at=NULL,
            updated_at=clock_timestamp()
          WHERE id=$1::text::uuid",
    )
    .bind(&r.id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub(super) async fn edit(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(report): Path<String>,
    req: Request,
) -> Response {
    async move {
        let mut ctx = scope(&app, req.headers(), None, "task.write").await?;
        let report = uuid_param("reportId", &report)?;
        let body = input::object(&req)?;
        let mut errors = Vec::new();
        let expected = expected_revision(body, &mut errors);
        let f = fields(body, false, &mut errors);
        let remove_shot = match body.get("screenshot") {
            None => false,
            Some(Value::Null) => true,
            Some(_) => {
                errors.push(issue(
                    "screenshot",
                    "Only null (remove the screenshot) is accepted here",
                ));
                false
            }
        };
        input::check_keys(
            body,
            &["expectedRevision", "module", "description", "contact", "diagnostics", "screenshot"],
            &mut errors,
        );
        let changes = f.module.is_some()
            || f.description.is_some()
            || f.contact.is_some()
            || f.diagnostics.is_some()
            || remove_shot;
        if errors.is_empty() && !changes {
            errors.push(issue("(body)", "Nothing to change"));
        }
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        let r = load(&mut ctx.tx, &report, true).await?;
        ensure_draft(&r)?;
        if r.revision != expected {
            return Err(stale(r.revision));
        }
        let description = f
            .description
            .clone()
            .or_else(|| r.description.clone())
            .unwrap_or_default();
        let replaced = f.diagnostics.is_some();
        let diagnostics = f.diagnostics.clone().unwrap_or_else(|| r.diagnostics.clone());
        let previous = (!replaced).then(|| r.redactions.get("removed")).flatten();
        let (description, diagnostics, mut redactions) =
            redacted(&description, &diagnostics, previous);
        if f.description.is_none() {
            redactions["descriptionRedactions"] =
                r.redactions["descriptionRedactions"].clone();
        }
        sqlx::query(
            "UPDATE feedback_reports SET module=$2, description=$3, contact=$4, diagnostics=$5::text::jsonb,
                redactions=$6::text::jsonb, revision=revision+1, reviewed_revision=NULL, reviewed_digest=NULL,
                reviewed_destination_id=NULL, reviewed_destination_revision=NULL, reviewed_at=NULL,
                updated_at=clock_timestamp()
              WHERE id=$1::text::uuid",
        )
        .bind(&r.id)
        .bind(f.module.as_deref().unwrap_or(&r.module))
        .bind(&description)
        .bind(f.contact.clone().unwrap_or_else(|| r.contact.clone()))
        .bind(diagnostics.to_string())
        .bind(redactions.to_string())
        .execute(&mut *ctx.tx)
        .await?;
        if remove_shot {
            // Removed bytes are deleted now, in the same transaction.
            sqlx::query("DELETE FROM feedback_screenshots WHERE report_id=$1::text::uuid")
                .bind(&r.id)
                .execute(&mut *ctx.tx)
                .await?;
        }
        let r = load(&mut ctx.tx, &report, false).await?;
        let dto = report_dto(&mut ctx.tx, &r).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(dto).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// The image type its bytes actually are, when it is one we accept.
pub(super) fn sniff(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]) {
        Some("image/png")
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        Some("image/jpeg")
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}

pub(super) async fn attach(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(report): Path<String>,
    req: Request,
) -> Response {
    async move {
        use base64::Engine;
        let mut ctx = scope(&app, req.headers(), None, "task.write").await?;
        let report = uuid_param("reportId", &report)?;
        let body = input::object(&req)?;
        let mut errors = Vec::new();
        let expected = expected_revision(body, &mut errors);
        let declared = body.get("contentType").and_then(Value::as_str);
        if !matches!(declared, Some("image/png" | "image/jpeg" | "image/webp")) {
            errors.push(issue("contentType", "Expected image/png, image/jpeg or image/webp"));
        }
        let bytes = body
            .get("dataBase64")
            .and_then(Value::as_str)
            .and_then(|s| base64::engine::general_purpose::STANDARD.decode(s).ok());
        match &bytes {
            None => errors.push(issue("dataBase64", "Expected base64 image bytes")),
            Some(b) if b.is_empty() || b.len() > SCREENSHOT_MAX => errors.push(issue(
                "dataBase64",
                &format!("The image must be 1 byte to {} KiB", SCREENSHOT_MAX / 1024),
            )),
            Some(b) if sniff(b) != declared => errors.push(issue(
                "dataBase64",
                "The bytes are not an image of the declared type",
            )),
            _ => {}
        }
        input::check_keys(body, &["expectedRevision", "contentType", "dataBase64"], &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        let (bytes, declared) = (bytes.unwrap_or_default(), declared.unwrap_or_default());
        let r = load(&mut ctx.tx, &report, true).await?;
        ensure_draft(&r)?;
        if r.revision != expected {
            return Err(stale(r.revision));
        }
        // A replaced screenshot's bytes are deleted now, in the same transaction.
        sqlx::query("DELETE FROM feedback_screenshots WHERE report_id=$1::text::uuid")
            .bind(&r.id)
            .execute(&mut *ctx.tx)
            .await?;
        sqlx::query(
            "INSERT INTO feedback_screenshots (tenant_id, report_id, user_id, content_type, byte_size, sha256, bytes)
             VALUES ($1::text::uuid,$2::text::uuid,auth.current_user_id(),$3,$4,$5,$6)",
        )
        .bind(&ctx.tenant)
        .bind(&r.id)
        .bind(declared)
        .bind(bytes.len() as i32)
        .bind(sha256_hex(&bytes))
        .bind(&bytes)
        .execute(&mut *ctx.tx)
        .await?;
        bump(&mut ctx.tx, &r).await?;
        let r = load(&mut ctx.tx, &report, false).await?;
        let dto = report_dto(&mut ctx.tx, &r).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(dto).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// `GET …/screenshot`: the exact bytes that would be sent, for the person to see.
pub(super) async fn screenshot(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(report): Path<String>,
    req: Request,
) -> Response {
    async move {
        let mut ctx = scope(&app, req.headers(), None, "company.read").await?;
        let report = uuid_param("reportId", &report)?;
        load(&mut ctx.tx, &report, false).await?;
        let meta = shot(&mut ctx.tx, &report).await?.ok_or(Problem::Missing)?;
        let bytes = shot_bytes(&mut ctx.tx, &report)
            .await?
            .ok_or(Problem::Missing)?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(
            (
                [
                    (header::CONTENT_TYPE, meta.content_type),
                    (header::CACHE_CONTROL, "private, no-store".to_owned()),
                    (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_owned()),
                    (header::ETAG, format!("\"{}\"", meta.sha256)),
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

/// `POST …/preview`: what the intake would receive for this revision, and where. With a
/// destination, the payload digest is bound to the report and destination revisions (the
/// review submit requires); without one, the draft is kept and the reason is given.
pub(super) async fn preview(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(report): Path<String>,
    req: Request,
) -> Response {
    async move {
        let mut ctx = scope(&app, req.headers(), None, "task.write").await?;
        let report = uuid_param("reportId", &report)?;
        let body = input::object(&req)?;
        let mut errors = Vec::new();
        let expected = expected_revision(body, &mut errors);
        input::check_keys(body, &["expectedRevision"], &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        let r = load(&mut ctx.tx, &report, true).await?;
        ensure_draft(&r)?;
        if r.revision != expected {
            return Err(stale(r.revision));
        }
        let meta = shot(&mut ctx.tx, &r.id).await?;
        let bytes = shot_bytes(&mut ctx.tx, &r.id).await?;
        let sent = payload(&r, meta.as_ref().zip(bytes.as_deref()));
        let payload_digest = digest(&sent);
        let dest = destination(&mut ctx.tx, &r.company).await?;
        let blocked = match &dest {
            None => Some("support_destination_missing"),
            Some(d) if super::intake::adapter(&app, &d.url).is_none() => {
                Some("support_destination_unavailable")
            }
            Some(_) => None,
        };
        if let Some(d) = &dest {
            sqlx::query(
                "UPDATE feedback_reports SET reviewed_revision=revision, reviewed_digest=$2,
                    reviewed_destination_id=$3::text::uuid, reviewed_destination_revision=$4,
                    reviewed_at=clock_timestamp()
                  WHERE id=$1::text::uuid",
            )
            .bind(&r.id)
            .bind(&payload_digest)
            .bind(&d.id)
            .bind(d.revision)
            .execute(&mut *ctx.tx)
            .await?;
        }
        let dto = json!({
            "reportId": r.id,
            "reportRevision": r.revision,
            "payloadDigest": payload_digest,
            "byteLength": sent.len(),
            "payload": payload_view(&r, meta.as_ref()),
            "redactions": r.redactions,
            "destination": dest.as_ref().map(|d| destination_dto(&app, d, false)),
            "canSubmit": blocked.is_none(),
            "blockedBy": blocked,
        });
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(dto).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// `POST …/discard`: drop a draft. Its content and screenshot bytes are deleted now; the row is
/// a content-free receipt.
pub(super) async fn discard(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(report): Path<String>,
    req: Request,
) -> Response {
    async move {
        let mut ctx = scope(&app, req.headers(), None, "task.write").await?;
        let report = uuid_param("reportId", &report)?;
        let body = input::object(&req)?;
        let mut errors = Vec::new();
        let expected = expected_revision(body, &mut errors);
        input::check_keys(body, &["expectedRevision"], &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        let r = load(&mut ctx.tx, &report, true).await?;
        ensure_draft(&r)?;
        if r.revision != expected {
            return Err(stale(r.revision));
        }
        sqlx::query("DELETE FROM feedback_screenshots WHERE report_id=$1::text::uuid")
            .bind(&r.id)
            .execute(&mut *ctx.tx)
            .await?;
        sqlx::query(
            "UPDATE feedback_reports SET status='discarded', description=NULL, contact=NULL,
                diagnostics='[]'::jsonb, finished_at=clock_timestamp(), updated_at=clock_timestamp()
              WHERE id=$1::text::uuid",
        )
        .bind(&r.id)
        .execute(&mut *ctx.tx)
        .await?;
        let r = load(&mut ctx.tx, &report, false).await?;
        let dto = report_dto(&mut ctx.tx, &r).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(dto).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn images_are_sniffed_by_their_bytes() {
        assert_eq!(
            sniff(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0]),
            Some("image/png")
        );
        assert_eq!(sniff(&[0xff, 0xd8, 0xff, 0xe0]), Some("image/jpeg"));
        assert_eq!(sniff(b"RIFF\0\0\0\0WEBPVP8 "), Some("image/webp"));
        assert_eq!(sniff(b"<svg xmlns=..."), None);
        assert_eq!(sniff(b""), None);
    }

    #[test]
    fn creating_requires_module_and_description_and_refuses_unknown_diagnostics() {
        let body = json!({"diagnostics": [{"key": "cookie", "value": "a=b"}, {"key": "route"}]});
        let mut errors = Vec::new();
        fields(body.as_object().unwrap(), true, &mut errors);
        let paths: Vec<_> = errors
            .iter()
            .map(|e| e["path"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(
            paths,
            [
                "module",
                "description",
                "diagnostics.0.key",
                "diagnostics.1.value"
            ]
        );
    }

    #[test]
    fn redaction_summary_never_holds_values() {
        let (text, diags, summary) = redacted(
            "token=abc123secret broke it",
            &[(
                "error_code".into(),
                concat!("sk_live_", "4eC39HqLyjWDarjtT1zdp7dc").into(),
            )],
            None,
        );
        assert_eq!(text, "token=[redacted] broke it");
        assert_eq!(diags, json!([]));
        assert_eq!(
            summary,
            json!({"removed":[{"key":"error_code","reason":"credential_like"}],"descriptionRedactions":1})
        );
        assert!(!summary.to_string().contains("sk_live"));
    }
}
