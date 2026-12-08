//! Company routes for the six adapters (Cowork 21).
//!
//! - `GET …/channels/{provider}` (any member): the account as every member may see it
//!   (credential references and the ingress path only for owners and admins), one qualification
//!   record per operation, whether a stand-in adapter is reachable, and the caller's open
//!   pairing challenge.
//! - `PUT` (owners and admins): set the account's credential references (`expectedVersion` 0
//!   creates). New references leave it unverified until a credential check passes.
//! - `POST …/tests` (owners and admins): run one operation's check. Only `credential_check` has a
//!   path that needs no binding; it reaches only a loopback stand-in, so its observation can never
//!   qualify the operation.
//! - `POST …/challenges` (owners, admins, members): a one-use pairing code for a verified account.
//!
//! Personal WeChat is readable (all records `blocked`) and refuses every write.
use super::{
    ADAPTER_BUILD, Creds, Identity, Operation, Provider, Sent, adapter, identity, pairing,
    qualification_records,
};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    resources::{
        TenantScope,
        channels::bindings::{Filter, bindings_where, coded, manager, random_token},
        ensure_company, input, scope, secrets, uuid_param, valid_dto_uuid,
    },
    tenants::issue,
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::{Map, Value, json};
use sqlx::Row;

/// Minutes a pairing challenge stays open.
const CHALLENGE_MINUTES: i32 = 10;
/// Commands a binding may allow (as for Telegram).
const COMMANDS: [&str; 3] = ["status", "draft", "file"];

fn provider_of(s: &str) -> Result<Provider, Problem> {
    Provider::parse(s).ok_or(Problem::Missing)
}

fn writable(p: Provider) -> Result<(), Problem> {
    if p == Provider::Wechat {
        return Err(coded(
            "channel_provider_not_permitted",
            "Personal WeChat has no permitted integration, so it cannot be configured, tested or bound.",
        ));
    }
    Ok(())
}

fn sha256_hex(s: &str) -> String {
    hex::encode(ring::digest::digest(&ring::digest::SHA256, s.as_bytes()))
}

