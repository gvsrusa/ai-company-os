use super::*;
use crate::{idempotency::PostKey, resources::approvals};

pub(super) async fn request(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    run(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn run(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "approval.request").await?;
    let key = uuid_param("connectionId", key)?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let sql = input::text(obj.get("query"), "query", 1, 2000, &mut errors);
    let reason = input::text(obj.get("reason"), "reason", 1, 2000, &mut errors);
    input::check_keys(obj, &["query", "reason"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let sql = sql.ok_or(Problem::Internal)?;
    let reason = reason.ok_or(Problem::Internal)?;
    let body = json!({"query":sql,"reason":reason});
    let idem = PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        req.uri().path(),
        &body,
    )?;
    if let Some((status, dto)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return write::response(status, dto);
    }
    let row = sqlx::query("SELECT id::text,company_id::text,provider,status,alias FROM connections WHERE id=$1::text::uuid")
            .bind(&key).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
    if let Err(aicos_integrations::Failure::Refused(problem)) = aicos_integrations::validate(sql) {
        return Err(Problem::ValidationDetail(
            format!("The export query is not allowed: {problem}."),
            json!([issue("target.query", &problem)]),
        ));
    }
    if row.try_get::<&str, _>("provider")? != "postgres" {
        return Err(Problem::ResourceConflict(
            "This is not a postgres connection.",
        ));
    }
    let status: &str = row.try_get("status")?;
    if status != "active" {
        return Err(Problem::LifecycleConflict(format!(
            "The connection is {status}; verify an active connection first."
        )));
    }
    let target = json!({"connectionId":row.try_get::<&str,_>("id")?,
            "alias":row.try_get::<Option<&str>,_>("alias")?.unwrap_or("null"),
            "query":sql,"queryDigest":aicos_workspace::revision(sql.as_bytes())});
    let request = approvals::create(
        &mut ctx,
        id,
        row.try_get("company_id")?,
        "data.export",
        &target,
        reason,
    )
    .await?;
    let dto = approvals::load(&mut ctx, None, Some(&request), None, Some(1), false)
        .await?
        .pop()
        .ok_or(Problem::Internal)?;
    idem.store(&mut ctx.tx, &dto).await?;
    ctx.tx.commit().await?;
    write::response(StatusCode::CREATED, dto)
}
