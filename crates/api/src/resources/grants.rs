//! Access to a published interface is granted per consumer, environment and operation.
mod fields;
use super::*;
use crate::{idempotency::PostKey, tenants::issue};
use axum::{extract::Request, http::StatusCode};

macro_rules! projection {()=>{r#"json_build_object('id',id,'consumerApplicationId',consumer_application_id,'providerApplicationId',provider_application_id,
    'interfaceId',interface_id,'environment',environment,'operations',operations,'justification',justification,'status',status,'requestedBy',requested_by,
    'decidedBy',decided_by,'decidedAt',to_char(decided_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'decisionReason',decision_reason,
    'expiresAt',to_char(expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'version',version,'createdAt',to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text"#}}
fn dto(s: &str) -> Result<Value, Problem> {
    serde_json::from_str(s).map_err(|_| Problem::Internal)
}
fn retired(env: &str) -> Problem {
    Problem::LifecycleConflict(format!(
        "Every version of this interface for {env} is retired; access cannot be granted."
    ))
}
async fn audit(
    ctx: &mut TenantScope,
    id: &RequestId,
    key: &str,
    action: &str,
    metadata: Value,
) -> Result<(), Problem> {
    change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key,
        kind: "access_grant",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        action,
        "AccessGrantChanged",
        metadata,
        json!({"grantId":key,"action":action}),
    )
    .await
}

pub async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result=async{
        let mut ctx=scope(&app,&headers,None,"catalog.read").await?;
        let key=uuid_param("applicationId",&key)?;
        sqlx::query("SELECT 1 FROM applications WHERE id=$1::text::uuid").bind(&key).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
        let rows:Vec<String>=sqlx::query_scalar(concat!("SELECT ",projection!()," FROM access_grants WHERE $1::text::uuid IN (consumer_application_id,provider_application_id) ORDER BY created_at DESC LIMIT 200"))
            .bind(key).fetch_all(&mut *ctx.tx).await?;
        let items:Vec<_>=rows.iter().map(|s|dto(s)).collect::<Result<_,_>>()?;
        ctx.tx.commit().await?;
        Ok(Entity(json!({"items":items})).into_response())
    }.await;
    result.unwrap_or_else(|p: Problem| p.response(&id))
}
pub async fn request(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    req: Request,
) -> Response {
    create(&app, &id, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}
async fn create(app: &App, id: &RequestId, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "catalog.write").await?;
    let body = fields::request(&req)?;
    let idem = PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        req.uri().path(),
        &body,
    )?;
    if let Some((status, view)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return Ok((status, write::versioned(view)).into_response());
    }
    let consumer = body["consumerApplicationId"]
        .as_str()
        .ok_or(Problem::Internal)?;
    let interface = body["interfaceId"].as_str().ok_or(Problem::Internal)?;
    let env = body["environment"].as_str().ok_or(Problem::Internal)?;
    let iface=sqlx::query("SELECT i.application_id::text AS provider,i.company_id::text FROM interfaces i JOIN applications c ON c.tenant_id=i.tenant_id AND c.company_id=i.company_id WHERE c.id=$1::text::uuid AND i.id=$2::text::uuid")
        .bind(consumer).bind(interface).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
    let provider: &str = iface.try_get("provider")?;
    if provider.eq_ignore_ascii_case(consumer) {
        return Err(Problem::InvalidDetail(
            "An application does not need a grant for its own interface.",
        ));
    }
    let versions=sqlx::query("SELECT lifecycle,operations::text FROM interface_versions WHERE interface_id=$1::text::uuid AND $2=ANY(environments)")
        .bind(interface).bind(env).fetch_all(&mut *ctx.tx).await?;
    let mut live = false;
    let mut available = std::collections::HashSet::new();
    for row in &versions {
        if row.try_get::<&str, _>("lifecycle")? == "retired" {
            continue;
        }
        live = true;
        let ops: Vec<Value> =
            serde_json::from_str(row.try_get("operations")?).map_err(|_| Problem::Internal)?;
        for op in ops {
            if let (Some(m), Some(p)) = (op["method"].as_str(), op["path"].as_str()) {
                available.insert(format!("{m} {p}"));
            }
        }
    }
    if !versions.is_empty() && !live {
        return Err(retired(env));
    }
    let mut ops: Vec<&str> = body["operations"]
        .as_array()
        .ok_or(Problem::Internal)?
        .iter()
        .filter_map(Value::as_str)
        .collect();
    let unknown: Vec<_> = ops
        .iter()
        .copied()
        .filter(|s| !available.contains(*s))
        .collect();
    if !unknown.is_empty() {
        return Err(Problem::ValidationDetail(
            format!("Not published for {env}: {}", unknown.join(", ")),
            json!(
                unknown
                    .iter()
                    .map(|s| issue("operations", &format!("{s} is not a published operation")))
                    .collect::<Vec<_>>()
            ),
        ));
    }
    ops.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    ops.dedup();
    let doc:String=sqlx::query_scalar(concat!("INSERT INTO access_grants (tenant_id,company_id,consumer_application_id,provider_application_id,interface_id,environment,operations,justification,requested_by)
        VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,$6,$7,$8,$9::text::uuid) RETURNING ",projection!()))
        .bind(&ctx.tenant).bind(iface.try_get::<&str,_>("company_id")?).bind(consumer).bind(provider).bind(interface).bind(env).bind(&ops).bind(body["justification"].as_str()).bind(&ctx.user)
        .fetch_one(&mut *ctx.tx).await?;
    let view = dto(&doc)?;
    audit(
        &mut ctx,
        id,
        view["id"].as_str().ok_or(Problem::Internal)?,
        "access_grant.requested",
        json!({"operations":ops,"environment":env}),
    )
    .await?;
    idem.store(&mut ctx.tx, &view).await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, write::versioned(view)).into_response())
}
pub async fn decide(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    update(&app, &id, &key, req, false)
        .await
        .unwrap_or_else(|p| p.response(&id))
}
pub async fn revoke(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    update(&app, &id, &key, req, true)
        .await
        .unwrap_or_else(|p| p.response(&id))
}
async fn update(
    app: &App,
    id: &RequestId,
    key: &str,
    req: Request,
    revoke: bool,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "reuse.decide").await?;
    let key = uuid_param("grantId", key)?;
    let expected = if revoke {
        None
    } else {
        Some(write::expected(req.headers())?)
    };
    let input = fields::decision(&req, revoke)?;
    let doc: String = if let Some(expected) = expected {
        let grant=sqlx::query("SELECT version,status,requested_by::text,interface_id::text,environment FROM access_grants WHERE id=$1::text::uuid FOR UPDATE")
           .bind(&key).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
        let version: i32 = grant.try_get("version")?;
        if i64::from(version) != expected {
            return Err(Problem::PreconditionFailed(
                "The grant changed since you loaded it.",
                Some(version),
            ));
        }
        let status: &str = grant.try_get("status")?;
        if status != "requested" {
            return Err(Problem::LifecycleConflict(format!(
                "The grant is already {status}."
            )));
        }
        if grant.try_get::<&str, _>("requested_by")? == ctx.user {
            return Err(Problem::ForbiddenDetail(
                "The person who requested access cannot approve it.",
            ));
        }
        let env: &str = grant.try_get("environment")?;
        if input.outcome == "approved" {
            let exists:bool=sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM interface_versions WHERE interface_id=$1::text::uuid AND lifecycle<>'retired' AND $2=ANY(environments))")
                .bind(grant.try_get::<&str,_>("interface_id")?).bind(env).fetch_one(&mut *ctx.tx).await?;
            if !exists {
                return Err(retired(env));
            }
        }
        sqlx::query_scalar(concat!("UPDATE access_grants SET status=$2,decided_by=$3::text::uuid,decided_at=now(),decision_reason=$4,
            expires_at=CASE WHEN $2='approved' THEN now()+$5::integer*interval '24 hours' ELSE null END WHERE id=$1::text::uuid RETURNING ",projection!()))
            .bind(&key).bind(&input.outcome).bind(&ctx.user).bind(&input.reason).bind(input.days).fetch_one(&mut *ctx.tx).await?
    } else {
        sqlx::query_scalar(concat!("UPDATE access_grants SET status='revoked',decision_reason=$2 WHERE id=$1::text::uuid AND status='approved' RETURNING ",projection!()))
            .bind(&key).bind(&input.reason).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::ResourceConflict("Only an approved grant can be revoked."))?
    };
    let view = dto(&doc)?;
    let mut metadata = json!({"reason":input.reason});
    if !revoke {
        metadata["expiresAt"] = view["expiresAt"].clone();
    }
    audit(
        &mut ctx,
        id,
        &key,
        &format!("access_grant.{}", input.outcome),
        metadata,
    )
    .await?;
    ctx.tx.commit().await?;
    Ok(write::versioned(view))
}
