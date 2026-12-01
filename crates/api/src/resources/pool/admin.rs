use super::{BASE_RELEASE, FEATURES, digest, release, status as version_status};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    idempotency::PostKey,
    resources::{Tx, change::Change, input, scope, uuid_param},
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use ring::rand::{SecureRandom, SystemRandom};
use serde_json::{Value, json};
use sqlx::Row;
use std::collections::HashMap;

pub(in crate::resources) const REQUIRED: &str = "aicos-private-worker/0.4.0";
const POOLS: &str = r#"SELECT id::text,company_id::text,name,task_queue,status,last_version,
    shared_token_jobs,enrollment_open,access_version,
    coalesce(last_seen_at>now()-interval '120 seconds',false) AS online,
    to_char(last_seen_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS seen,
    to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created,
    to_char(revoked_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS revoked
    FROM worker_pools WHERE ($1::text IS NULL OR company_id=$1::text::uuid)
        AND ($2::text IS NULL OR id=$2::text::uuid) ORDER BY created_at LIMIT 200"#;
const VERSIONS: &str = r#"SELECT pool_id::text,version,
    to_char(last_seen_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS seen
    FROM worker_pool_versions WHERE pool_id=ANY($1::text[]::uuid[]) AND last_seen_at>now()-interval '120 seconds'
    ORDER BY last_seen_at DESC,version"#;
const JOBS: &str = r#"SELECT id::text,pool_id::text,run_id::text,kind,operation,needs,passed_over_version,
    to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created,
    to_char(passed_over_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS passed
    FROM pool_jobs WHERE pool_id=ANY($1::text[]::uuid[]) AND status IN ('queued','leased')
        AND passed_over_at>now()-interval '120 seconds' AND (lease_expires_at IS NULL OR lease_expires_at<=now())
    ORDER BY created_at,id LIMIT $2"#;

#[derive(Default)]
struct Details {
    versions: Vec<Value>,
    waiting: Vec<Value>,
}

async fn details(tx: &mut Tx, ids: &[String]) -> Result<HashMap<String, Details>, Problem> {
    let mut out: HashMap<String, Details> = HashMap::new();
    if ids.is_empty() {
        return Ok(out);
    }
    for (key, values) in observations(tx, ids).await? {
        out.entry(key).or_default().versions = values;
    }
    for r in sqlx::query(JOBS)
        .bind(ids)
        .bind(20 * ids.len() as i64)
        .fetch_all(&mut **tx)
        .await?
    {
        let pending = &mut out.entry(r.try_get("pool_id")?).or_default().waiting;
        let Some(version) = r.try_get::<Option<&str>, _>("passed_over_version")? else {
            continue;
        };
        if pending.len() >= 20 || version.is_empty() {
            continue;
        }
        let needs: Vec<String> = r.try_get("needs")?;
        let v = FEATURES
            .iter()
            .filter(|(f, _)| needs.contains(f))
            .map(|(_, v)| *v)
            .max()
            .unwrap_or(BASE_RELEASE)
            .max(BASE_RELEASE);
        let operation: &str = r.try_get("operation")?;
        let operation = match operation {
            "model_step" | "prepare_workspace" | "workspace_list" | "workspace_read"
            | "workspace_write" | "workspace_edit" | "workspace_search" | "workspace_children"
            | "workspace_delete" | "run_tests" | "publish" | "baseline_tests" | "plan_step" => {
                operation
            }
            _ => "workspace_tool",
        };
        pending.push(json!({"jobId":r.try_get::<&str,_>("id")?,"runId":r.try_get::<Option<&str>,_>("run_id")?,
            "kind":r.try_get::<&str,_>("kind")?,"operation":operation,"requiredVersion":format!("aicos-private-worker/{}.{}.{}",v[0],v[1],v[2]),
            "queuedAt":r.try_get::<&str,_>("created")?,"passedOverAt":r.try_get::<&str,_>("passed")?,"passedOverVersion":version}));
    }
    Ok(out)
}

async fn items(
    tx: &mut Tx,
    company: Option<&str>,
    pool: Option<&str>,
    with_detail: bool,
) -> Result<Vec<Value>, Problem> {
    let rows = sqlx::query(POOLS)
        .bind(company)
        .bind(pool)
        .fetch_all(&mut **tx)
        .await?;
    let mut details = if with_detail {
        let ids = rows
            .iter()
            .map(|r| r.try_get("id"))
            .collect::<Result<Vec<String>, _>>()?;
        details(tx, &ids).await?
    } else {
        HashMap::new()
    };
    rows.iter()
        .map(|row| {
            let id: &str = row.try_get("id")?;
            pool_dto(row, id, details.remove(id).unwrap_or_default())
        })
        .collect()
}

fn pool_dto(row: &sqlx::postgres::PgRow, id: &str, details: Details) -> Result<Value, Problem> {
    let status: &str = row.try_get("status")?;
    let online = status == "active" && row.try_get::<bool, _>("online")?;
    let last = row.try_get::<Option<&str>, _>("last_version")?;
    let versions = if online { details.versions } else { vec![] };
    let state = compatibility(last, &versions);
    Ok(json!({
        "id": id,
        "companyId": row.try_get::<&str, _>("company_id")?,
        "name": row.try_get::<&str, _>("name")?,
        "taskQueue": row.try_get::<&str, _>("task_queue")?,
        "status": status,
        "online": online,
        "lastSeenAt": row.try_get::<Option<&str>, _>("seen")?,
        "lastVersion": last,
        "versionStatus": state,
        "onlineVersions": versions,
        "waitingJobs": if status == "active" {details.waiting} else {vec![]},
        "createdAt": row.try_get::<&str, _>("created")?,
        "revokedAt": row.try_get::<Option<&str>, _>("revoked")?,
        "sharedTokenJobs": row.try_get::<bool, _>("shared_token_jobs")?,
        "enrollmentOpen": row.try_get::<bool, _>("enrollment_open")?,
        "accessVersion": row.try_get::<i32, _>("access_version")?
    }))
}

pub(super) async fn one(tx: &mut Tx, id: &str, with_detail: bool) -> Result<Value, Problem> {
    items(tx, None, Some(id), with_detail)
        .await?
        .pop()
        .ok_or(Problem::Missing)
}

pub async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result=async{
        let mut ctx=scope(&app,&headers,None,"run.read").await?;
        let key=uuid_param("companyId",&key)?;
        visible_company(&mut ctx.tx,&key).await?;
        let items=items(&mut ctx.tx,Some(&key),None,true).await?;
        ctx.tx.commit().await?;
        Ok(Entity(json!({"items":items,"poolsEnabled":app.pools.enabled,"requiredWorkerVersion":REQUIRED})).into_response())
    }.await;
    result.unwrap_or_else(|p: Problem| p.response(&id))
}
async fn visible_company(tx: &mut Tx, key: &str) -> Result<(), Problem> {
    sqlx::query("SELECT 1 FROM companies WHERE id=$1::text::uuid")
        .bind(key)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)?;
    Ok(())
}
pub async fn get(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "run.read").await?;
        let key = uuid_param("poolId", &key)?;
        let item = one(&mut ctx.tx, &key, true).await?;
        ctx.tx.commit().await?;
        Ok(Entity(item).into_response())
    }
    .await;
    result.unwrap_or_else(|p: Problem| p.response(&id))
}

