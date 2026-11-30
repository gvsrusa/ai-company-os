//! Repository policy for requiring registered contract evidence before a merge.
use super::{Tx, change::Change, input, scope, uuid_param, write};
use crate::{
    App,
    http::{Problem, RequestId},
    tenants::{issue, type_name},
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::HeaderMap,
    response::Response,
};
use serde_json::{Value, json};
use sqlx::Row;

const STALE: Problem =
    Problem::PreconditionFailed("If-Match does not match the current version.", None);
// The contract evaluator loads at most MAX_INTERFACES (25) plus one overflow record.
const REGISTERED_LIMIT: i64 = 26;

async fn view(tx: &mut Tx, key: &str) -> Result<Value, Problem> {
    let row = sqlx::query(
        r#"
        SELECT COALESCE(p.require_contract_evidence,false) AS required,
               (SELECT count(*) FROM (SELECT 1 FROM interfaces i
                 WHERE i.application_id=r.application_id AND i.source_repository_id=r.id
                 AND i.source_path IS NOT NULL LIMIT $2) AS eligible) AS registered,
               COALESCE(p.version,0) AS version, p.updated_by::text,
               to_char(p.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated
        FROM repositories r LEFT JOIN repository_merge_policies p ON p.repository_id=r.id
        WHERE r.id=$1::text::uuid"#,
    )
    .bind(key)
    .bind(REGISTERED_LIMIT)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(Problem::Missing)?;
    Ok(
        json!({"repositoryId":key,"requireContractEvidence":row.try_get::<bool,_>("required")?,
        "registeredContracts":row.try_get::<i64,_>("registered")?, "version":row.try_get::<i32,_>("version")?,
        "updatedBy":row.try_get::<Option<&str>,_>("updated_by")?, "updatedAt":row.try_get::<Option<&str>,_>("updated")?}),
    )
}

pub async fn read(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "catalog.read").await?;
        let key = uuid_param("repositoryId", &key)?;
        let body = view(&mut ctx.tx, &key).await?;
        ctx.tx.commit().await?;
        Ok(write::versioned(body))
    }
    .await;
    result.unwrap_or_else(|e: Problem| e.response(&id))
}

pub async fn update(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    store(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn store(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "policy.manage").await?;
    let key = uuid_param("repositoryId", key)?;
    let obj = input::object(&req)?;
    let mut errors = vec![];
    let field = obj.get("requireContractEvidence");
    let required = field.and_then(Value::as_bool);
    if required.is_none() {
        errors.push(issue(
            "requireContractEvidence",
            &format!(
                "Invalid input: expected boolean, received {}",
                type_name(field)
            ),
        ));
    }
    input::check_keys(obj, &["requireContractEvidence"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let required = required.ok_or(Problem::Internal)?;
    let expected = write::expected_or_zero(req.headers())?;
    let current = view(&mut ctx.tx, &key).await?;
    if current["version"].as_i64() != Some(expected) {
        return Err(STALE);
    }
    if required && current["registeredContracts"].as_i64() == Some(0) {
        return Err(Problem::ResourceConflict(
            "No interface has a registered contract source in this repository; there is nothing for contract evidence to cover.",
        ));
    }
    let changed = if expected == 0 {
        sqlx::query("INSERT INTO repository_merge_policies (tenant_id,company_id,repository_id,require_contract_evidence,updated_by)
            SELECT tenant_id,company_id,id,$2,$3::text::uuid FROM repositories WHERE id=$1::text::uuid
            ON CONFLICT (tenant_id, repository_id) DO NOTHING")
            .bind(&key).bind(required).bind(&ctx.user).execute(&mut *ctx.tx).await?
    } else {
        sqlx::query("UPDATE repository_merge_policies SET require_contract_evidence=$2,updated_by=$3::text::uuid,updated_at=now()
            WHERE repository_id=$1::text::uuid AND version::bigint=$4")
            .bind(&key).bind(required).bind(&ctx.user).bind(expected).execute(&mut *ctx.tx).await?
    };
    if changed.rows_affected() != 1 {
        return Err(STALE);
    }
    let next = view(&mut ctx.tx, &key).await?;
    Change{ tenant:&ctx.tenant,user:&ctx.user,id,key:&key,kind:"repository",version:1 }
        .record(&mut ctx.tx,"repository.merge_policy_updated","RepositoryMergePolicyUpdated",
            json!({"from":expected,"to":next["version"],"requireContractEvidence":required,"previously":current["requireContractEvidence"]}),
            json!({"repositoryId":key,"requireContractEvidence":required})).await?;
    ctx.tx.commit().await?;
    Ok(write::versioned(next))
}
