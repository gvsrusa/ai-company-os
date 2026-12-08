//! ADR-0207: the credential broker for scoped REST reads of hosted runs, individually delegated
//! connector credentials (R8) and service-owned AI employees (4a).
//!
//! The hosted worker sends a scoped REST read with its signed run envelope. The broker
//! authenticates the envelope, passes `run_effect_fence()`, re-checks the employee, its accountable
//! owner, the sponsor, the integration grant and the destination, injects the credential here and
//! records an immutable receipt. The worker never receives the credential.
mod delegations;
mod service_owner;
use super::{
    TenantScope, Tx, change::Change, ensure_company, input, scope, secrets, service_scope,
};
use crate::{
    App,
    http::{Entity, Problem, RequestId, parsed_uuid},
    tenants::issue,
};
use aicos_integrations::rest;
use aicos_outbound::policy::Policy;
use axum::{
    Router,
    extract::{Extension, Path, RawQuery, Request, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post, put},
};
use serde_json::{Value, json};
use sqlx::Row;

pub fn router() -> Router<App> {
    Router::new()
        .route("/v1/agent-runs/{run_id}/brokered-calls", post(broker))
        .route("/v1/companies/{company_id}/brokered-calls", get(receipts))
        .route(
            "/v1/companies/{company_id}/credential-coverage",
            get(coverage),
        )
        .route(
            "/v1/connections/{connection_id}/delegation-policy",
            put(delegations::policy),
        )
        .route(
            "/v1/connections/{connection_id}/delegations",
            get(delegations::list).post(delegations::create),
        )
        .route(
            "/v1/connection-delegations/{delegation_id}/revoke",
            post(delegations::revoke),
        )
        .route(
            "/v1/agents/{agent_id}/service-owner",
            get(service_owner::read).put(service_owner::set),
        )
}

fn parsed(rows: Vec<String>) -> Result<Vec<Value>, Problem> {
    rows.iter()
        .map(|r| serde_json::from_str(r).map_err(|_| Problem::Internal))
        .collect()
}

fn clip(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

fn refused(code: &'static str, detail: impl Into<String>) -> Problem {
    let status = match code {
        "broker_destination_denied" | "broker_call_unauthorized" => StatusCode::FORBIDDEN,
        "broker_upstream_failed" => StatusCode::BAD_GATEWAY,
        _ => StatusCode::CONFLICT,
    };
    Problem::Refused(status, code, detail.into())
}

/// A database refusal from `run_effect_fence()` as a stable code.
fn fence_code(message: &str) -> &'static str {
    let reason = message
        .strip_prefix("run_effect_refused: ")
        .and_then(|m| m.split(':').next())
        .unwrap_or("");
    match reason {
        "company_paused" => "company_paused",
        "fleet_stopped" => "fleet_stopped",
        "mandate_inactive" => "mandate_inactive",
        "knowledge_quarantined" => "knowledge_quarantined",
        _ => "run_effect_refused",
    }
}

/// What the receipt records, filled in as the checks proceed.
struct Receipt {
    company: String,
    run: String,
    connection: String,
    seq: i32,
    method: String,
    host: String,
    path: String,
    source: &'static str,
    delegation: Option<String>,
    sponsor: Option<String>,
    sponsor_kind: Option<&'static str>,
    identity: Option<String>,
}

impl Receipt {
    #[allow(clippy::too_many_arguments)]
    async fn write(
        &self,
        tx: &mut Tx,
        tenant: &str,
        outcome: &str,
        status: Option<i32>,
        denial: Option<&str>,
        detail: Option<&str>,
        sha: Option<&str>,
    ) -> Result<String, Problem> {
        Ok(sqlx::query_scalar("INSERT INTO credential_broker_receipts (tenant_id,company_id,run_id,connection_id,tool_seq,operation,method,destination_host,path,outcome,status_code,denial_code,detail,credential_path,credential_source,delegation_id,sponsor_id,sponsor_kind,downstream_identity,response_sha256)
            VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,'http.read',$6,$7,$8,$9,$10,$11,$12,'broker',$13,$14::text::uuid,$15::text::uuid,$16,$17,$18) RETURNING id::text")
            .bind(tenant).bind(&self.company).bind(&self.run).bind(&self.connection).bind(self.seq)
            .bind(&self.method).bind(clip(&self.host, 300)).bind(clip(&self.path, 600)).bind(outcome).bind(status)
            .bind(denial).bind(detail.map(|d| clip(d, 500))).bind(self.source).bind(self.delegation.as_deref())
            .bind(self.sponsor.as_deref()).bind(self.sponsor_kind).bind(self.identity.as_deref().map(|i| clip(i, 300))).bind(sha)
            .fetch_one(&mut **tx).await?)
    }
}

