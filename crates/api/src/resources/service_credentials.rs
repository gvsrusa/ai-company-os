//! Issue, inspect and revoke deployed application credentials.
use super::{Tx, change::Change, input, scope, uuid_param};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    tenants::issue,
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

pub(super) fn random<const N: usize>() -> Result<String, Problem> {
    let mut bytes = [0; N];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| Problem::Internal)?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}
async fn company(tx: &mut Tx, application: &str) -> Result<String, Problem> {
    sqlx::query_scalar("SELECT company_id::text FROM applications WHERE id=$1::text::uuid")
        .bind(application)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)
}
pub async fn issue_credential(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    create(&app, &id, &key, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}
async fn create(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "reuse.decide").await?;
    let key = uuid_param("applicationId", key)?;
    let obj = input::object(&req)?;
    let env = obj.get("environment").and_then(Value::as_str);
    let mut errors = Vec::new();
    if !matches!(env, Some("development" | "staging" | "production")) {
        errors.push(issue(
            "environment",
            r#"Invalid option: expected one of "development"|"staging"|"production""#,
        ));
    }
    input::check_keys(obj, &["environment"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let environment = env.ok_or(Problem::Internal)?.to_owned();
    let company = company(&mut ctx.tx, &key).await?;
    let client = format!("svc_{}", random::<16>()?);
    let secret = random::<32>()?;
    let row=sqlx::query(r#"INSERT INTO service_credentials (tenant_id,company_id,application_id,client_id,secret_sha256,environment,created_by)
        VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6,$7::text::uuid) RETURNING id::text,
        to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created"#)
        .bind(&ctx.tenant).bind(company).bind(&key).bind(&client).bind(super::sha256(&secret)).bind(&environment).bind(&ctx.user)
        .fetch_one(&mut *ctx.tx).await?;
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &key,
        kind: "application",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "service_credential.issued",
        "ServiceCredentialIssued",
        json!({"clientId":client,"environment":environment}),
        json!({"applicationId":key,"clientId":client}),
    )
    .await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED,Entity(json!({"id":row.try_get::<&str,_>("id")?,"applicationId":key,"clientId":client,"clientSecret":secret,
        "environment":environment,"createdAt":row.try_get::<&str,_>("created")?}))).into_response())
}
macro_rules! projection{()=>{r#"json_build_object('id',id,'applicationId',application_id,'clientId',client_id,'environment',environment,
    'createdAt',to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'revokedAt',to_char(revoked_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text"#}}
pub async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "catalog.read").await?;
        let key = uuid_param("applicationId", &key)?;
        company(&mut ctx.tx, &key).await?;
        let rows: Vec<String> = sqlx::query_scalar(concat!(
            "SELECT ",
            projection!(),
            " FROM service_credentials WHERE application_id=$1::text::uuid ORDER BY created_at DESC"
        ))
        .bind(key)
        .fetch_all(&mut *ctx.tx)
        .await?;
        let items: Vec<Value> = rows
            .iter()
            .map(|s| serde_json::from_str(s).map_err(|_| Problem::Internal))
            .collect::<Result<_, _>>()?;
        ctx.tx.commit().await?;
        Ok(Entity(json!({"items":items})).into_response())
    }
    .await;
    result.unwrap_or_else(|p: Problem| p.response(&id))
}
pub async fn revoke(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result=async{
        let mut ctx=scope(&app,&headers,None,"reuse.decide").await?;
        let key=uuid_param("credentialId",&key)?;
        let row:Option<String>=sqlx::query_scalar(concat!("UPDATE service_credentials SET revoked_at=now() WHERE id=$1::text::uuid AND revoked_at IS NULL RETURNING ",projection!()))
            .bind(&key).fetch_optional(&mut *ctx.tx).await?;
        let Some(row)=row else{
            sqlx::query("SELECT 1 FROM service_credentials WHERE id=$1::text::uuid").bind(&key).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
            return Err(Problem::ResourceConflict("The credential is already revoked."));
        };
        let dto:Value=serde_json::from_str(&row).map_err(|_|Problem::Internal)?;
        let application=dto["applicationId"].as_str().ok_or(Problem::Internal)?;
        let client=&dto["clientId"];
        Change{tenant:&ctx.tenant,user:&ctx.user,id:&id,key:application,kind:"application",version:1}
            .record(&mut ctx.tx,"service_credential.revoked","ServiceCredentialRevoked",json!({"clientId":client}),json!({"applicationId":application,"clientId":client})).await?;
        ctx.tx.commit().await?;
        Ok(Entity(dto).into_response())
    }.await;
    result.unwrap_or_else(|p: Problem| p.response(&id))
}