pub(super) async fn overview(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((company, provider)): Path<(String, String)>,
    req: Request,
) -> Response {
    async move {
        let mut ctx = scope(&app, req.headers(), None, "company.read").await?;
        let company = uuid_param("companyId", &company)?;
        let provider = provider_of(&provider)?;
        ensure_company(&mut ctx.tx, &company).await?;
        let dto = view(&app, &mut ctx, &company, provider).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(dto).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

async fn view(
    app: &App,
    ctx: &mut TenantScope,
    company: &str,
    provider: Provider,
) -> Result<Value, Problem> {
    let managing = manager(&ctx.role);
    let account = identity::account(&mut ctx.tx, company, provider, false).await?;
    // Cowork 21b: evidence is judged against the account as it is now.
    let qualification = qualification_records(
        provider,
        account
            .as_ref()
            .map(|a| super::qualification::Facts {
                verified: a.status == "verified",
                external: a.external.as_deref(),
                refs: &a.refs,
            })
            .as_ref(),
    );
    let account = account.map(|a| {
        let credentials: Map<String, Value> = provider
            .roles()
            .iter()
            .enumerate()
            .map(|(i, r)| {
                let shown = if managing {
                    a.refs.get(i).map_or(Value::Null, |s| json!(s))
                } else {
                    Value::Null
                };
                (r.key().to_owned(), shown)
            })
            .collect();
        json!({
            "id": a.id,
            "status": a.status,
            "externalAccountId": a.external,
            "displayName": a.display,
            "version": a.version,
            "updatedAt": a.updated_at,
            "credentials": if managing { Value::Object(credentials) } else { Value::Null },
            "ingressPath": if managing {
                json!(format!("/v1/channel-ingress/{}/{}", provider.as_str(), a.id))
            } else { Value::Null },
        })
    });
    let challenge = sqlx::query(
        r#"SELECT id::text, project_id::text, commands, state, claimed_at IS NOT NULL AS claimed,
                  to_char(expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS expires_at
             FROM channel_binding_challenges
            WHERE company_id=$1::text::uuid AND provider=$2 AND user_id=auth.current_user_id()
              AND state IN ('pending','claimed') AND expires_at > now()
            ORDER BY created_at DESC LIMIT 1"#,
    )
    .bind(company)
    .bind(provider.as_str())
    .fetch_optional(&mut *ctx.tx)
    .await?
    .map(|r| -> Result<Value, Problem> {
        Ok(json!({
            "id": r.try_get::<&str,_>("id")?,
            "projectId": r.try_get::<&str,_>("project_id")?,
            "commands": r.try_get::<Vec<String>,_>("commands")?,
            "state": r.try_get::<&str,_>("state")?,
            "expiresAt": r.try_get::<&str,_>("expires_at")?,
        }))
    })
    .transpose()?;
    let (pairings, bindings) = match &account {
        Some(a) => {
            let id = a["id"].as_str().ok_or(Problem::Internal)?;
            (
                pairing::pairings(&mut ctx.tx, &ctx.role, company, Some(id), None).await?,
                bindings_where(
                    &mut ctx.tx,
                    &ctx.role,
                    Filter {
                        company: Some(company),
                        account: Some(id),
                        ..Filter::default()
                    },
                )
                .await?,
            )
        }
        None => (Vec::new(), Vec::new()),
    };
    Ok(json!({
        "companyId": company,
        "provider": provider.as_str(),
        "credentialRoles": provider.roles().iter().map(|r| r.key()).collect::<Vec<_>>(),
        "account": account,
        "qualification": qualification,
        "adapter": {
            "build": ADAPTER_BUILD,
            "standInAvailable": adapter(app, provider).is_some(),
            "liveEnabled": false,
            "ingressAvailable": app.loopback_integrations && provider != Provider::Wechat,
        },
        "challenge": challenge,
        "pairings": pairings,
        "bindings": bindings,
        "viewer": {
            "canConfigure": aicos_authz::can(&ctx.role, "integration.manage") && provider != Provider::Wechat,
            "canPair": aicos_authz::can(&ctx.role, "task.write") && provider != Provider::Wechat,
        },
    }))
}

fn reference(v: Option<&Value>, k: &str, errors: &mut Vec<Value>) -> String {
    match v.and_then(Value::as_str) {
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
                &format!("credentials.{k}"),
                "Expected a secret reference (vault:NAME or env:NAME)",
            ));
            String::new()
        }
    }
}

