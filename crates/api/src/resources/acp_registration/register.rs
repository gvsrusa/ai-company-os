//! Registration of a custom ACP agent (owner/admin, `policy.manage`):
//! - `POST …/acp-registrations/preview`: the reviewed invocation (digests, pinned credential
//!   references) and, for a repair, what changes against the current revision. Records nothing.
//! - `POST …/acp-registrations` (optional `Idempotency-Key`): revision 1.
//! - `POST /v1/acp-registrations/{id}/revisions`: a repair, checked against `expectedRevision`
//!   (412 when another revision is current, 409 when revoked). The new revision is unchecked
//!   until retested; earlier attempts and certifications stay as receipts of their revision.
//!
//! Registration is structured data only (path, argument vector, transport, references); nothing
//! is executed or resolved here. The installation resolves the executable separately.
use super::{TRANSPORT, changes, read, reviewed};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    resources::{Tx, change, input, scope, uuid_param},
    tenants::issue,
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::{Map, Value, json};
use sqlx::Row;

const INVOCATION_KEYS: [&str; 4] = [
    "executablePath",
    "arguments",
    "transport",
    "credentialReferences",
];

pub(super) struct Invocation {
    path: String,
    arguments: Vec<String>,
    /// `(env, secret name)`.
    refs: Vec<(String, String)>,
}

fn no_control(s: &str) -> bool {
    !s.chars().any(char::is_control)
}

fn valid_path(p: &str) -> bool {
    p.starts_with('/')
        && (2..=1024).contains(&p.chars().count())
        && no_control(p)
        && !p.ends_with('/')
        && !p.contains("//")
        && !p.split('/').any(|seg| seg == "." || seg == "..")
}

fn valid_env(s: &str) -> bool {
    (1..=64).contains(&s.len())
        && s.as_bytes()[0].is_ascii_uppercase()
        && s.bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
        && s != "PATH"
        && s != "HOME"
        && !["LD_", "DYLD_", "AICOS_"].iter().any(|p| s.starts_with(p))
}

fn valid_secret_name(s: &str) -> bool {
    (3..=64).contains(&s.len())
        && s.as_bytes()[0].is_ascii_uppercase()
        && s.bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
}

/// The invocation fields, strictly (`AcpRegistrationCreate` / `Repair` / `PreviewRequest`).
pub(super) fn invocation(o: &Map<String, Value>, errors: &mut Vec<Value>) -> Option<Invocation> {
    let path = o.get("executablePath").and_then(Value::as_str);
    if !path.is_some_and(valid_path) {
        errors.push(issue(
            "executablePath",
            "must be a normalized absolute path (no . or .. segments, no trailing slash)",
        ));
    }
    let mut arguments = Vec::new();
    match o.get("arguments").and_then(Value::as_array) {
        Some(a) if a.len() <= 32 => {
            for (i, v) in a.iter().enumerate() {
                match v.as_str() {
                    Some(s) if (1..=512).contains(&s.chars().count()) && no_control(s) => {
                        arguments.push(s.to_owned());
                    }
                    _ => errors.push(issue(
                        &format!("arguments.{i}"),
                        "each argument is 1..512 characters without control characters",
                    )),
                }
            }
        }
        _ => errors.push(issue(
            "arguments",
            "expected an array of at most 32 arguments",
        )),
    }
    if o.get("transport").and_then(Value::as_str) != Some(TRANSPORT) {
        errors.push(issue(
            "transport",
            "Invalid option: expected \"stdio\" (the only supported ACP transport)",
        ));
    }
    let mut refs: Vec<(String, String)> = Vec::new();
    match o.get("credentialReferences").and_then(Value::as_array) {
        Some(a) if a.len() <= 8 => {
            for (i, v) in a.iter().enumerate() {
                let Some(r) = v.as_object() else {
                    errors.push(issue(&format!("credentialReferences.{i}"), "expected object"));
                    continue;
                };
                let mut inner = Vec::new();
                input::check_keys(r, &["env", "secret"], &mut inner);
                errors.extend(inner.into_iter().map(|_| {
                    issue(
                        &format!("credentialReferences.{i}"),
                        "only env and secret are accepted",
                    )
                }));
                let env = r.get("env").and_then(Value::as_str);
                let secret = r.get("secret").and_then(Value::as_str);
                if !env.is_some_and(valid_env) {
                    errors.push(issue(
                        &format!("credentialReferences.{i}.env"),
                        "must be an upper-case environment name that is not reserved",
                    ));
                }
                if !secret.is_some_and(valid_secret_name) {
                    errors.push(issue(
                        &format!("credentialReferences.{i}.secret"),
                        "must be a secret name",
                    ));
                }
                if let (Some(e), Some(s)) = (env, secret) {
                    if refs.iter().any(|(x, _)| x == e) {
                        errors.push(issue(
                            "credentialReferences",
                            "environment names must be distinct",
                        ));
                    }
                    refs.push((e.to_owned(), s.to_owned()));
                }
            }
        }
        _ => errors.push(issue(
            "credentialReferences",
            "expected an array of at most 8 references",
        )),
    }
    path.filter(|p| valid_path(p)).map(|p| Invocation {
        path: p.to_owned(),
        arguments,
        refs,
    })
}