async fn broker(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(run): Path<String>,
    req: Request,
) -> Response {
    brokered(&app, &id, &run, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

/// The run envelope in `Authorization: Bearer`, verified with the deployment's envelope key.
fn envelope(app: &App, headers: &HeaderMap, run: &str) -> Result<String, Problem> {
    let key = app.work_key.as_deref().ok_or_else(|| {
        Problem::NotReadyDetail(
            "The worker envelope signing key is not configured on this deployment.".into(),
        )
    })?;
    let token = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .ok_or(Problem::UnauthorizedDetail(
            "A valid run envelope is required.",
        ))?;
    let now = chrono::Utc::now().timestamp_millis() as f64;
    let scope = aicos_api_core::envelope::verify(token, key.as_bytes(), now)
        .map_err(|_| Problem::UnauthorizedDetail("A valid run envelope is required."))?;
    if parsed_uuid(run).map(|u| u.to_string()).as_deref() != Some(scope.run_id.as_str()) {
        return Err(Problem::UnauthorizedDetail(
            "The run envelope is for another run.",
        ));
    }
    Ok(scope.tenant_id)
}

struct Ask {
    connection: String,
    method: String,
    path: String,
    query: Vec<(String, String)>,
    seq: i32,
}

fn ask(req: &Request) -> Result<Ask, Problem> {
    let obj = input::object(req)?;
    let mut errors = vec![];
    let connection = obj
        .get("connectionId")
        .and_then(Value::as_str)
        .and_then(parsed_uuid)
        .map(|u| u.to_string());
    if connection.is_none() {
        errors.push(issue("connectionId", "Invalid UUID"));
    }
    let method = obj
        .get("method")
        .and_then(Value::as_str)
        .filter(|m| (1..=10).contains(&m.len()) && m.bytes().all(|b| b.is_ascii_uppercase()));
    if method.is_none() {
        errors.push(issue("method", "Expected an HTTP method"));
    }
    let path = obj
        .get("path")
        .and_then(Value::as_str)
        .filter(|p| (1..=500).contains(&p.encode_utf16().count()));
    if path.is_none() {
        errors.push(issue("path", "Expected a path of 1 to 500 characters"));
    }
    let seq = obj
        .get("toolSeq")
        .and_then(Value::as_i64)
        .and_then(|n| i32::try_from(n).ok())
        .filter(|n| *n >= 0);
    if seq.is_none() {
        errors.push(issue("toolSeq", "Expected a whole number"));
    }
    let mut query = vec![];
    if let Some(raw) = obj.get("query") {
        match raw.as_object() {
            Some(o) if o.len() <= 50 && o.values().all(Value::is_string) => {
                for (k, v) in o {
                    query.push((k.clone(), v.as_str().unwrap_or_default().to_owned()));
                }
                query.sort_by_key(|(k, _)| aicos_js_json::stringify::array_index(k));
            }
            _ => errors.push(issue("query", "Expected an object of string values")),
        }
    }
    input::check_keys(
        obj,
        &["connectionId", "method", "path", "query", "toolSeq"],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(Ask {
        connection: connection.unwrap_or_default(),
        method: method.unwrap_or_default().to_owned(),
        path: path.unwrap_or_default().to_owned(),
        query,
        seq: seq.unwrap_or_default(),
    })
}

async fn active_member(tx: &mut Tx, user: &str) -> Result<bool, Problem> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM memberships WHERE user_id=$1::text::uuid AND state='active' AND role<>'service')",
    )
    .bind(user)
    .fetch_one(&mut **tx)
    .await?)
}