pub(super) async fn configure(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((company, provider)): Path<(String, String)>,
    req: Request,
) -> Response {
    configure_inner(&app, company, provider, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn configure_inner(
    app: &App,
    company: String,
    provider: String,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "integration.manage").await?;
    let company = uuid_param("companyId", &company)?;
    let provider = provider_of(&provider)?;
    writable(provider)?;
    let body = input::object(&req)?;
    let mut errors = Vec::new();
    let creds = body.get("credentials").and_then(Value::as_object);
    if creds.is_none() {
        errors.push(issue(
            "credentials",
            "Expected an object of secret references",
        ));
    }
    let empty = Map::new();
    let creds = creds.unwrap_or(&empty);
    let keys: Vec<&str> = provider.roles().iter().map(|r| r.key()).collect();
    let refs: Vec<String> = keys
        .iter()
        .map(|k| reference(creds.get(*k), k, &mut errors))
        .collect();
    for k in creds.keys() {
        if !keys.contains(&k.as_str()) {
            errors.push(issue(
                &format!("credentials.{k}"),
                "Unrecognized key for this provider",
            ));
        }
    }
    let mut distinct = refs.clone();
    distinct.sort_unstable();
    distinct.dedup();
    if errors.is_empty() && distinct.len() != refs.len() {
        errors.push(issue(
            "credentials",
            "Each credential needs its own reference",
        ));
    }
    let expected = body
        .get("expectedVersion")
        .and_then(Value::as_i64)
        .filter(|n| (0..=i64::from(i32::MAX)).contains(n));
    if expected.is_none() {
        errors.push(issue(
            "expectedVersion",
            "Expected the account's current version (0 to create)",
        ));
    }
    input::check_keys(body, &["credentials", "expectedVersion"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    ensure_company(&mut ctx.tx, &company).await?;
    let named: Vec<(&str, Option<&str>)> = keys
        .iter()
        .zip(&refs)
        .map(|(k, r)| (*k, Some(r.as_str())))
        .collect();
    secrets::assert_references(app, &mut ctx.tx, &ctx.tenant, &company, &named).await?;
    let current = identity::account(&mut ctx.tx, &company, provider, true).await?;
    let version = current.as_ref().map(|a| a.version);
    if version.unwrap_or(0) != expected.unwrap_or_default() as i32 {
        return Err(Problem::PreconditionFailed(
            "The channel account changed since you opened it.",
            version,
        ));
    }
    identity::save_refs(
        &mut ctx.tx,
        &ctx.tenant,
        &company,
        provider,
        current.as_ref(),
        &refs,
    )
    .await?;
    let dto = view(app, &mut ctx, &company, provider).await?;
    ctx.tx.commit().await?;
    Ok(Entity(dto).into_response())
}

/// Resolve an account's credential references into values for one call.
pub(in crate::resources::channels) async fn resolve(
    app: &App,
    ctx: &mut TenantScope,
    company: &str,
    provider: Provider,
    refs: &[String],
) -> Result<Option<Creds>, Problem> {
    let mut creds = Creds::default();
    for (role, reference) in provider.roles().iter().zip(refs) {
        match secrets::credential(app, ctx, company, Some(reference), "a channel adapter").await {
            Ok(Some(v)) => creds = creds.with(*role, &v),
            Ok(None) | Err(Problem::LifecycleConflict(_) | Problem::NotReadyDetail(_)) => {
                return Ok(None);
            }
            Err(e) => return Err(e),
        }
    }
    Ok(Some(creds))
}

pub(super) async fn test(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((company, provider)): Path<(String, String)>,
    req: Request,
) -> Response {
    test_inner(&app, company, provider, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn test_inner(
    app: &App,
    company: String,
    provider: String,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "integration.manage").await?;
    let company = uuid_param("companyId", &company)?;
    let provider = provider_of(&provider)?;
    writable(provider)?;
    let body = input::object(&req)?;
    let mut errors = Vec::new();
    let operation = body
        .get("operation")
        .and_then(Value::as_str)
        .and_then(Operation::parse);
    if operation.is_none() {
        errors.push(issue("operation", "Expected a channel operation"));
    }
    let binding = match (operation, body.get("bindingId")) {
        (Some(Operation::TextDelivery), Some(Value::String(s))) if valid_dto_uuid(s) => {
            Some(s.to_ascii_lowercase())
        }
        (Some(Operation::TextDelivery), _) => {
            errors.push(issue("bindingId", "Invalid UUID"));
            None
        }
        (_, Some(_)) => {
            errors.push(issue(
                "bindingId",
                "Only a text delivery test names a binding",
            ));
            None
        }
        _ => None,
    };
    // Cowork 21b: optional preconditions, so a test runs only against what the caller reviewed.
    let positive = |v: &Value| {
        v.as_i64()
            .filter(|n| (1..=i64::from(i32::MAX)).contains(n))
            .map(|n| n as i32)
    };
    let expected_revision = match (operation, body.get("expectedRevision")) {
        (_, None) => None,
        (Some(Operation::TextDelivery), Some(v)) if positive(v).is_some() => positive(v),
        _ => {
            errors.push(issue(
                "expectedRevision",
                "Expected the binding's current revision (text delivery only)",
            ));
            None
        }
    };
    let expected_account = match body.get("expectedAccountVersion") {
        None => None,
        Some(v) if positive(v).is_some() => positive(v),
        Some(_) => {
            errors.push(issue(
                "expectedAccountVersion",
                "Expected the account's current version",
            ));
            None
        }
    };
    input::check_keys(
        body,
        &[
            "operation",
            "bindingId",
            "expectedRevision",
            "expectedAccountVersion",
        ],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let operation = operation.unwrap_or(Operation::CredentialCheck);
    if !matches!(
        operation,
        Operation::CredentialCheck | Operation::TextDelivery
    ) {
        return Err(coded(
            "channel_operation_unsupported",
            "Only the credential check and a text delivery to a bound conversation can be run from here at this build.",
        ));
    }
    ensure_company(&mut ctx.tx, &company).await?;
    let account = identity::account(&mut ctx.tx, &company, provider, true)
        .await?
        .ok_or(coded(
            "channel_account_unverified",
            "This provider has no account yet. An owner or admin saves its credential references first.",
        ))?;
    if expected_account.is_some_and(|v| v != account.version) {
        return Err(Problem::PreconditionFailed(
            "The channel account changed since you opened it.",
            Some(account.version),
        ));
    }
    let destination = match &binding {
        None => None,
        Some(b) => Some(
            identity::bound_conversation(&mut ctx.tx, &account.id, b)
                .await?
                .ok_or(Problem::MissingDetail(
                    "That is not an active binding of this provider account.",
                ))?,
        ),
    };
    // Cowork 21b: a binding whose person is no longer an active member is not a destination,
    // even for an owner's test (found by the qualification security suites).
    if let Some(b) = &binding {
        let person_active: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM channel_bindings b JOIN memberships m
                ON m.tenant_id=b.tenant_id AND m.user_id=b.user_id AND m.state='active'
              WHERE b.id=$1::text::uuid)",
        )
        .bind(b)
        .fetch_one(&mut *ctx.tx)
        .await?;
        if !person_active {
            return Err(Problem::MissingDetail(
                "That is not an active binding of this provider account.",
            ));
        }
    }
    if let (Some(b), Some(expected)) = (&binding, expected_revision) {
        let current: i32 =
            sqlx::query_scalar("SELECT revision FROM channel_bindings WHERE id=$1::text::uuid")
                .bind(b)
                .fetch_one(&mut *ctx.tx)
                .await?;
        if current != expected {
            return Err(Problem::PreconditionFailed(
                "The binding changed since you opened it.",
                Some(current),
            ));
        }
    }
    let mut retry_after = None;
    let mut observed = None;
    let mut message = None;
    let (outcome, reason) = match adapter(app, provider) {
        None => ("not_run", Some("adapter_not_qualified")),
        Some(a) => match resolve(app, &mut ctx, &company, provider, &account.refs).await? {
            None => ("not_run", Some("credential_unavailable")),
            Some(creds) => match &destination {
                None => match a.identity(&creds).await {
                    Identity::Account {
                        account: ext,
                        actor,
                        display,
                    } => {
                        observed = Some((ext, actor, display));
                        ("passed", None)
                    }
                    Identity::Rejected => ("rejected", Some("token_rejected")),
                    Identity::Unavailable => ("unavailable", Some("provider_unavailable")),
                },
                Some(conversation) => {
                    let sent = a
                        .send_text(
                            &creds,
                            conversation,
                            "Test message from AI Company OS: this conversation is bound to your account. No reply is needed.",
                        )
                        .await;
                    let (outcome, reason) = test_outcome(&sent);
                    if let super::Next::Backoff(s) = super::next_step(&sent) {
                        retry_after = Some(s);
                    }
                    if let Sent::Delivered(r) | Sent::Accepted(r) = sent {
                        message = Some(r);
                    }
                    (outcome, reason)
                }
            },
        },
    };
    if let Some((ext, _, display)) = &observed {
        // Bindings name conversations of one provider account: another never inherits them.
        if account.external.as_deref().is_some_and(|e| e != ext)
            && identity::has_active_bindings(&mut ctx.tx, &account.id).await?
        {
            return Err(coded(
                "channel_account_in_use",
                "These credentials belong to a different provider account, and conversations are still bound to the current one. Disconnect them first; nothing was changed.",
            ));
        }
        identity::mark_verified(&mut ctx.tx, &account.id, ext, display.as_deref()).await?;
    } else if outcome == "rejected" && destination.is_none() {
        identity::mark_unverified(&mut ctx.tx, &account.id).await?;
    }
    let now: String = sqlx::query_scalar(
        r#"SELECT to_char(now() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')"#,
    )
    .fetch_one(&mut *ctx.tx)
    .await?;
    let view = view(app, &mut ctx, &company, provider).await?;
    ctx.tx.commit().await?;
    let dto = json!({
        "provider": provider.as_str(),
        "operation": operation.as_str(),
        "bindingId": binding,
        "providerMessageRef": message,
        "outcome": outcome,
        "reason": reason,
        // Cowork 21b: how a delivery attempt ended, kept distinct (null for a credential check).
        "delivery": if destination.is_some() { delivery_class(outcome) } else { Value::Null },
        "retryAfterSeconds": retry_after,
        "observed": observed.map(|(account, actor, display)| json!({
            "externalAccountId": account, "actorId": actor, "displayName": display,
        })),
        // Only a loopback stand-in is ever reached: this observation cannot qualify anything.
        "evidenceScope": if outcome == "not_run" { "none" } else { "loopback_stand_in" },
        "qualifies": false,
        "adapterBuild": ADAPTER_BUILD,
        "observedAt": now,
        "overview": view,
    });
    Ok(Entity(dto).into_response())
}

/// A test send's outcome. Acceptance is not delivery, and an unknown outcome stays unknown.
fn test_outcome(sent: &Sent) -> (&'static str, Option<&'static str>) {
    match sent {
        Sent::Delivered(_) => ("passed", None),
        Sent::Accepted(_) => ("accepted", Some("delivery_unconfirmed")),
        Sent::RateLimited(_) => ("rate_limited", Some("provider_backoff")),
        Sent::Rejected(_, why) => ("rejected", Some(why)),
        Sent::Unreached => ("unavailable", Some("provider_unavailable")),
        Sent::Unknown(_) => ("unknown", Some("outcome_unknown")),
    }
}

/// Cowork 21b delivery evidence classes: confirmed, accepted but pending, definitive refusal,
/// bounded retry (nothing was accepted; retry no sooner than stated) and unknown (reconciled,
/// never resent automatically).
fn delivery_class(outcome: &str) -> Value {
    json!(match outcome {
        "passed" => "confirmed",
        "accepted" => "accepted_pending",
        "rejected" => "definitive_refusal",
        "rate_limited" | "unavailable" => "bounded_retry",
        "not_run" => return Value::Null,
        _ => "unknown",
    })
}

fn commands(body: &Map<String, Value>, errors: &mut Vec<Value>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    match body.get("commands").and_then(Value::as_array) {
        Some(list) if (1..=COMMANDS.len()).contains(&list.len()) => {
            for v in list {
                match v.as_str().filter(|c| COMMANDS.contains(c)) {
                    Some(c) if !out.iter().any(|x| x == c) => out.push(c.to_owned()),
                    _ => {
                        errors.push(issue(
                            "commands",
                            "Expected distinct commands from: status, draft, file",
                        ));
                        return out;
                    }
                }
            }
        }
        _ => errors.push(issue(
            "commands",
            "Expected one to three commands from: status, draft, file",
        )),
    }
    out.sort_by_key(|c| COMMANDS.iter().position(|x| x == c));
    out
}

pub(super) async fn challenge(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((company, provider)): Path<(String, String)>,
    req: Request,
) -> Response {
    challenge_inner(&app, company, provider, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn challenge_inner(
    app: &App,
    company: String,
    provider: String,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let company = uuid_param("companyId", &company)?;
    let provider = provider_of(&provider)?;
    writable(provider)?;
    let body = input::object(&req)?;
    let mut errors = Vec::new();
    let project = match body.get("projectId").and_then(Value::as_str) {
        Some(s) if valid_dto_uuid(s) => s.to_ascii_lowercase(),
        _ => {
            errors.push(issue("projectId", "Invalid UUID"));
            String::new()
        }
    };
    let commands = commands(body, &mut errors);
    input::check_keys(body, &["projectId", "commands"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    ensure_company(&mut ctx.tx, &company).await?;
    let account = identity::account(&mut ctx.tx, &company, provider, false)
        .await?
        .filter(|a| a.status == "verified")
        .ok_or(coded(
            "channel_account_unverified",
            "This provider's account is not verified yet, so no conversation can be paired. An owner or admin runs its credential check first.",
        ))?;
    sqlx::query("SELECT 1 FROM projects WHERE id=$1::text::uuid AND company_id=$2::text::uuid AND status<>'archived'")
        .bind(&project)
        .bind(&company)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::MissingDetail("That project is not an open project of this company."))?;
    let member: Option<i32> = sqlx::query_scalar(
        "SELECT version FROM memberships WHERE user_id=auth.current_user_id() AND state='active'
            AND role IN ('owner','admin','member')",
    )
    .fetch_optional(&mut *ctx.tx)
    .await?;
    if member.is_none() {
        return Err(Problem::Forbidden);
    }
    // One open challenge per person and account.
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('channel_challenge:' || $1 || auth.current_user_id()::text, 0))")
        .bind(&account.id)
        .execute(&mut *ctx.tx)
        .await?;
    let bound: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM channel_bindings WHERE account_id=$1::text::uuid
            AND user_id=auth.current_user_id() AND status='active')",
    )
    .bind(&account.id)
    .fetch_one(&mut *ctx.tx)
    .await?;
    if bound {
        return Err(coded(
            "channel_binding_exists",
            "You already have a conversation bound to this provider account. Disconnect it before pairing another.",
        ));
    }
    sqlx::query(
        "UPDATE channel_binding_challenges SET state='superseded', code_hash=NULL
          WHERE account_id=$1::text::uuid AND user_id=auth.current_user_id() AND state IN ('pending','claimed')",
    )
    .bind(&account.id)
    .execute(&mut *ctx.tx)
    .await?;
    let code = random_token(24)?;
    let row = sqlx::query(
        r#"INSERT INTO channel_binding_challenges (tenant_id, company_id, provider, account_id,
            project_id, user_id, commands, code_hash, expires_at)
         VALUES ($1::text::uuid,$2::text::uuid,$3,$4::text::uuid,$5::text::uuid,auth.current_user_id(),
            $6,$7,now() + make_interval(mins => $8))
         RETURNING id::text, state,
            to_char(expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS expires_at"#,
    )
    .bind(&ctx.tenant)
    .bind(&company)
    .bind(provider.as_str())
    .bind(&account.id)
    .bind(&project)
    .bind(&commands)
    .bind(sha256_hex(&code))
    .bind(CHALLENGE_MINUTES)
    .fetch_one(&mut *ctx.tx)
    .await?;
    let dto = json!({
        "id": row.try_get::<&str,_>("id")?,
        "provider": provider.as_str(),
        "projectId": project,
        "commands": commands,
        "state": row.try_get::<&str,_>("state")?,
        "expiresAt": row.try_get::<&str,_>("expires_at")?,
        "code": code,
        "pairText": format!("pair {code}"),
    });
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(dto)).into_response())
}
