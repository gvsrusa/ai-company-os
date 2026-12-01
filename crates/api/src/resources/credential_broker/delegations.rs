//! R8: a member's own credential reference on a connection, and the connection's policy that
//! brokered calls must use the sponsor's delegation (no fallback to the shared credential).
use super::super::{input, uuid_param, write};
use super::*;

macro_rules! delegations {
    ($tail:literal) => {
        concat!("SELECT json_build_object('id',id,'connectionId',connection_id,'companyId',company_id,'userId',user_id,
    'credentialRef',credential_ref,'accountLabel',account_label,'status',status,'revokedBy',revoked_by,
    'revokedAt',to_char(revoked_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),'version',version,
    'createdAt',to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'))::text FROM connection_delegations ", $tail)
    };
}

async fn view(tx: &mut Tx, key: &str) -> Result<Value, Problem> {
    let raw: String = sqlx::query_scalar(delegations!("WHERE id=$1::text::uuid"))
        .bind(key)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)?;
    serde_json::from_str(&raw).map_err(|_| Problem::Internal)
}

fn tagged(status: StatusCode, dto: Value) -> Response {
    (
        status,
        [(header::ETAG, format!("\"{}\"", dto["version"]))],
        Entity(dto),
    )
        .into_response()
}

/// `PUT /v1/connections/{id}/delegation-policy` (owner/admin, If-Match: the connection version).
pub(super) async fn policy(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    let rid = id.clone();
    async move {
        let mut ctx = scope(&app, req.headers(), None, "integration.manage").await?;
        let key = uuid_param("connectionId", &key)?;
        let expected = write::expected(req.headers())?;
        let required = input::required_boolean(&req, "delegationRequired")?;
        let obj = input::object(&req)?;
        let mut errors = vec![];
        input::check_keys(obj, &["delegationRequired"], &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        let row: Option<(i32, String, String, String)> = sqlx::query_as(
            "SELECT version,status,provider,company_id::text FROM connections WHERE id=$1::text::uuid FOR UPDATE",
        )
        .bind(&key)
        .fetch_optional(&mut *ctx.tx)
        .await?;
        let (version, status, provider, company) = row.ok_or(Problem::Missing)?;
        if i64::from(version) != expected {
            return Err(Problem::PreconditionFailed(
                "If-Match does not match the current version.",
                Some(version),
            ));
        }
        if provider != "http" {
            return Err(Problem::ResourceConflict(
                "Only REST connections are brokered; delegation applies to them.",
            ));
        }
        if status == "revoked" {
            return Err(Problem::ResourceConflict("This connection is revoked."));
        }
        let version: i32 = sqlx::query_scalar("UPDATE connections SET delegation_required=$2 WHERE id=$1::text::uuid RETURNING version")
            .bind(&key).bind(required).fetch_one(&mut *ctx.tx).await?;
        Change {
            tenant: &ctx.tenant,
            user: &ctx.user,
            id: &id,
            key: &key,
            kind: "connection",
            version,
        }
        .record(
            &mut ctx.tx,
            "connection.delegation_policy_set",
            "ConnectionDelegationPolicySet",
            json!({"delegationRequired":required}),
            json!({"id":key,"delegationRequired":required}),
        )
        .await?;
        ctx.tx.commit().await?;
        Ok(tagged(
            StatusCode::OK,
            json!({"connectionId":key,"companyId":company,"delegationRequired":required,"version":version}),
        ))
    }
    .await
    .unwrap_or_else(|e: Problem| e.response(&rid))
}

/// `GET /v1/connections/{id}/delegations`: a member sees their own; owners, admins and auditors all.
pub(super) async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "catalog.read").await?;
        let key = uuid_param("connectionId", &key)?;
        let required: bool = sqlx::query_scalar(
            "SELECT delegation_required FROM connections WHERE id=$1::text::uuid",
        )
        .bind(&key)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
        let items = parsed(
            sqlx::query_scalar(delegations!(
                "WHERE connection_id=$1::text::uuid ORDER BY created_at, id"
            ))
            .bind(&key)
            .fetch_all(&mut *ctx.tx)
            .await?,
        )?;
        ctx.tx.commit().await?;
        Ok(Entity(json!({"delegationRequired":required,"items":items})).into_response())
    }
    .await
    .unwrap_or_else(|e: Problem| e.response(&id))
}

