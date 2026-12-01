//! 4a: a service-owned AI employee and its accountable human owner.
use super::super::{input, uuid_param, write};
use super::*;

async fn view(tx: &mut Tx, key: &str) -> Result<Value, Problem> {
    let row: Option<(String, Option<String>, String, i32)> = sqlx::query_as(
        "SELECT company_id::text,service_owner_id::text,status,version FROM agents WHERE id=$1::text::uuid",
    )
    .bind(key)
    .fetch_optional(&mut **tx)
    .await?;
    let (company, owner, status, version) = row.ok_or(Problem::Missing)?;
    Ok(
        json!({"agentId":key,"companyId":company,"serviceOwned":owner.is_some(),"serviceOwnerId":owner,
        "agentStatus":status,"version":version}),
    )
}

fn tagged(dto: Value) -> Response {
    (
        [(header::ETAG, format!("\"{}\"", dto["version"]))],
        Entity(dto),
    )
        .into_response()
}

pub(super) async fn read(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "company.read").await?;
        let key = uuid_param("agentId", &key)?;
        let dto = view(&mut ctx.tx, &key).await?;
        ctx.tx.commit().await?;
        Ok(tagged(dto))
    }
    .await
    .unwrap_or_else(|e: Problem| e.response(&id))
}

/// `PUT /v1/agents/{id}/service-owner` (owner/admin, If-Match: the agent version).
pub(super) async fn set(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    let rid = id.clone();
    async move {
        let mut ctx = scope(&app, req.headers(), None, "agent.manage").await?;
        let key = uuid_param("agentId", &key)?;
        let expected = write::expected(req.headers())?;
        let obj = input::object(&req)?;
        let mut errors = vec![];
        let owner = match obj.get("serviceOwnerId") {
            Some(Value::Null) => None,
            Some(Value::String(s)) if parsed_uuid(s).is_some() => {
                parsed_uuid(s).map(|u| u.to_string())
            }
            _ => {
                errors.push(issue("serviceOwnerId", "Expected a member's user id or null"));
                None
            }
        };
        input::check_keys(obj, &["serviceOwnerId"], &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        let row: Option<(i32, String, Option<String>)> = sqlx::query_as(
            "SELECT version,status,service_owner_id::text FROM agents WHERE id=$1::text::uuid FOR UPDATE",
        )
        .bind(&key)
        .fetch_optional(&mut *ctx.tx)
        .await?;
        let (version, status, previous) = row.ok_or(Problem::Missing)?;
        if i64::from(version) != expected {
            return Err(Problem::PreconditionFailed(
                "If-Match does not match the current version.",
                Some(version),
            ));
        }
        if status == "retired" {
            return Err(Problem::ResourceConflict(
                "This AI employee is retired; its ownership cannot change.",
            ));
        }
        if let Some(owner) = &owner {
            super::super::active_member(&mut ctx.tx, owner, "serviceOwnerId").await?;
        }
        if owner == previous {
            let dto = view(&mut ctx.tx, &key).await?;
            ctx.tx.commit().await?;
            return Ok(tagged(dto));
        }
        let version: i32 = sqlx::query_scalar("UPDATE agents SET service_owner_id=$2::text::uuid WHERE id=$1::text::uuid RETURNING version")
            .bind(&key).bind(owner.as_deref()).fetch_one(&mut *ctx.tx).await?;
        Change {
            tenant: &ctx.tenant,
            user: &ctx.user,
            id: &id,
            key: &key,
            kind: "agent",
            version,
        }
        .record(
            &mut ctx.tx,
            "agent.service_owner_set",
            "AgentServiceOwnerSet",
            json!({"serviceOwnerId":owner,"previousServiceOwnerId":previous}),
            json!({"id":key,"serviceOwnerId":owner}),
        )
        .await?;
        let dto = view(&mut ctx.tx, &key).await?;
        ctx.tx.commit().await?;
        Ok(tagged(dto))
    }
    .await
    .unwrap_or_else(|e: Problem| e.response(&rid))
}