pub async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    req: Request,
) -> Response {
    issue_pool(&app, &id, &company, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}
async fn issue_pool(
    app: &App,
    id: &RequestId,
    company: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "policy.manage").await?;
    let company = uuid_param("companyId", company)?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let name = input::text(obj.get("name"), "name", 1, 100, &mut errors);
    input::check_keys(obj, &["name"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let name = name.ok_or(Problem::Internal)?;
    let idem = PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        req.uri().path(),
        &json!({"name":name}),
    )?;
    if let Some((status, body)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return Ok((status, Entity(body)).into_response());
    }
    app.pools.ensure_enabled()?;
    visible_company(&mut ctx.tx, &company).await?;
    let mut random = [0u8; 32];
    SystemRandom::new()
        .fill(&mut random)
        .map_err(|_| Problem::Internal)?;
    let token = format!("aicos_pool_{}", URL_SAFE_NO_PAD.encode(random));
    let queue = format!("pool-{}", uuid::Uuid::new_v4());
    let pool: String = sqlx::query_scalar(
        "INSERT INTO worker_pools(tenant_id,company_id,name,task_queue,token_sha256,created_by)
        VALUES ($1::text::uuid,$2::text::uuid,$3,$4,$5,$6::text::uuid) RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(&company)
    .bind(name)
    .bind(&queue)
    .bind(digest(&token))
    .bind(&ctx.user)
    .fetch_one(&mut *ctx.tx)
    .await?;
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &pool,
        kind: "worker_pool",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "worker_pool.created",
        "WorkerPoolCreated",
        json!({"name":name,"taskQueue":queue}),
        json!({"poolId":pool,"companyId":company,"taskQueue":queue}),
    )
    .await?;
    let mut dto = one(&mut ctx.tx, &pool, false).await?;
    dto["token"] = Value::Null;
    idem.store(&mut ctx.tx, &dto).await?;
    ctx.tx.commit().await?;
    dto["token"] = json!(token);
    Ok((StatusCode::CREATED, Entity(dto)).into_response())
}

pub async fn revoke(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result=async {
        let mut ctx=scope(&app,&headers,None,"policy.manage").await?;
        let key=uuid_param("poolId",&key)?;
        let (status,company):(String,String)=sqlx::query_as("SELECT status,company_id::text FROM worker_pools WHERE id=$1::text::uuid FOR UPDATE")
            .bind(&key).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
        if status=="revoked"{return Err(Problem::ResourceConflict("The worker pool is already revoked."));}
        sqlx::query("UPDATE worker_pools SET status='revoked',revoked_at=now(),revoked_by=$2::text::uuid WHERE id=$1::text::uuid")
            .bind(&key).bind(&ctx.user).execute(&mut *ctx.tx).await?;
        Change{tenant:&ctx.tenant,user:&ctx.user,id:&id,key:&key,kind:"worker_pool",version:1}
            .record(&mut ctx.tx,"worker_pool.revoked","WorkerPoolRevoked",json!({}),json!({"poolId":key,"companyId":company})).await?;
        let dto=one(&mut ctx.tx,&key,false).await?;
        ctx.tx.commit().await?;
        Ok(Entity(dto).into_response())
    }.await;
    result.unwrap_or_else(|p: Problem| p.response(&id))
}

pub(in crate::resources) async fn observations(
    tx: &mut Tx,
    ids: &[String],
) -> Result<HashMap<String, Vec<Value>>, Problem> {
    let mut out: HashMap<String, Vec<Value>> = HashMap::new();
    for r in sqlx::query(VERSIONS).bind(ids).fetch_all(&mut **tx).await? {
        let v: &str = r.try_get("version")?;
        out.entry(r.try_get("pool_id")?).or_default().push(json!({
            "version":v,"versionStatus":version_status(release(v), BASE_RELEASE),"lastSeenAt":r.try_get::<&str,_>("seen")?
        }));
    }
    Ok(out)
}

pub(in crate::resources) fn compatibility(last: Option<&str>, versions: &[Value]) -> &'static str {
    if versions.is_empty() {
        version_status(release(last.unwrap_or("")), BASE_RELEASE)
    } else if versions.iter().any(|v| v["versionStatus"] == "compatible") {
        "compatible"
    } else if versions.iter().all(|v| v["versionStatus"] == "outdated") {
        "outdated"
    } else {
        "unknown"
    }
}
