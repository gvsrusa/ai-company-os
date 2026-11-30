use super::*;
use crate::request::RawWebhookBody;
use chrono::{DateTime, NaiveDate, SecondsFormat};
use regex::Regex;
use ring::hmac;
use std::sync::LazyLock;

static LOGIN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9-]{1,39}(\[bot\])?$").unwrap());
fn clipped(v: &Value, limit: usize) -> Option<String> {
    v.as_str()
        .map(|s| String::from_utf16_lossy(&s.encode_utf16().take(limit).collect::<Vec<_>>()))
}
fn integer(v: &Value) -> Option<i64> {
    v.as_f64()
        .filter(|n| n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0)
        .map(|n| n as i64)
}
fn reported_at(v: &Value) -> Option<String> {
    let s = v.as_str().filter(|s| s.encode_utf16().count() <= 40)?;
    let at = DateTime::parse_from_rfc3339(s)
        .or_else(|_| DateTime::parse_from_rfc2822(s))
        .ok()
        .map(|d| d.to_utc())
        .or_else(|| {
            NaiveDate::parse_from_str(s, "%Y-%m-%d")
                .ok()?
                .and_hms_opt(0, 0, 0)
                .map(|date| date.and_utc())
        })?;
    Some(at.to_rfc3339_opts(SecondsFormat::Millis, true))
}
pub(super) async fn receive(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(connection): Path<String>,
    req: Request,
) -> Response {
    accept(&app, &connection, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}
async fn accept(app: &App, connection: &str, req: Request) -> Result<Response, Problem> {
    let (parts, _) = req.into_parts();
    let raw = &parts
        .extensions
        .get::<RawWebhookBody>()
        .ok_or(Problem::WebhookUnauthorized)?
        .0;
    let header = |name: &str| {
        parts
            .headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .filter(|s| !s.is_empty() && s.len() <= 100)
            .ok_or(Problem::WebhookUnauthorized)
    };
    let event = header("x-github-event")?;
    let delivery = header("x-github-delivery")?;
    let signature = header("x-hub-signature-256")?
        .strip_prefix("sha256=")
        .filter(|s| {
            s.len() == 64
                && s.bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        })
        .and_then(|s| hex::decode(s).ok())
        .ok_or(Problem::WebhookUnauthorized)?;
    let key = uuid::Uuid::parse_str(connection)
        .ok()
        .filter(|u| u.to_string().eq_ignore_ascii_case(connection))
        .ok_or(Problem::WebhookUnauthorized)?
        .to_string();
    let mut tx = app.db.begin().await?;
    let (tenant,company,reference):(String,String,String)=sqlx::query_as("SELECT tenant_id::text,company_id::text,webhook_secret_ref FROM auth.webhook_target($1::text::uuid) WHERE status='active' AND coalesce(webhook_secret_ref,'')<>''")
        .bind(&key).fetch_optional(&mut *tx).await?.ok_or(Problem::WebhookUnauthorized)?;
    let mut ctx = service_scope(tx, tenant).await?;
    let secret =
        match secrets::credential(app, &mut ctx, &company, Some(&reference), "the API").await {
            Ok(Some(secret)) => secret,
            Ok(None) | Err(Problem::LifecycleConflict(_) | Problem::NotReadyDetail(_)) => {
                return Err(Problem::WebhookUnauthorized);
            }
            Err(e) => return Err(e),
        };
    hmac::verify(
        &hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes()),
        raw,
        &signature,
    )
    .map_err(|_| Problem::WebhookUnauthorized)?;
    drop(secret);
    let body: Value = serde_json::from_str(&String::from_utf8_lossy(raw))
        .map_err(|_| Problem::WebhookUnauthorized)?;
    if body.is_null() {
        return Err(Problem::WebhookUnauthorized);
    }
    let pr = body["number"]
        .is_number()
        .then_some(&body["number"])
        .or_else(|| {
            body["pull_request"]["number"]
                .is_number()
                .then_some(&body["pull_request"]["number"])
        });
    let repo = clipped(&body["repository"]["full_name"], 200);
    let action = clipped(&body["action"], 50);
    let issue = (event == "issues")
        .then(|| integer(&body["issue"]["number"]))
        .flatten()
        .filter(|n| (1..=i32::MAX as i64).contains(n))
        .map(|n| n as i32);
    let deployment = (event == "deployment_status")
        .then(|| integer(&body["deployment"]["id"]))
        .flatten()
        .filter(|n| *n > 0)
        .map(|n| n.to_string());
    let mut summary = json!({"action":action,"prNumber":pr,"repository":repo});
    if let Some(n) = issue {
        summary["issueNumber"] = json!(n);
    }
    if let Some(id) = &deployment {
        summary["deploymentId"] = json!(id);
    }
    let inserted: bool = sqlx::query_scalar(
        "SELECT auth.record_webhook($1::text::uuid,$2,$3,$4,$5::text::jsonb,$6,$7::text::integer)",
    )
    .bind(&key)
    .bind(delivery)
    .bind(event)
    .bind(aicos_workspace::revision(raw))
    .bind(summary.to_string())
    .bind(&repo)
    .bind(pr.map(aicos_js_json::stringify::ordinary))
    .fetch_one(&mut *ctx.tx)
    .await?;
    if inserted && let Some(repo) = repo.filter(|s| !s.is_empty()) {
        if let Some(n) = issue {
            sqlx::query("SELECT auth.flag_tracker_links($1::text::uuid,$2,$3,$4)")
                .bind(&key)
                .bind(delivery)
                .bind(&repo)
                .bind(n)
                .execute(&mut *ctx.tx)
                .await?;
        }
        if event == "pull_request"
            && let Some(action @ ("closed" | "reopened")) = action.as_deref()
            && let Some(n) = pr
                .and_then(integer)
                .and_then(|n| i32::try_from(n).ok())
                .filter(|n| *n > 0)
        {
            let merged = (action == "closed")
                .then(|| body["pull_request"]["merged"].as_bool())
                .flatten();
            let sender = body["sender"]["login"]
                .as_str()
                .filter(|s| LOGIN.is_match(s));
            let repo_id = integer(&body["repository"]["id"]).map(|n| n.to_string());
            sqlx::query("SELECT auth.record_pull_request_event($1::text::uuid,$2,$3,$4,$5,$6,$7,$8,$9::text::timestamptz)")
                .bind(&key).bind(delivery).bind(&repo).bind(repo_id).bind(n).bind(action).bind(merged).bind(sender).bind(reported_at(&body["pull_request"]["updated_at"]))
                .execute(&mut *ctx.tx).await?;
        }
        if let Some(deployment) = deployment {
            sqlx::query("SELECT auth.flag_deployment_status($1::text::uuid,$2,$3,$4)")
                .bind(&key)
                .bind(delivery)
                .bind(&repo)
                .bind(deployment)
                .execute(&mut *ctx.tx)
                .await?;
        }
    }
    ctx.tx.commit().await?;
    Ok((
        axum::http::StatusCode::ACCEPTED,
        Entity(json!({"status":if inserted{"recorded"}else{"duplicate"}})),
    )
        .into_response())
}