/// Pins each reference to the company's active secret of that name, at its current version.
async fn pin(tx: &mut Tx, company: &str, inv: &Invocation) -> Result<Vec<Value>, Problem> {
    let mut out = Vec::new();
    let mut errors = Vec::new();
    for (i, (env, name)) in inv.refs.iter().enumerate() {
        let row = sqlx::query(
            "SELECT id::text AS id, version FROM tenant_secrets
              WHERE company_id=$1::text::uuid AND name=$2 AND status='active'",
        )
        .bind(company)
        .bind(name)
        .fetch_optional(&mut **tx)
        .await?;
        match row {
            Some(r) => out.push(json!({"env": env, "secretId": r.try_get::<&str, _>("id")?,
                "secretName": name, "version": r.try_get::<i32, _>("version")?})),
            None => errors.push(issue(
                &format!("credentialReferences.{i}.secret"),
                "no active secret of this name in the installation's company",
            )),
        }
    }
    if errors.is_empty() {
        Ok(out)
    } else {
        Err(input::invalid(errors))
    }
}

fn reviewed_of(inv: &Invocation, pinned: &[Value]) -> Value {
    reviewed(&inv.path, &inv.arguments, TRANSPORT, pinned)
}

/// The company of a visible installation of the pool (404 otherwise).
async fn installation_company(
    tx: &mut Tx,
    pool: &str,
    installation: &str,
) -> Result<String, Problem> {
    sqlx::query_scalar(
        "SELECT company_id::text FROM worker_installations
          WHERE pool_id=$1::text::uuid AND id=$2::text::uuid",
    )
    .bind(pool)
    .bind(installation)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(Problem::Missing)
}

pub(super) async fn preview(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((pool, installation)): Path<(String, String)>,
    req: Request,
) -> Response {
    let result = async move {
        let mut ctx = scope(&app, req.headers(), None, "policy.manage").await?;
        let pool = uuid_param("poolId", &pool)?;
        let installation = uuid_param("installationId", &installation)?;
        let obj = input::object(&req)?;
        let mut errors = Vec::new();
        let mut keys = INVOCATION_KEYS.to_vec();
        keys.push("registrationId");
        input::check_keys(obj, &keys, &mut errors);
        let registration = match obj.get("registrationId") {
            Some(Value::Null) => None,
            Some(Value::String(s)) => match uuid_param("registrationId", s) {
                Ok(u) => Some(u),
                Err(_) => {
                    errors.push(issue("registrationId", "must be a UUID or null"));
                    None
                }
            },
            _ => {
                errors.push(issue("registrationId", "must be a UUID or null"));
                None
            }
        };
        let inv = invocation(obj, &mut errors);
        let Some(inv) = inv.filter(|_| errors.is_empty()) else {
            return Err(input::invalid(errors));
        };
        let company = installation_company(&mut ctx.tx, &pool, &installation).await?;
        let pinned = pin(&mut ctx.tx, &company, &inv).await?;
        let next = reviewed_of(&inv, &pinned);
        let (based_on, diff) = match registration {
            Some(r) => {
                let current = sqlx::query_scalar::<_, String>(
                    "SELECT g.id::text FROM acp_registrations g
                      WHERE g.id=$1::text::uuid AND g.pool_id=$2::text::uuid
                        AND g.installation_id=$3::text::uuid",
                )
                .bind(&r)
                .bind(&pool)
                .bind(&installation)
                .fetch_optional(&mut *ctx.tx)
                .await?
                .ok_or(Problem::Missing)?;
                let view = read::one(&mut ctx.tx, &current).await?;
                (view["revision"].clone(), changes(&view["current"], &next))
            }
            None => (Value::Null, Vec::new()),
        };
        ctx.tx.commit().await?;
        Ok(Entity(json!({"reviewed": next, "basedOnRevision": based_on, "changes": diff}))
            .into_response())
    }
    .await;
    result.unwrap_or_else(|p: Problem| p.response(&id))
}