/// `POST /v1/connections/{id}/delegations`: the caller attaches their own credential reference.
pub(super) async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    let rid = id.clone();
    async move {
        let mut ctx = scope(&app, req.headers(), None, "run.start").await?;
        let key = uuid_param("connectionId", &key)?;
        let obj = input::object(&req)?;
        let mut errors = vec![];
        let reference = obj.get("credentialRef").and_then(Value::as_str).filter(|r| {
            r.strip_prefix("env:")
                .or_else(|| r.strip_prefix("vault:"))
                .is_some_and(|n| {
                    (3..=64).contains(&n.len())
                        && n.as_bytes()[0].is_ascii_uppercase()
                        && n.bytes()
                            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
                })
        });
        if reference.is_none() {
            errors.push(issue(
                "credentialRef",
                "Invalid string: must match pattern /^(env|vault):[A-Z][A-Z0-9_]{2,63}$/",
            ));
        }
        let label = match obj.get("accountLabel") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) if (1..=200).contains(&s.trim().chars().count()) => {
                Some(s.trim().to_owned())
            }
            Some(_) => {
                errors.push(issue("accountLabel", "Expected 1 to 200 characters"));
                None
            }
        };
        input::check_keys(obj, &["credentialRef", "accountLabel"], &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        let reference = reference.unwrap_or_default();
        let row: Option<(String, String, String, Option<String>)> = sqlx::query_as(
            "SELECT company_id::text,provider,status,credential_ref FROM connections WHERE id=$1::text::uuid FOR SHARE",
        )
        .bind(&key)
        .fetch_optional(&mut *ctx.tx)
        .await?;
        let (company, provider, status, shared) = row.ok_or(Problem::Missing)?;
        if provider != "http" {
            return Err(Problem::ResourceConflict(
                "Only REST connections are brokered; delegation applies to them.",
            ));
        }
        if status == "revoked" {
            return Err(Problem::ResourceConflict("This connection is revoked."));
        }
        let shared_elsewhere: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM connections WHERE credential_ref=$1)",
        )
        .bind(reference)
        .fetch_one(&mut *ctx.tx)
        .await?;
        if shared.as_deref() == Some(reference) || shared_elsewhere {
            return Err(Problem::CodedConflict(
                "delegation_credential_conflict",
                "That reference is a connection's shared credential; attach your own.".into(),
                None,
            ));
        }
        sqlx::query("SAVEPOINT delegation").execute(&mut *ctx.tx).await?;
        let inserted = sqlx::query_scalar::<_, String>("INSERT INTO connection_delegations (tenant_id,company_id,connection_id,user_id,credential_ref,account_label)
            VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6) RETURNING id::text")
            .bind(&ctx.tenant).bind(&company).bind(&key).bind(&ctx.user).bind(reference).bind(label.as_deref())
            .fetch_one(&mut *ctx.tx).await;
        let delegation = match inserted {
            Ok(d) => d,
            Err(e) if e.as_database_error().is_some_and(|d| d.is_unique_violation()) => {
                sqlx::query("ROLLBACK TO SAVEPOINT delegation").execute(&mut *ctx.tx).await?;
                let mine: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM connection_delegations WHERE connection_id=$1::text::uuid AND user_id=$2::text::uuid AND status='active')")
                    .bind(&key).bind(&ctx.user).fetch_one(&mut *ctx.tx).await?;
                return Err(if mine {
                    Problem::CodedConflict(
                        "delegation_exists",
                        "You already have an active delegation on this connection; revoke it first.".into(),
                        None,
                    )
                } else {
                    Problem::CodedConflict(
                        "delegation_credential_conflict",
                        "That reference is already delegated by someone; attach your own.".into(),
                        None,
                    )
                });
            }
            Err(e) => return Err(e.into()),
        };
        Change {
            tenant: &ctx.tenant,
            user: &ctx.user,
            id: &id,
            key: &delegation,
            kind: "connection_delegation",
            version: 1,
        }
        .record(
            &mut ctx.tx,
            "connection_delegation.created",
            "ConnectionDelegationCreated",
            json!({"connectionId":key,"credentialRef":reference,"accountLabel":label}),
            json!({"id":delegation,"connectionId":key}),
        )
        .await?;
        let dto = view(&mut ctx.tx, &delegation).await?;
        ctx.tx.commit().await?;
        Ok(tagged(StatusCode::CREATED, dto))
    }
    .await
    .unwrap_or_else(|e: Problem| e.response(&rid))
}

/// `POST /v1/connection-delegations/{id}/revoke`: the delegator or an owner/admin, with If-Match.
pub(super) async fn revoke(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    let rid = id.clone();
    async move {
        let mut ctx = scope(&app, req.headers(), None, "run.start").await?;
        let key = uuid_param("delegationId", &key)?;
        let expected = write::expected(req.headers())?;
        if let Some(obj) = req
            .extensions()
            .get::<crate::request::JsonBody>()
            .and_then(|b| b.0.as_object())
        {
            let mut errors = vec![];
            input::check_keys(obj, &[], &mut errors);
            if !errors.is_empty() {
                return Err(input::invalid(errors));
            }
        }
        let row: Option<(i32, String, String)> = sqlx::query_as(
            "SELECT version,status,user_id::text FROM connection_delegations WHERE id=$1::text::uuid FOR UPDATE",
        )
        .bind(&key)
        .fetch_optional(&mut *ctx.tx)
        .await?;
        let (version, status, owner) = row.ok_or(Problem::Missing)?;
        if owner != ctx.user && !matches!(ctx.role.as_str(), "owner" | "admin") {
            return Err(Problem::Forbidden);
        }
        if i64::from(version) != expected {
            return Err(Problem::PreconditionFailed(
                "If-Match does not match the current version.",
                Some(version),
            ));
        }
        if status != "active" {
            return Err(Problem::CodedConflict(
                "delegation_unavailable",
                "The delegation is already revoked; nothing was recorded.".into(),
                None,
            ));
        }
        let changed = sqlx::query("UPDATE connection_delegations SET status='revoked',revoked_by=$2::text::uuid WHERE id=$1::text::uuid")
            .bind(&key).bind(&ctx.user).execute(&mut *ctx.tx).await?;
        if changed.rows_affected() != 1 {
            return Err(Problem::Forbidden);
        }
        Change {
            tenant: &ctx.tenant,
            user: &ctx.user,
            id: &id,
            key: &key,
            kind: "connection_delegation",
            version: version + 1,
        }
        .record(
            &mut ctx.tx,
            "connection_delegation.revoked",
            "ConnectionDelegationRevoked",
            json!({"userId":owner}),
            json!({"id":key}),
        )
        .await?;
        let dto = view(&mut ctx.tx, &key).await?;
        ctx.tx.commit().await?;
        Ok(tagged(StatusCode::OK, dto))
    }
    .await
    .unwrap_or_else(|e: Problem| e.response(&rid))
}
