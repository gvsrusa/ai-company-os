use super::{
    App, Change, Entity, PostKey, Problem, RequestId, STALE, decide, entity, input, insert_draft,
    issue, rule_error, scope, uuid_param, write,
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::Row;

fn fields(req: &Request) -> Result<Value, Problem> {
    let obj = input::object(req)?;
    let kind = obj
        .get("kind")
        .and_then(Value::as_str)
        .filter(|s| matches!(*s, "drop" | "replace"))
        .ok_or_else(|| {
            input::invalid(vec![issue(
                "kind",
                "Invalid discriminator value. Expected 'replace' | 'drop'",
            )])
        })?;
    let mut errors = Vec::new();
    let reason = input::text(obj.get("reason"), "reason", 1, 2000, &mut errors);
    let mut data = json!({"kind":kind,"reason":reason});
    if kind == "replace" {
        data["statement"] = json!(input::text(
            obj.get("statement"),
            "statement",
            1,
            2000,
            &mut errors
        ));
        data["rationale"] = match obj.get("rationale") {
            Some(v) => json!(input::text(Some(v), "rationale", 0, 5000, &mut errors)),
            None => json!(""),
        };
        input::check_keys(
            obj,
            &["kind", "reason", "statement", "rationale"],
            &mut errors,
        );
    } else {
        input::check_keys(obj, &["kind", "reason"], &mut errors);
    }
    if errors.is_empty() {
        Ok(data)
    } else {
        Err(input::invalid(errors))
    }
}

pub(super) async fn replace_or_drop(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    apply(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn apply(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "requirement.write").await?;
    let key = uuid_param("requirementId", key)?;
    let expected = write::expected(req.headers())?;
    let mut data = fields(&req)?;
    data["expected"] = json!(expected);
    let idem = PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        req.uri().path(),
        &data,
    )?;
    if let Some((status, body)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return Ok((status, Entity(body)).into_response());
    }
    let row=sqlx::query("SELECT version,status,key,project_id::text FROM requirements WHERE id=$1::text::uuid FOR UPDATE")
        .bind(&key).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
    let version: i32 = row.try_get("version")?;
    if i64::from(version) != expected {
        return Err(STALE);
    }
    let label: &str = row.try_get("key")?;
    let status: &str = row.try_get("status")?;
    if status == "superseded" {
        return Err(Problem::LifecycleConflict(format!(
            "{label} is already superseded."
        )));
    }
    let (supersession, successor) = if data["kind"] == "replace" {
        (
            "replaced",
            insert_draft(
                &mut ctx,
                id,
                row.try_get("project_id")?,
                &data,
                Some((&key, label)),
            )
            .await?,
        )
    } else {
        ("dropped", Value::Null)
    };
    let result: String = sqlx::query_scalar(concat!(
        "WITH r AS (UPDATE requirements SET status='superseded',supersession=$2,
        supersession_reason=$3 WHERE id=$1::text::uuid AND version=$4 RETURNING *) SELECT ",
        include_str!("entity.sql"),
        " FROM r"
    ))
    .bind(&key)
    .bind(supersession)
    .bind(data["reason"].as_str())
    .bind(version)
    .fetch_optional(&mut *ctx.tx)
    .await
    .map_err(|e| rule_error(e, Some(label)))?
    .ok_or(STALE)?;
    let requirement = entity(&result)?;
    decide(
        &mut ctx,
        &key,
        supersession,
        version,
        successor["id"].as_str(),
    )
    .await?;
    Change{tenant:&ctx.tenant,user:&ctx.user,id,key:&key,kind:"requirement",version:1}.record(&mut ctx.tx,
        "requirement.superseded","RequirementSuperseded",json!({"key":label,"supersession":supersession,
            "reason":data["reason"],"fromStatus":status,"successorId":successor["id"],"successorKey":successor["key"],
            "fromVersion":version,"toVersion":requirement["version"]}),
        json!({"requirementId":key,"supersession":supersession,"successorId":successor["id"],"version":requirement["version"]})).await?;
    let body = json!({"requirement":requirement,"successor":successor});
    idem.store_status(&mut ctx.tx, StatusCode::OK, &body)
        .await?;
    ctx.tx.commit().await?;
    Ok(Entity(body).into_response())
}
