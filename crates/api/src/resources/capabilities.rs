//! Consumer capability requests, provider scheduling and queue impact.
mod actions;
mod consolidation;
mod create;
mod delivery;
mod escalation;
mod question;
mod schedule;
mod verification;
use super::*;
use axum::{
    Router,
    extract::Request,
    routing::{get, post},
};

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/capability-requests/{request_id}/delivery",
            post(delivery::handler),
        )
        .route(
            "/v1/capability-requests/{request_id}/actions",
            post(actions::handler),
        )
        .route(
            "/v1/capability-requests/{request_id}/consolidate",
            post(consolidation::handler),
        )
        .route(
            "/v1/capability-requests/{request_id}/verification",
            post(verification::handler),
        )
        .route(
            "/v1/capability-requests/{request_id}/question",
            get(question::get),
        )
        .route(
            "/v1/capability-requests/{request_id}/question/assignment",
            post(question::post),
        )
        .route(
            "/v1/companies/{company_id}/capability-requests",
            get(list).post(create::handler),
        )
        .route("/v1/capability-requests/{request_id}", get(detail))
        .route(
            "/v1/capability-requests/{request_id}/escalation",
            post(escalation::handler),
        )
        .route("/v1/projects/{project_id}/capability-queue", get(queue))
        .route(
            "/v1/capability-requests/{request_id}/schedule",
            post(schedule::handler),
        )
}

async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    read(&app, &headers, &key, View::Company)
        .await
        .unwrap_or_else(|p| p.response(&id))
}
async fn detail(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    read(&app, &headers, &key, View::Request)
        .await
        .unwrap_or_else(|p| p.response(&id))
}
async fn queue(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    read(&app, &headers, &key, View::Queue)
        .await
        .unwrap_or_else(|p| p.response(&id))
}

enum View {
    Company,
    Request,
    Queue,
}
async fn read(app: &App, headers: &HeaderMap, key: &str, view: View) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "catalog.read").await?;
    let res = match view {
        View::Request => {
            let key = uuid_param("requestId", key)?;
            write::versioned(request(&mut ctx.tx, &key).await?)
        }
        View::Company => {
            let company = uuid_param("companyId", key)?;
            ensure_company(&mut ctx.tx, &company).await?;
            let items = requests(&mut ctx.tx, Some(&company), None).await?;
            Entity(json!({"items":items})).into_response()
        }
        View::Queue => {
            let project = uuid_param("projectId", key)?;
            sqlx::query("SELECT 1 FROM projects WHERE id=$1::text::uuid")
                .bind(&project)
                .fetch_optional(&mut *ctx.tx)
                .await?
                .ok_or(Problem::Missing)?;
            let raw = sqlx::query_scalar(include_str!("capabilities/queue.sql"))
                .bind(&project)
                .fetch_all(&mut *ctx.tx)
                .await?;
            Entity(json!({"projectId":project,"items":decode(raw)?})).into_response()
        }
    };
    ctx.tx.commit().await?;
    Ok(res)
}
fn decode(rows: Vec<String>) -> Result<Vec<Value>, Problem> {
    rows.into_iter()
        .map(|s| serde_json::from_str(&s).map_err(|_| Problem::Internal))
        .collect()
}
async fn requests(
    tx: &mut Tx,
    company: Option<&str>,
    id: Option<&str>,
) -> Result<Vec<Value>, Problem> {
    let rows = sqlx::query_scalar(include_str!("capabilities/requests.sql"))
        .bind(company)
        .bind(id)
        .fetch_all(&mut **tx)
        .await?;
    decode(rows)
}
async fn request(tx: &mut Tx, id: &str) -> Result<Value, Problem> {
    let mut dto = requests(tx, None, Some(id))
        .await?
        .pop()
        .ok_or(Problem::Missing)?;
    let similar = sqlx::query_scalar(include_str!("capabilities/duplicates.sql"))
        .bind(id)
        .fetch_all(&mut **tx)
        .await?;
    dto["possibleDuplicates"] = json!(decode(similar)?);
    Ok(dto)
}

struct Decision<'a> {
    company: &'a str,
    request: &'a str,
    evidence: Option<&'a str>,
    provider_task: Option<&'a str>,
    alternative: Option<&'a str>,
    delivered: Option<&'a str>,
    action: Option<&'a str>,
}
struct StateChange<'a> {
    from: &'a str,
    to: &'a str,
    kind: &'a str,
    reason: &'a str,
}
impl Decision<'_> {
    async fn apply(
        &self,
        ctx: &mut TenantScope,
        id: &RequestId,
        version: i32,
        step: StateChange<'_>,
    ) -> Result<i32, Problem> {
        let StateChange {
            from,
            to,
            kind,
            reason,
        } = step;
        let next:i32=sqlx::query_scalar("UPDATE capability_requests SET state=$2, provider_task_id=coalesce($4::text::uuid,provider_task_id),alternative_version_id=coalesce($5::text::uuid,alternative_version_id),delivered_version_id=coalesce($6::text::uuid,delivered_version_id) WHERE id=$1::text::uuid AND version=$3 RETURNING version")
            .bind(self.request).bind(to).bind(version).bind(self.provider_task).bind(self.alternative).bind(self.delivered).fetch_optional(&mut *ctx.tx).await.map_err(|e|actions::constraint(e,self.action,from))?
            .ok_or(Problem::PreconditionFailed("The request changed concurrently. Reload and retry.",None))?;
        sqlx::query("INSERT INTO capability_decisions(tenant_id,company_id,request_id,kind,actor_id,reason,from_state,to_state,evidence_id)
            VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5::text::uuid,$6,$7,$8,$9::text::uuid)")
            .bind(&ctx.tenant).bind(self.company).bind(self.request).bind(kind).bind(&ctx.user).bind(reason).bind(from).bind(to).bind(self.evidence)
            .execute(&mut *ctx.tx).await?;
        change::Change {
            tenant: &ctx.tenant,
            user: &ctx.user,
            id,
            key: self.request,
            kind: "capability_request",
            version: 1,
        }
        .record(
            &mut ctx.tx,
            &format!("capability_request.{kind}"),
            "CapabilityRequestChanged",
            json!({"from":from,"to":to,"reason":reason}),
            json!({"requestId":self.request,"from":from,"to":to,"kind":kind}),
        )
        .await?;
        Ok(next)
    }
}

/// A new publication invalidates consumer verification against previous versions of this interface.
pub(super) async fn invalidate_for_publication(
    ctx: &mut TenantScope,
    id: &RequestId,
    interface: &str,
    version: &str,
) -> Result<(), Problem> {
    let affected = sqlx::query(
        "SELECT c.id::text, c.company_id::text, c.version
        FROM capability_requests c JOIN interface_versions v ON v.id=c.delivered_version_id
        WHERE v.interface_id=$1::text::uuid AND c.state='consumer_integration'
        ORDER BY c.id FOR UPDATE OF c",
    )
    .bind(interface)
    .fetch_all(&mut *ctx.tx)
    .await?;
    let reason = format!(
        "a new contract version ({version}) was published; consumer verification must be repeated"
    );
    for row in affected {
        Decision {
            request: row.try_get("id")?,
            company: row.try_get("company_id")?,
            evidence: None,
            provider_task: None,
            alternative: None,
            delivered: None,
            action: None,
        }
        .apply(
            ctx,
            id,
            row.try_get("version")?,
            StateChange {
                from: "consumer_integration",
                to: "published",
                kind: "contract_changed",
                reason: &reason,
            },
        )
        .await?;
    }
    Ok(())
}
