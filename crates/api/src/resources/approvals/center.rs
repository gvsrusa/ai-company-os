use super::*;
use crate::resources::TenantScope;

fn source_query<T>(
    ctx: &TenantScope,
    key: Option<&str>,
    sql: &'static str,
) -> sqlx::query::QueryScalar<'static, sqlx::Postgres, T, sqlx::postgres::PgArguments>
where
    (T,): for<'r> sqlx::FromRow<'r, sqlx::postgres::PgRow>,
{
    let review_roles: Vec<_> = ["owner", "admin", "member", "auditor"]
        .into_iter()
        .filter(|r| aicos_authz::can(r, "task.review"))
        .collect();
    sqlx::query_scalar(sql)
        .bind(ctx.user.clone())
        .bind(aicos_authz::can(&ctx.role, "reuse.decide"))
        .bind(aicos_authz::can(&ctx.role, "catalog.write"))
        .bind(aicos_authz::can(&ctx.role, "task.review"))
        .bind(key.map(str::to_owned))
        .bind(review_roles)
}

pub(in crate::resources) async fn count(ctx: &mut TenantScope) -> Result<i64, Problem> {
    const SQL: &str = concat!(
        include_str!("sources.sql"),
        "SELECT (SELECT count(*) FROM decisions) + (SELECT count(*) FROM approval_requests WHERE status IN ('pending','approved') AND expires_at>date_trunc('milliseconds',statement_timestamp()))"
    );
    Ok(source_query(ctx, None, SQL).fetch_one(&mut *ctx.tx).await?)
}

pub(in crate::resources) async fn items(
    ctx: &mut TenantScope,
    key: Option<&str>,
) -> Result<Vec<Value>, Problem> {
    let rows: Vec<String> = source_query(
        ctx,
        key,
        concat!(include_str!("sources.sql"), include_str!("center.sql")),
    )
    .fetch_all(&mut *ctx.tx)
    .await?;
    let mut items: Vec<Value> = rows
        .iter()
        .map(|s| serde_json::from_str(s).map_err(|_| Problem::Internal))
        .collect::<Result<_, _>>()?;
    for r in requests::load(ctx, None, key, None, None, true).await? {
        let approved = r["status"] == "approved";
        let human = r["requestedBy"]["type"] == "human";
        let detail = if approved {
            "Approved; waiting for a person to execute it.".to_owned()
        } else {
            let role = r["policy"]["approverRole"]
                .as_str()
                .ok_or(Problem::Internal)?;
            let by = if human { "a person" } else { "an AI employee" };
            format!(
                "{} of {} approvals ({role} or higher); requested by {by}.",
                r["approvals"], r["policy"]["requiredApprovals"]
            )
        };
        items.push(json!({"kind":"gated_action","id":r["id"],"companyId":r["companyId"],"title":r["title"],"detail":detail,"state":r["status"],
            "requestedBy":if human{&r["requestedBy"]["id"]}else{&Value::Null},"requestedAt":r["createdAt"],"canDecide":if approved{&r["canExecute"]}else{&r["canDecide"]},
            "subject":{"interfaceId":null,"applicationId":null,"taskId":null}}));
    }
    // The wire timestamps have millisecond precision. The id orders simultaneous requests.
    items.sort_by(|a, b| {
        b["requestedAt"]
            .as_str()
            .cmp(&a["requestedAt"].as_str())
            .then_with(|| a["id"].as_str().cmp(&b["id"].as_str()))
    });
    Ok(items)
}

pub(super) async fn get(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(tenant): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, Some(&tenant), "tenant.read").await?;
        let values = items(&mut ctx, None).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(json!({"items":values})).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}