async fn brokered(app: &App, id: &RequestId, run: &str, req: Request) -> Result<Response, Problem> {
    let tenant = envelope(app, req.headers(), run)?;
    let ask = ask(&req)?;
    let mut ctx = service_scope(app.db.begin().await?, tenant).await?;
    sqlx::query("SET LOCAL lock_timeout = '10s'")
        .execute(&mut *ctx.tx)
        .await?;
    let r = sqlx::query(
        "SELECT r.company_id::text AS company,r.initiated_by::text AS initiator,r.effective_tools,
                m.sponsor_id::text AS mandate_sponsor,a.status AS agent_status,a.service_owner_id::text AS service_owner,
                a.allowed_tools AS agent_tools,coalesce(p.allowed_tools,'{}'::text[]) AS policy_tools
           FROM agent_runs r JOIN agents a ON a.id=r.agent_id
           LEFT JOIN run_mandates m ON m.id=r.mandate_id
           LEFT JOIN execution_policies p ON p.company_id=r.company_id
          WHERE r.id=$1::text::uuid",
    )
    .bind(run)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    let company: String = r.try_get("company")?;
    let c = sqlx::query("SELECT alias,status,credential_ref,config::text AS config,allow_private_network,account_login,delegation_required
        FROM connections WHERE id=$1::text::uuid AND company_id=$2::text::uuid AND provider='http'")
        .bind(&ask.connection).bind(&company).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
    let alias: String = c.try_get::<Option<String>, _>("alias")?.unwrap_or_default();
    let grant = format!("http:{alias}");
    // The call is bound to a tool call of this run that its own fence already authorized.
    // ADR-0227: a web_search call reads through the connector it names (its grant is checked below).
    let authorized:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM run_effect_authorizations WHERE run_id=$1::text::uuid AND kind='tool' AND seq=$2 AND name IN ($3,$4,'web_search'))")
        .bind(run).bind(ask.seq).bind(&grant).bind(format!("http__{alias}")).fetch_one(&mut *ctx.tx).await?;
    if !authorized {
        return Err(refused(
            "broker_call_unauthorized",
            "The call does not match an authorized tool call of this run.",
        ));
    }
    let config: Value =
        serde_json::from_str(c.try_get("config")?).map_err(|_| Problem::Internal)?;
    let base = config["baseUrl"].as_str().unwrap_or_default();
    let initiator: String = r.try_get("initiator")?;
    let service_owner: Option<String> = r.try_get("service_owner")?;
    let (sponsor, kind) = match r.try_get::<Option<String>, _>("mandate_sponsor")? {
        Some(s) => (s, "mandate_sponsor"),
        None if service_owner.as_deref() == Some(initiator.as_str()) => {
            (initiator.clone(), "service_owner")
        }
        None => (initiator.clone(), "run_initiator"),
    };
    let mut receipt = Receipt {
        company: company.clone(),
        run: run.to_owned(),
        connection: ask.connection.clone(),
        seq: ask.seq,
        method: ask.method.clone(),
        host: url::Url::parse(base)
            .ok()
            .and_then(|u| {
                u.host_str().map(|h| match u.port() {
                    Some(p) => format!("{h}:{p}"),
                    None => h.to_owned(),
                })
            })
            .unwrap_or_else(|| "unknown".into()),
        path: ask
            .path
            .chars()
            .map(|c| if c.is_control() { '?' } else { c })
            .collect(),
        source: "none",
        delegation: None,
        sponsor: Some(sponsor.clone()),
        sponsor_kind: Some(kind),
        identity: None,
    };
    let checked = check(app, &mut ctx, &r, &c, &ask, &grant, &sponsor, &mut receipt).await;
    let (call, token, policy) = match checked {
        Ok(v) => v,
        Err((code, detail)) => {
            let key = receipt
                .write(
                    &mut ctx.tx,
                    &ctx.tenant,
                    "denied",
                    None,
                    Some(code),
                    Some(&detail),
                    None,
                )
                .await?;
            change(
                &mut ctx,
                id,
                &key,
                &receipt,
                "credential_broker.call_denied",
                json!({"code":code}),
            )
            .await?;
            ctx.tx.commit().await?;
            return Err(refused(code, detail));
        }
    };
    let token = token.as_ref().map(|s| s.as_str());
    let sent = call
        .send(&app.outbound, policy, token, None, false, rest::TIMEOUT_MS)
        .await;
    let reply = match sent {
        Ok(reply) => reply,
        Err(e) => {
            let message = super::connections::failure(
                aicos_integrations::Failure::Network(e),
                token.unwrap_or_default(),
            );
            let key = receipt
                .write(
                    &mut ctx.tx,
                    &ctx.tenant,
                    "failed",
                    None,
                    None,
                    Some(&message),
                    None,
                )
                .await?;
            change(
                &mut ctx,
                id,
                &key,
                &receipt,
                "credential_broker.call_failed",
                json!({}),
            )
            .await?;
            ctx.tx.commit().await?;
            return Err(refused("broker_upstream_failed", message));
        }
    };
    let key = receipt
        .write(
            &mut ctx.tx,
            &ctx.tenant,
            "performed",
            Some(i32::from(reply.status)),
            None,
            None,
            Some(&reply.sha256),
        )
        .await?;
    change(
        &mut ctx,
        id,
        &key,
        &receipt,
        "credential_broker.call_performed",
        json!({"status":reply.status}),
    )
    .await?;
    ctx.tx.commit().await?;
    let body = super::connections::redact(reply.body, token.unwrap_or_default());
    Ok(Entity(json!({
        "receiptId": key,
        "status": reply.status,
        "contentType": reply.content_type,
        "truncated": reply.truncated,
        "body": body,
        "responseSha256": reply.sha256,
        "credentialPath": "broker",
        "credentialSource": receipt.source,
        "sponsorId": receipt.sponsor,
        "sponsorKind": receipt.sponsor_kind,
        "downstreamIdentity": receipt.identity,
    }))
    .into_response())
}

