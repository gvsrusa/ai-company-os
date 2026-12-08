//! `GET /v1/companies/{company_id}/feedback`: the company's support destination as every member
//! may see it (label, host, revision, whether delivery is available here), the caller's own
//! reports and what the caller may do.
//!
//! `PUT /v1/companies/{company_id}/feedback/destination` (owners and admins): set the intake URL
//! and the secret references of its bearer token and acceptance key. `expectedRevision` 0
//! creates; every change is a new revision, so reviews bound to the old one go stale.
use super::{LIST_LIMIT, destination, destination_dto, input, intake, scope, uuid_param};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    resources::{ensure_company, secrets},
    tenants::issue,
};
use axum::{
    extract::{Extension, Path, Request, State},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::Row;

const SUMMARIES: &str = concat!(
    r#"SELECT r.id::text, r.module, r.status, r.revision, left(r.description, 120) AS excerpt, "#,
    iso!("r.updated_at"),
    r#" AS updated_at,
       (SELECT a.state FROM feedback_delivery_attempts a WHERE a.tenant_id=r.tenant_id AND a.report_id=r.id
         ORDER BY a.claimed_at DESC, a.id DESC LIMIT 1) AS latest,
       (SELECT a.acceptance_id FROM feedback_delivery_attempts a WHERE a.tenant_id=r.tenant_id
         AND a.report_id=r.id AND a.state='delivered') AS acceptance_id
  FROM feedback_reports r
 WHERE r.company_id=$1::text::uuid AND r.user_id=auth.current_user_id()
 ORDER BY r.updated_at DESC, r.id DESC LIMIT $2"#
);

pub(super) async fn overview(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    req: Request,
) -> Response {
    async move {
        let mut ctx = scope(&app, req.headers(), None, "company.read").await?;
        let company = uuid_param("companyId", &company)?;
        ensure_company(&mut ctx.tx, &company).await?;
        let dto = view(&app, &mut ctx, &company).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(dto).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

async fn view(
    app: &App,
    ctx: &mut super::super::TenantScope,
    company: &str,
) -> Result<Value, Problem> {
    let managing = matches!(ctx.role.as_str(), "owner" | "admin");
    let dest = destination(&mut ctx.tx, company).await?;
    let rows = sqlx::query(SUMMARIES)
        .bind(company)
        .bind(LIST_LIMIT)
        .fetch_all(&mut *ctx.tx)
        .await?;
    let reports = rows
        .iter()
        .map(|r| -> Result<Value, Problem> {
            let status: String = r.try_get("status")?;
            let latest: Option<String> = r.try_get("latest")?;
            Ok(json!({
                "id": r.try_get::<String,_>("id")?,
                "module": r.try_get::<String,_>("module")?,
                "status": status,
                "delivery": super::delivery_of(&status, latest.map(|s| json!({"state": s})).as_ref()),
                "revision": r.try_get::<i32,_>("revision")?,
                "excerpt": r.try_get::<Option<String>,_>("excerpt")?,
                "acceptanceId": r.try_get::<Option<String>,_>("acceptance_id")?,
                "updatedAt": r.try_get::<String,_>("updated_at")?,
            }))
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok(json!({
        "companyId": company,
        "adapter": {
            "protocol": intake::PROTOCOL,
            "qualification": "not_yet_qualified",
        },
        "destination": dest.as_ref().map(|d| destination_dto(app, d, managing)),
        "reports": reports,
        "viewer": {
            "canReport": aicos_authz::can(&ctx.role, "task.write"),
            "canConfigure": aicos_authz::can(&ctx.role, "integration.manage"),
        },
    }))
}

fn reference(body: &serde_json::Map<String, Value>, k: &str, errors: &mut Vec<Value>) -> String {
    match body.get(k).and_then(Value::as_str) {
        Some(s)
            if (s.starts_with("vault:") || s.starts_with("env:"))
                && s.len() <= 134
                && s.split_once(':').is_some_and(|(_, n)| {
                    !n.is_empty()
                        && n.bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
                }) =>
        {
            s.to_owned()
        }
        _ => {
            errors.push(issue(
                k,
                "Expected a secret reference (vault:NAME or env:NAME)",
            ));
            String::new()
        }
    }
}

/// An intake URL: http(s), a host, no credentials, query or fragment, at most 500 characters.
pub(super) fn intake_url(s: &str) -> Option<String> {
    let u = url::Url::parse(s.trim()).ok()?;
    let ok = matches!(u.scheme(), "http" | "https")
        && u.host().is_some()
        && u.username().is_empty()
        && u.password().is_none()
        && u.query().is_none()
        && u.fragment().is_none();
    let text = u.as_str().trim_end_matches('/').to_owned();
    (ok && text.len() <= 500 && !text.chars().any(char::is_whitespace)).then_some(text)
}

pub(super) async fn configure(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    req: Request,
) -> Response {
    configure_inner(&app, company, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn configure_inner(app: &App, company: String, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "integration.manage").await?;
    let company = uuid_param("companyId", &company)?;
    let body = input::object(&req)?;
    let mut errors = Vec::new();
    let label = input::text(body.get("label"), "label", 1, 120, &mut errors).map(str::to_owned);
    let url = match body
        .get("intakeUrl")
        .and_then(Value::as_str)
        .and_then(intake_url)
    {
        Some(u) => u,
        None => {
            errors.push(issue(
                "intakeUrl",
                "Expected an http(s) URL without credentials, query or fragment",
            ));
            String::new()
        }
    };
    let token_ref = reference(body, "tokenRef", &mut errors);
    let key_ref = reference(body, "acceptanceKeyRef", &mut errors);
    if !token_ref.is_empty() && token_ref == key_ref {
        errors.push(issue(
            "acceptanceKeyRef",
            "The acceptance key must differ from the bearer token",
        ));
    }
    let expected = body
        .get("expectedRevision")
        .and_then(Value::as_i64)
        .filter(|n| (0..=i64::from(i32::MAX)).contains(n));
    if expected.is_none() {
        errors.push(issue(
            "expectedRevision",
            "Expected the destination's current revision (0 to create)",
        ));
    }
    input::check_keys(
        body,
        &[
            "label",
            "intakeUrl",
            "tokenRef",
            "acceptanceKeyRef",
            "expectedRevision",
        ],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let (label, expected) = (
        label.unwrap_or_default(),
        expected.unwrap_or_default() as i32,
    );
    ensure_company(&mut ctx.tx, &company).await?;
    secrets::assert_references(
        app,
        &mut ctx.tx,
        &ctx.tenant,
        &company,
        &[
            ("tokenRef", Some(token_ref.as_str())),
            ("acceptanceKeyRef", Some(key_ref.as_str())),
        ],
    )
    .await?;
    let current: Option<i32> = sqlx::query_scalar(
        "SELECT revision FROM feedback_destinations WHERE company_id=$1::text::uuid FOR UPDATE",
    )
    .bind(&company)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    if current.unwrap_or(0) != expected {
        return Err(Problem::PreconditionFailed(
            "The support destination changed since you opened it.",
            current,
        ));
    }
    let written = if current.is_none() {
        sqlx::query(
            "INSERT INTO feedback_destinations (tenant_id, company_id, label, intake_url, token_ref,
                acceptance_key_ref, created_by, updated_by)
             VALUES ($1::text::uuid,$2::text::uuid,$3,$4,$5,$6,auth.current_user_id(),auth.current_user_id())",
        )
        .bind(&ctx.tenant)
        .bind(&company)
        .bind(&label)
        .bind(&url)
        .bind(&token_ref)
        .bind(&key_ref)
        .execute(&mut *ctx.tx)
        .await
    } else {
        sqlx::query(
            "UPDATE feedback_destinations SET label=$2, intake_url=$3, token_ref=$4, acceptance_key_ref=$5,
                revision=revision+1, updated_by=auth.current_user_id(), updated_at=now()
              WHERE company_id=$1::text::uuid",
        )
        .bind(&company)
        .bind(&label)
        .bind(&url)
        .bind(&token_ref)
        .bind(&key_ref)
        .execute(&mut *ctx.tx)
        .await
    };
    written.map_err(|e| match e.as_database_error().and_then(|d| d.code()) {
        Some(c) if c == "23505" => Problem::PreconditionFailed(
            "The support destination changed since you opened it.",
            None,
        ),
        _ => Problem::from(e),
    })?;
    let dto = view(app, &mut ctx, &company).await?;
    ctx.tx.commit().await?;
    Ok(Entity(dto).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn intake_urls_are_plain_http_endpoints() {
        assert_eq!(
            intake_url("https://support.example.com/intake/").as_deref(),
            Some("https://support.example.com/intake")
        );
        assert_eq!(
            intake_url("http://127.0.0.1:4100").as_deref(),
            Some("http://127.0.0.1:4100")
        );
        assert!(intake_url("ftp://x.example").is_none());
        assert!(intake_url("https://u:p@x.example").is_none());
        assert!(intake_url("https://x.example/?a=1").is_none());
        assert!(intake_url("https://x.example/#f").is_none());
        assert!(intake_url("not a url").is_none());
    }
}