pub(super) async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((pool, installation)): Path<(String, String)>,
    req: Request,
) -> Response {
    create_inner(&app, &id, &pool, &installation, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}

async fn create_inner(
    app: &App,
    id: &RequestId,
    pool: &str,
    installation: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "policy.manage").await?;
    let pool = uuid_param("poolId", pool)?;
    let installation = uuid_param("installationId", installation)?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let mut keys = INVOCATION_KEYS.to_vec();
    keys.push("name");
    input::check_keys(obj, &keys, &mut errors);
    let name = input::text(obj.get("name"), "name", 1, 80, &mut errors).map(str::to_owned);
    if name.as_deref().is_some_and(|n| !no_control(n)) {
        errors.push(issue("name", "no control characters"));
    }
    let inv = invocation(obj, &mut errors);
    let (Some(inv), Some(name)) = (inv, name) else {
        return Err(input::invalid(errors));
    };
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let path = req.uri().path().to_owned();
    let idem = crate::idempotency::PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        &path,
        &Value::Object(obj.clone()),
    )?;
    if let Some((code, replay)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return Ok((code, Entity(replay)).into_response());
    }
    let company = installation_company(&mut ctx.tx, &pool, &installation).await?;
    let pinned = pin(&mut ctx.tx, &company, &inv).await?;
    let rev = reviewed_of(&inv, &pinned);
    let registration: String = sqlx::query_scalar(
        "INSERT INTO acp_registrations (tenant_id, company_id, pool_id, installation_id, name, created_by)
         VALUES (auth.current_tenant_id(), $1::text::uuid, $2::text::uuid, $3::text::uuid, $4, $5::text::uuid)
         RETURNING id::text",
    )
    .bind(&company)
    .bind(&pool)
    .bind(&installation)
    .bind(&name)
    .bind(&ctx.user)
    .fetch_one(&mut *ctx.tx)
    .await?;
    insert_revision(&mut ctx.tx, &company, &registration, 1, &rev, &ctx.user, id).await?;
    change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &registration,
        kind: "acp_registration",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "acp.registration.create",
        "AcpRegistrationCreated",
        json!({"installationId":installation,"name":name,
            "invocationDigest":rev["invocationDigest"]}),
        json!({"registrationId":registration,"poolId":pool,"installationId":installation,
            "revision":1}),
    )
    .await?;
    let body = read::one(&mut ctx.tx, &registration).await?;
    idem.store_status(&mut ctx.tx, StatusCode::CREATED, &body)
        .await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(body)).into_response())
}