async fn change(
    ctx: &mut TenantScope,
    id: &RequestId,
    key: &str,
    receipt: &Receipt,
    action: &str,
    extra: Value,
) -> Result<(), Problem> {
    let mut metadata = json!({"runId":receipt.run,"connectionId":receipt.connection,"method":receipt.method,
        "destinationHost":receipt.host,"path":receipt.path,"credentialPath":"broker","credentialSource":receipt.source,
        "sponsorId":receipt.sponsor,"downstreamIdentity":receipt.identity});
    if let (Some(m), Some(e)) = (metadata.as_object_mut(), extra.as_object()) {
        m.extend(e.clone());
    }
    let TenantScope {
        tx, tenant, user, ..
    } = ctx;
    Change {
        tenant,
        user,
        id,
        key,
        kind: "credential_broker_receipt",
        version: 1,
    }
    .record_as(
        tx,
        "service",
        action,
        "CredentialBrokerCall",
        metadata,
        json!({"receiptId":key}),
    )
    .await
}

/// The checks after the run, the call and the sponsor are known. Each refusal is a stable code.
#[allow(clippy::too_many_arguments)]
async fn check(
    app: &App,
    ctx: &mut TenantScope,
    r: &sqlx::postgres::PgRow,
    c: &sqlx::postgres::PgRow,
    ask: &Ask,
    grant: &str,
    sponsor: &str,
    receipt: &mut Receipt,
) -> Result<(rest::Call, Option<zeroize::Zeroizing<String>>, Policy), (&'static str, String)> {
    let db = |e: sqlx::Error| {
        (
            "run_effect_refused",
            format!("the broker could not check this call ({e})"),
        )
    };
    if r.try_get::<&str, _>("agent_status").map_err(db)? != "active" {
        return Err((
            "agent_inactive",
            "The AI employee is no longer active (paused or retired); no call is made for it."
                .into(),
        ));
    }
    if let Some(owner) = r
        .try_get::<Option<String>, _>("service_owner")
        .map_err(db)?
        && !active_member(&mut ctx.tx, &owner)
            .await
            .map_err(|_| ("run_effect_refused", "membership check failed".to_owned()))?
    {
        return Err((
            "service_owner_inactive",
            "The accountable owner of this service-owned AI employee is no longer an active member.".into(),
        ));
    }
    if !active_member(&mut ctx.tx, sponsor)
        .await
        .map_err(|_| ("run_effect_refused", "membership check failed".to_owned()))?
    {
        return Err((
            "sponsor_inactive",
            "The person this run acts for is no longer an active member.".into(),
        ));
    }
    sqlx::query("SAVEPOINT broker_fence")
        .execute(&mut *ctx.tx)
        .await
        .map_err(db)?;
    let fenced = sqlx::query("SELECT run_effect_fence(auth.current_tenant_id(),$1::text::uuid)")
        .bind(&receipt.run)
        .execute(&mut *ctx.tx)
        .await;
    if let Err(e) = fenced {
        let message = e
            .as_database_error()
            .map(|d| d.message().to_owned())
            .unwrap_or_else(|| "the run's effect fence refused".into());
        sqlx::query("ROLLBACK TO SAVEPOINT broker_fence")
            .execute(&mut *ctx.tx)
            .await
            .map_err(db)?;
        return Err((fence_code(&message), clip(&message, 500)));
    }
    sqlx::query("RELEASE SAVEPOINT broker_fence")
        .execute(&mut *ctx.tx)
        .await
        .map_err(db)?;
    let held = |col: &str| -> bool {
        r.try_get::<Vec<String>, _>(col)
            .is_ok_and(|v| v.iter().any(|t| t == grant))
    };
    if c.try_get::<&str, _>("status").map_err(db)? != "active"
        || !held("effective_tools")
        || !held("agent_tools")
        || !held("policy_tools")
    {
        return Err((
            "integration_grant_inactive",
            format!(
                "The grant for {grant} is no longer active (connection revoked, or the tool removed from the AI employee or the company policy)."
            ),
        ));
    }
    if ask.method != "GET" {
        return Err((
            "broker_destination_denied",
            format!(
                "{} is not brokered: only GET reads run directly; a write needs an approval.",
                clip(&ask.method, 10)
            ),
        ));
    }
    let config: Value = c
        .try_get::<&str, _>("config")
        .ok()
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or(Value::Null);
    let paths: Vec<String> =
        serde_json::from_value(config["allowedPaths"].clone()).unwrap_or_default();
    let call = rest::Call::prepare(
        config["baseUrl"].as_str().unwrap_or_default(),
        &paths,
        &ask.method,
        &ask.path,
        &ask.query,
    )
    .map_err(|e| {
        (
            "broker_destination_denied",
            match e {
                rest::ScopeError::Normalized => {
                    "the path changes when normalized; it is not allowed on this connection".into()
                }
                _ => format!(
                    "path {} is not allowed on this connection",
                    clip(&receipt.path, 200)
                ),
            },
        )
    })?;
    let delegation: Option<(String, String, Option<String>)> = sqlx::query_as(
        "SELECT id::text,credential_ref,account_label FROM connection_delegations
          WHERE connection_id=$1::text::uuid AND user_id=$2::text::uuid AND status='active'",
    )
    .bind(&ask.connection)
    .bind(sponsor)
    .fetch_optional(&mut *ctx.tx)
    .await
    .map_err(db)?;
    let reference = if let Some((key, reference, label)) = delegation {
        receipt.source = "delegated";
        receipt.delegation = Some(key);
        receipt.identity = Some(label.unwrap_or_else(|| format!("delegated {reference}")));
        Some(reference)
    } else if c.try_get::<bool, _>("delegation_required").map_err(db)? {
        return Err((
            "delegation_required",
            "This connection requires the sponsor's own delegated credential, and the sponsor has none; the shared credential is not used.".into(),
        ));
    } else {
        let shared: Option<String> = c.try_get("credential_ref").map_err(db)?;
        receipt.source = if shared.is_some() { "shared" } else { "none" };
        receipt.identity = Some(
            c.try_get::<Option<String>, _>("account_login")
                .ok()
                .flatten()
                .map(|l| format!("connection {l}"))
                .unwrap_or_else(|| {
                    format!("connection http:{}", grant.trim_start_matches("http:"))
                }),
        );
        shared
    };
    let token = match secrets::credential(
        app,
        ctx,
        &receipt.company,
        reference.as_deref(),
        "the credential broker",
    )
    .await
    {
        Ok(t) => t,
        Err(Problem::LifecycleConflict(m) | Problem::NotReadyDetail(m)) => {
            return Err(("credential_unavailable", m));
        }
        Err(_) => {
            return Err((
                "credential_unavailable",
                "the credential could not be resolved".into(),
            ));
        }
    };
    let allow = app.loopback_integrations
        && c.try_get::<bool, _>("allow_private_network")
            .unwrap_or(false);
    Ok((
        call,
        token,
        Policy {
            allow_private: allow,
            allow_loopback: allow,
        },
    ))
}

