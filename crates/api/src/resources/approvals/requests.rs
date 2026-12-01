use super::*;
use crate::resources::{TenantScope, query};
use axum::extract::RawQuery;

pub(in crate::resources) async fn load(
    ctx: &mut TenantScope,
    company: Option<&str>,
    id: Option<&str>,
    status: Option<&str>,
    limit: Option<i64>,
    open: bool,
) -> Result<Vec<Value>, Problem> {
    Ok(load_with_project(ctx, company, id, status, limit, open)
        .await?
        .into_iter()
        .map(|(dto, _)| dto)
        .collect())
}

pub(super) async fn load_with_project(
    ctx: &mut TenantScope,
    company: Option<&str>,
    id: Option<&str>,
    status: Option<&str>,
    limit: Option<i64>,
    open: bool,
) -> Result<Vec<(Value, Option<String>)>, Problem> {
    let rows: Vec<(String, Option<String>)> = sqlx::query_as(include_str!("requests.sql"))
        .bind(company)
        .bind(id)
        .bind(status)
        .bind(limit)
        .bind(&ctx.user)
        .bind(&ctx.role)
        .bind(open)
        .fetch_all(&mut *ctx.tx)
        .await?;
    rows.into_iter()
        .map(|(s, project)| {
            let mut item: Value = serde_json::from_str(&s).map_err(|_| Problem::Internal)?;
            item["title"] = json!(title::title(
                item["action"].as_str().ok_or(Problem::Internal)?,
                &item["target"]
            ));
            Ok((item, project))
        })
        .collect()
}

pub(super) async fn get(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "approval.read").await?;
        let key = uuid_param("requestId", &key)?;
        let view = load(&mut ctx, None, Some(&key), None, Some(1), false)
            .await?
            .pop()
            .ok_or(Problem::Missing)?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(write::versioned(view))
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

pub(super) async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    let result=async {
        let mut ctx=scope(&app,&headers,None,"approval.read").await?;
        let key=uuid_param("companyId",&key)?;
        let fields=query::fields(raw.as_deref().unwrap_or(""));
        let mut errors=Vec::new();
        let status=fields.get("status").and_then(Value::as_str);
        if fields.contains_key("status") && !matches!(status,Some("pending"|"approved"|"rejected"|"expired"|"revoked"|"executed"|"failed")){
            errors.push(issue("status",r#"Invalid option: expected one of "pending"|"approved"|"rejected"|"expired"|"revoked"|"executed"|"failed""#));
        }
        let limit=query::integer(&fields,"limit",50,1,Some(100),&mut errors);
        input::check_keys(&fields,&["status","limit"],&mut errors);
        if !errors.is_empty(){return Err(input::invalid(errors));}
        ensure_company(&mut ctx.tx,&key).await?;
        let items=load(&mut ctx,Some(&key),None,status,Some(limit),false).await?;
        ctx.tx.commit().await?;
        Ok::<_,Problem>(Entity(json!({"items":items})).into_response())
    }.await;
    result.unwrap_or_else(|e| e.response(&id))
}