async fn insert_revision(
    tx: &mut Tx,
    company: &str,
    registration: &str,
    revision: i32,
    rev: &Value,
    user: &str,
    id: &RequestId,
) -> Result<(), Problem> {
    sqlx::query(
        "INSERT INTO acp_registration_revisions
           (tenant_id, company_id, registration_id, revision, executable_path, arguments,
            arguments_digest, transport, adapter, adapter_version, protocol_version,
            credential_refs, invocation_digest, created_by, request_id)
         VALUES (auth.current_tenant_id(), $1::text::uuid, $2::text::uuid, $3, $4, $5::text::jsonb,
                 $6, $7, $8, $9, $10, $11::text::jsonb, $12, $13::text::uuid, $14::text::uuid)",
    )
    .bind(company)
    .bind(registration)
    .bind(revision)
    .bind(rev["executablePath"].as_str())
    .bind(rev["arguments"].to_string())
    .bind(rev["argumentsDigest"].as_str())
    .bind(rev["transport"].as_str())
    .bind(rev["adapter"].as_str())
    .bind(rev["adapterVersion"].as_str())
    .bind(rev["protocolVersion"].as_str())
    .bind(rev["credentialReferences"].to_string())
    .bind(rev["invocationDigest"].as_str())
    .bind(user)
    .bind(&id.0)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub(super) const REVOKED: &str = "This ACP registration is revoked; nothing changed. Register the agent again to use it.";

pub(super) async fn repair(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(registration): Path<String>,
    req: Request,
) -> Response {
    repair_inner(&app, &id, &registration, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}

async fn repair_inner(
    app: &App,
    id: &RequestId,
    registration: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "policy.manage").await?;
    let registration = uuid_param("registrationId", registration)?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let mut keys = INVOCATION_KEYS.to_vec();
    keys.push("expectedRevision");
    input::check_keys(obj, &keys, &mut errors);
    let expected = input::positive_integer(obj.get("expectedRevision"), "expectedRevision", &mut errors);
    let inv = invocation(obj, &mut errors);
    let (Some(inv), Some(expected)) = (inv, expected) else {
        return Err(input::invalid(errors));
    };
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    // Hold the registration against a concurrent repair, attempt or revocation.
    let row = sqlx::query(
        "SELECT g.company_id::text AS company, g.revision
           FROM acp_registrations g WHERE g.id=$1::text::uuid FOR UPDATE",
    )
    .bind(&registration)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    let company: String = row.try_get("company")?;
    let current: i32 = row.try_get("revision")?;
    // A separate statement after the lock: it sees a revocation committed while we waited.
    let revoked: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM acp_registration_revocations WHERE registration_id=$1::text::uuid)",
    )
    .bind(&registration)
    .fetch_one(&mut *ctx.tx)
    .await?;
    if revoked {
        return Err(Problem::CodedConflict(
            "acp_registration_revoked",
            REVOKED.into(),
            None,
        ));
    }
    if i64::from(current) != expected {
        return Err(Problem::PreconditionFailed(
            "Another revision of this registration is current (someone repaired it after you reviewed it). Reload, review the current revision and repair again; nothing changed.",
            Some(current),
        ));
    }
    let pinned = pin(&mut ctx.tx, &company, &inv).await?;
    let next = reviewed_of(&inv, &pinned);
    let before = read::one(&mut ctx.tx, &registration).await?;
    if before["current"]["invocationDigest"] == next["invocationDigest"] {
        return Err(input::invalid(vec![issue(
            "(body)",
            "Nothing to repair: the invocation is identical to the current revision (including the pinned secret versions)",
        )]));
    }
    let revision = current + 1;
    sqlx::query(
        "UPDATE acp_registrations SET revision=$2, updated_at=now() WHERE id=$1::text::uuid",
    )
    .bind(&registration)
    .bind(revision)
    .execute(&mut *ctx.tx)
    .await?;
    insert_revision(&mut ctx.tx, &company, &registration, revision, &next, &ctx.user, id).await?;
    let diff = changes(&before["current"], &next);
    change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &registration,
        kind: "acp_registration",
        version: revision,
    }
    .record(
        &mut ctx.tx,
        "acp.registration.repair",
        "AcpRegistrationRepaired",
        json!({"expectedRevision":expected,"changes":diff,
            "invocationDigest":next["invocationDigest"]}),
        json!({"registrationId":registration,"revision":revision}),
    )
    .await?;
    let body = read::one(&mut ctx.tx, &registration).await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(body)).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ok() -> Value {
        json!({"executablePath":"/opt/agents/acme-acp","arguments":["--acp"],"transport":"stdio",
            "credentialReferences":[{"env":"ACME_API_KEY","secret":"ACME_KEY"}]})
    }

    #[test]
    fn the_invocation_is_strict_structured_data() {
        let mut e = Vec::new();
        assert!(invocation(ok().as_object().unwrap(), &mut e).is_some());
        assert!(e.is_empty(), "{e:?}");
        for (k, v) in [
            ("executablePath", json!("relative/agent")),
            ("executablePath", json!("/opt/../bin/sh")),
            ("executablePath", json!("/opt/agent/")),
            ("arguments", json!("--acp --yolo")),
            ("arguments", json!([""])),
            ("arguments", json!(["a\u{0}b"])),
            ("transport", json!("websocket")),
            ("transport", json!("tcp")),
            ("credentialReferences", json!([{"env":"PATH","secret":"ACME_KEY"}])),
            ("credentialReferences", json!([{"env":"LD_PRELOAD","secret":"ACME_KEY"}])),
            ("credentialReferences", json!([{"env":"A","secret":"ACME_KEY","value":"x"}])),
            ("credentialReferences", json!([{"env":"A","secret":"K1X"},{"env":"A","secret":"K2X"}])),
        ] {
            let mut body = ok();
            body[k] = v.clone();
            let mut e = Vec::new();
            let _ = invocation(body.as_object().unwrap(), &mut e);
            assert!(!e.is_empty(), "{k}={v}");
        }
    }
}