async fn receipts(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "audit.read").await?;
        let company = super::uuid_param("companyId", &company)?;
        ensure_company(&mut ctx.tx, &company).await?;
        let run = query
            .as_deref()
            .unwrap_or("")
            .split('&')
            .find_map(|kv| kv.strip_prefix("runId="))
            .map(|v| super::uuid_param("runId", v))
            .transpose()?;
        let items: Vec<String> = sqlx::query_scalar(
            "SELECT json_build_object('id',id,'runId',run_id,'connectionId',connection_id,'toolSeq',tool_seq,'operation',operation,
                'method',method,'destinationHost',destination_host,'path',path,'outcome',outcome,'statusCode',status_code,
                'denialCode',denial_code,'detail',detail,'credentialPath',credential_path,'credentialSource',credential_source,
                'delegationId',delegation_id,'sponsorId',sponsor_id,'sponsorKind',sponsor_kind,'downstreamIdentity',downstream_identity,
                'responseSha256',response_sha256,'createdAt',to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'))::text
             FROM credential_broker_receipts WHERE company_id=$1::text::uuid AND ($2::text IS NULL OR run_id=$2::text::uuid)
             ORDER BY created_at DESC, id DESC LIMIT 200",
        )
        .bind(&company)
        .bind(run.as_deref())
        .fetch_all(&mut *ctx.tx)
        .await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(json!({"items":parsed(items)?})).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// Which credential path each integration operation uses, and what the platform cannot cut off.
