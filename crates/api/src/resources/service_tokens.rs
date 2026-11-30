//! Public OAuth client credential exchange for build and interface audiences.
pub(super) mod caller;
mod signing;
use super::{input, sha256};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    tenants::{issue, type_name},
};
use axum::{
    extract::{Extension, Request, State},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
pub use signing::Signing;
use sqlx::Row;

pub async fn jwks(State(app): State<App>, Extension(id): Extension<RequestId>) -> Response {
    app.service_signing
        .jwks()
        .map(|j| Entity(j).into_response())
        .unwrap_or_else(|p| p.response(&id))
}
pub async fn exchange(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    req: Request,
) -> Response {
    let result = match Input::parse(&req) {
        Ok(input) => input.exchange(&app).await,
        Err(p) => Err(p),
    };
    result
        .map(|v| Entity(v).into_response())
        .unwrap_or_else(|p| p.response(&id))
}
struct Input {
    client: String,
    hash: String,
    audience: String,
    scope: Option<String>,
}
impl Input {
    fn parse(req: &Request) -> Result<Self, Problem> {
        let obj = input::object(req)?;
        let mut errors = Vec::new();
        if obj.get("grant_type").and_then(Value::as_str) != Some("client_credentials") {
            errors.push(issue(
                "grant_type",
                r#"Invalid input: expected "client_credentials""#,
            ));
        }
        let string = |key: &str, errors: &mut Vec<Value>| {
            let v = obj.get(key);
            let s = v.and_then(Value::as_str);
            if s.is_none() {
                errors.push(issue(
                    key,
                    &format!("Invalid input: expected string, received {}", type_name(v)),
                ));
            }
            s
        };
        let client = string("client_id", &mut errors);
        if client.is_some_and(|s| {
            !s.strip_prefix("svc_").is_some_and(|s| {
                (16..=64).contains(&s.len())
                    && s.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
            })
        }) {
            errors.push(issue(
                "client_id",
                "Invalid string: must match pattern /^svc_[A-Za-z0-9_-]{16,64}$/",
            ));
        }
        let secret = string("client_secret", &mut errors);
        if let Some(s) = secret {
            match s.chars().count() {
                0..20 => errors.push(issue(
                    "client_secret",
                    "Too small: expected string to have >=20 characters",
                )),
                201.. => errors.push(issue(
                    "client_secret",
                    "Too big: expected string to have <=200 characters",
                )),
                _ => {}
            }
        }
        let audience = string("audience", &mut errors);
        if audience.is_some_and(|s| {
            !s.split_once(':').is_some_and(|(prefix, id)| {
                matches!(prefix, "interface" | "builds")
                    && id.len() == 36
                    && id
                        .bytes()
                        .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f' | b'-'))
            })
        }) {
            errors.push(issue(
                "audience",
                "Invalid string: must match pattern /^(interface|builds):[0-9a-f-]{36}$/",
            ));
        }
        let scope = if obj.contains_key("scope") {
            string("scope", &mut errors)
        } else {
            None
        };
        if scope.is_some_and(|s| s.chars().count() > 4000) {
            errors.push(issue(
                "scope",
                "Too big: expected string to have <=4000 characters",
            ));
        }
        input::check_keys(
            obj,
            &[
                "grant_type",
                "client_id",
                "client_secret",
                "audience",
                "scope",
            ],
            &mut errors,
        );
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        Ok(Self {
            client: client.ok_or(Problem::Internal)?.into(),
            hash: sha256(secret.ok_or(Problem::Internal)?),
            audience: audience.ok_or(Problem::Internal)?.into(),
            scope: scope.filter(|s| !s.is_empty()).map(String::from),
        })
    }
    async fn exchange(&self, app: &App) -> Result<Value, Problem> {
        if let Some(application) = self.audience.strip_prefix("builds:") {
            let row=sqlx::query("SELECT tenant_id::text,application_id::text,credential_id::text,environment FROM auth.service_credential($1,$2)")
                .bind(&self.client).bind(&self.hash).fetch_optional(&app.db).await?;
            let invalid = || {
                Problem::UnauthorizedDetail(
                    "Invalid client credentials, or the audience is not the credential's own application.",
                )
            };
            let row = row.ok_or_else(invalid)?;
            if row.try_get::<&str, _>("application_id")? != application {
                return Err(invalid());
            }
            let allowed = ["builds.write", "deployments.report"];
            let requested: Vec<_> = self
                .scope
                .as_deref()
                .map(|s| s.split(' ').filter(|s| !s.is_empty()).collect())
                .unwrap_or_else(|| allowed.to_vec());
            if requested.is_empty() || requested.iter().any(|s| !allowed.contains(s)) {
                return Err(Problem::ForbiddenDetail(
                    "A build token carries only these scopes: builds.write deployments.report.",
                ));
            }
            let scopes = allowed
                .into_iter()
                .filter(|s| requested.contains(s))
                .collect::<Vec<_>>()
                .join(" ");
            let claims = json!({"scope":scopes,"env":row.try_get::<&str,_>("environment")?,"tenant":row.try_get::<&str,_>("tenant_id")?,"cid":row.try_get::<&str,_>("credential_id")?});
            return app
                .service_signing
                .token(claims, application, &self.audience);
        }
        let rows=sqlx::query("SELECT tenant_id::text,application_id::text,environment,grant_id::text,operations FROM auth.service_grants($1,$2) WHERE interface_id::text=$3")
            .bind(&self.client).bind(&self.hash).bind(self.audience.strip_prefix("interface:").ok_or(Problem::Internal)?).fetch_all(&app.db).await?;
        let first = rows.first().ok_or(Problem::UnauthorizedDetail(
            "Invalid client credentials or no active grant for this audience.",
        ))?;
        let mut operations = Vec::new();
        let mut grants = Vec::new();
        for row in &rows {
            grants.push(row.try_get::<&str, _>("grant_id")?);
            for op in row.try_get::<Vec<String>, _>("operations")? {
                if !operations.contains(&op) {
                    operations.push(op);
                }
            }
        }
        let requested = self
            .scope
            .as_ref()
            .map(|s| {
                s.split(' ')
                    .map(|s| s.replacen('+', " ", 1))
                    .filter(|s| operations.contains(s))
                    .collect()
            })
            .unwrap_or(operations);
        if requested.is_empty() {
            return Err(Problem::ForbiddenDetail(
                "None of the requested operations are granted.",
            ));
        }
        let scopes = requested
            .into_iter()
            .map(|s| s.replacen(' ', "+", 1))
            .collect::<Vec<_>>()
            .join(" ");
        let claims = json!({"scope":scopes,"env":first.try_get::<&str,_>("environment")?,"tenant":first.try_get::<&str,_>("tenant_id")?,"grants":grants});
        app.service_signing
            .token(claims, first.try_get("application_id")?, &self.audience)
    }
}
