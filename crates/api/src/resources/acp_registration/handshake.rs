//! `POST /v1/acp-registrations/{registration_id}/handshake-attempts` (owner/admin, optional
//! `Idempotency-Key`): one handshake attempt (a test, or a retest after repair) of the current
//! revision. The body names the revision and the resolved executable digest the person reviewed
//! (null when nothing is resolved); another current revision or resolution answers 412 and
//! records nothing, a revoked registration 409. The attempt is decided on the checks and recorded
//! as `refused`: a live handshake executes the agent and waits for the queue 2a/2b proofs, so
//! nothing is started, dispatched, reserved or charged.
use super::{
    ADAPTER, ADAPTER_VERSION, Installation, PROTOCOL_VERSION, TRANSPORT, checks, read, refs_drift,
    refusal, register::REVOKED, resolution,
};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    resources::{change, input, scope, uuid_param},
    tenants::issue,
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::Row;

fn valid_sha(v: &str) -> bool {
    v.strip_prefix("sha256:").is_some_and(|h| {
        h.len() == 64
            && h.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

pub(super) async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(registration): Path<String>,
    req: Request,
) -> Response {
    record(&app, &id, &registration, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}

async fn record(
    app: &App,
    id: &RequestId,
    registration: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "policy.manage").await?;
    let registration = uuid_param("registrationId", registration)?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    input::check_keys(obj, &["revision", "executableSha256"], &mut errors);
    let revision = input::positive_integer(obj.get("revision"), "revision", &mut errors);
    let reviewed_sha = match obj.get("executableSha256") {
        Some(Value::Null) => None,
        Some(Value::String(s)) if valid_sha(s) => Some(s.clone()),
        _ => {
            errors.push(issue(
                "executableSha256",
                "must be the reviewed sha256: digest, or null when nothing is resolved",
            ));
            None
        }
    };
    let Some(revision) = revision.filter(|_| errors.is_empty()) else {
        return Err(input::invalid(errors));
    };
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
    // Hold the registration against a concurrent repair or revocation until this commits.
    let row = sqlx::query(
        "SELECT g.company_id::text AS company, g.pool_id::text AS pool,
                g.installation_id::text AS installation, g.revision
           FROM acp_registrations g WHERE g.id=$1::text::uuid FOR SHARE",
    )
    .bind(&registration)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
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
    let current: i32 = row.try_get("revision")?;
    let company: String = row.try_get("company")?;
    let pool: String = row.try_get("pool")?;
    let installation: String = row.try_get("installation")?;
    if i64::from(current) != revision {
        return Err(Problem::PreconditionFailed(
            "Another revision of this registration is current (it was repaired after you reviewed it). Reload and review the current revision; nothing was recorded.",
            Some(current),
        ));
    }
    let (resolved, _) = resolution(&mut ctx.tx, &registration, current).await?;
    if resolved.sha() != reviewed_sha.as_deref() {
        return Err(Problem::PreconditionFailed(
            "The installation's resolution of the executable changed since you reviewed it (another digest, a missing file, or an expired resolution). Reload and review it again; nothing was recorded.",
            Some(current),
        ));
    }
    let status = match &resolved {
        super::Resolved::Status(s, _) => Some(s.clone()),
        super::Resolved::None => None,
    };
    let view = read::one(&mut ctx.tx, &registration).await?;
    let invocation = view["current"]["invocationDigest"]
        .as_str()
        .ok_or(Problem::Internal)?
        .to_owned();
    let inst = Installation::load(&mut ctx.tx, &pool, &installation).await?;
    let drift = refs_drift(&mut ctx.tx, &view["current"]["credentialReferences"]).await?;
    let checks = checks(
        inst.pool_active,
        inst.installation_active,
        inst.online,
        &resolved,
        drift.as_deref(),
    );
    let (code, reason) = refusal(&checks);
    let row = sqlx::query(concat!(
        "INSERT INTO acp_handshake_attempts
           (tenant_id, company_id, pool_id, installation_id, registration_id, revision,
            invocation_digest, executable_sha256, resolution_status, adapter, adapter_version,
            protocol_version, transport, outcome, code, reason, checks, requested_by, request_id, created_at)
         VALUES (auth.current_tenant_id(), $1::text::uuid, $2::text::uuid, $3::text::uuid,
                 $4::text::uuid, $5, $6, $7, $8, $9, $10, $11, $12, 'refused', $13, $14,
                 $15::text::jsonb, $16::text::uuid, $17::text::uuid, clock_timestamp())
         RETURNING ",
        read::attempt_columns!()
    ))
    .bind(&company)
    .bind(&pool)
    .bind(&installation)
    .bind(&registration)
    .bind(current)
    .bind(&invocation)
    .bind(reviewed_sha.as_deref())
    .bind(status.as_deref())
    .bind(ADAPTER)
    .bind(ADAPTER_VERSION)
    .bind(PROTOCOL_VERSION)
    .bind(TRANSPORT)
    .bind(code)
    .bind(&reason)
    .bind(Value::Array(checks).to_string())
    .bind(&ctx.user)
    .bind(&id.0)
    .fetch_one(&mut *ctx.tx)
    .await?;
    let attempt = read::attempt_json(&row)?;
    let attempt_id = attempt["id"].as_str().unwrap_or_default().to_owned();
    change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &attempt_id,
        kind: "acp_handshake_attempt",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "acp.handshake.attempt",
        "AcpHandshakeRefused",
        json!({"registrationId":registration,"revision":current,
            "executableSha256":reviewed_sha,"code":code}),
        json!({"attemptId":attempt_id,"registrationId":registration,"outcome":"refused",
            "code":code}),
    )
    .await?;
    idem.store_status(&mut ctx.tx, StatusCode::CREATED, &attempt)
        .await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(attempt)).into_response())
}