async fn coverage(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    headers: HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "audit.read").await?;
        let company = super::uuid_param("companyId", &company)?;
        ensure_company(&mut ctx.tx, &company).await?;
        let connections: Vec<String> = sqlx::query_scalar(
            "SELECT json_build_object('connectionId',c.id,'provider',c.provider,'alias',c.alias,'status',c.status,
                'delegationRequired',c.delegation_required,'brokered',c.provider='http',
                'activeDelegations',(SELECT count(*)::int FROM connection_delegations d WHERE d.connection_id=c.id AND d.status='active'))::text
             FROM connections c WHERE c.company_id=$1::text::uuid ORDER BY c.created_at, c.id",
        )
        .bind(&company)
        .fetch_all(&mut *ctx.tx)
        .await?;
        let pools: Vec<String> = sqlx::query_scalar(
            "SELECT json_build_object('poolId',p.id,'name',p.name,'status',p.status,'credentials','customer_managed',
                'cutOffByPlatform',false,
                'note','Private-pool workers resolve their own credentials on the customer''s host: the platform stops their runs at the next effect, but does not cut off those credentials; revoke them at the provider or on the host.')::text
             FROM worker_pools p WHERE p.company_id=$1::text::uuid ORDER BY p.created_at, p.id",
        )
        .bind(&company)
        .fetch_all(&mut *ctx.tx)
        .await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(
            Entity(json!({
                "operations": [
                    {"operation":"http.read","scope":"Scoped REST GET calls of hosted runs","credentialPath":"broker","cutOffByPlatform":true},
                    {"operation":"http.write","scope":"Approved REST writes, executed by the API after a decision","credentialPath":"api","cutOffByPlatform":true},
                    {"operation":"mcp.read","scope":"Read-only MCP tool calls of hosted runs","credentialPath":"hosted_worker","cutOffByPlatform":true},
                    {"operation":"mcp.call","scope":"Approved MCP calls, executed by the API after a decision","credentialPath":"api","cutOffByPlatform":true},
                    {"operation":"private_pool","scope":"Every integration call of a private-pool run","credentialPath":"private_host","cutOffByPlatform":false}
                ],
                "connections": parsed(connections)?,
                "privatePools": parsed(pools)?,
            }))
            .into_response(),
        )
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

#[cfg(test)]
mod tests {
    use super::fence_code;

    #[test]
    fn fence_refusals_keep_their_codes() {
        for (message, code) in [
            (
                "run_effect_refused: company_paused: paused",
                "company_paused",
            ),
            (
                "run_effect_refused: fleet_stopped: stopped",
                "fleet_stopped",
            ),
            (
                "run_effect_refused: mandate_inactive: revoked",
                "mandate_inactive",
            ),
            (
                "run_effect_refused: knowledge_quarantined: x",
                "knowledge_quarantined",
            ),
            (
                "run_effect_refused: the run already ended",
                "run_effect_refused",
            ),
            (
                "run_cancel_requested: cancellation requested",
                "run_effect_refused",
            ),
            (
                "run_deadline_passed: the time limit ended",
                "run_effect_refused",
            ),
        ] {
            assert_eq!(fence_code(message), code, "{message}");
        }
    }
}
