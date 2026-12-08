//! `POST /v1/connections/{id}/oauth/revoke`: end a connection's OAuth binding.
//!
//! One transaction fences the connection (`failed`, so no run or approval uses it), revokes its
//! stored tokens (the next credential resolution fails) and records a receipt. Only then is the
//! provider asked to revoke the token (RFC 7009). If that fails, the token to revoke stays sealed
//! under the receipt's own vault binding and the same request retries the cleanup; the receipt
//! shows `pending`, `failed`, `revoked` or `not_supported` and how many attempts were made.
use super::{
    conflict,
    oauth::{error_code, failure_text, receipt_json, receipt_select, revoke_secret, send, target},
};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    identity::user_tx,
    resources::{TenantScope, Tx, change::Change, scope, uuid_param},
};
use aicos_outbound::policy::Policy;
use axum::{
    extract::{Extension, Path, Request, State},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::Row;

const REVOKED: &str = "OAuth authorization was revoked. Authorize again to use this connection.";

fn binding_name(receipt: &str) -> String {
    format!("mcp-oauth-cleanup:{receipt}")
}

pub(super) async fn revoke(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    run(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

/// Open one stored secret's current value (active secrets only).
async fn open(
    app: &App,
    tx: &mut Tx,
    tenant: &str,
    company: &str,
    name: &str,
) -> Result<Option<zeroize::Zeroizing<String>>, Problem> {
    let ring = app.keyring.as_ref().ok_or(Problem::StoreDisabled)?;
    let Some(r) = sqlx::query(
        "SELECT version,value_ct,data_key_ct,key_version FROM tenant_secrets
         WHERE company_id=$1::text::uuid AND name=$2 AND status='active'",
    )
    .bind(company)
    .bind(name)
    .fetch_optional(&mut **tx)
    .await?
    else {
        return Ok(None);
    };
    let value: Vec<u8> = r.try_get("value_ct")?;
    let wrapped: Vec<u8> = r.try_get("data_key_ct")?;
    Ok(ring
        .open_text(
            &aicos_vault::Binding {
                tenant,
                company,
                name,
                version: r.try_get("version")?,
            },
            r.try_get("key_version")?,
            &wrapped,
            &value,
        )
        .ok())
}

async fn run(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let TenantScope {
        mut tx,
        tenant,
        user,
        ..
    } = scope(app, req.headers(), None, "integration.manage").await?;
    let key = uuid_param("connectionId", key)?;
    let ring = app.keyring.as_ref().ok_or(Problem::StoreDisabled)?;
    let t = match target(app, &mut tx, &key, true).await {
        Err(Problem::ResourceConflict("This connection is revoked.")) => None,
        other => Some(other?),
    };
    let grant = sqlx::query(
        "SELECT id::text, company_id::text, client_id, revocation_endpoint, access_secret,
           refresh_secret FROM mcp_oauth_grants
         WHERE connection_id=$1::text::uuid AND status='active' FOR UPDATE",
    )
    .bind(&key)
    .fetch_optional(&mut *tx)
    .await?;
    let receipt_id = if let Some(g) = grant {
        let company: String = g.try_get("company_id")?;
        let access: String = g.try_get("access_secret")?;
        let refresh: Option<String> = g.try_get("refresh_secret")?;
        let endpoint: Option<String> = g.try_get("revocation_endpoint")?;
        // The token the provider should revoke: the refresh token when there is one.
        let mut cleanup = None;
        if endpoint.is_some() {
            if let Some(name) = &refresh
                && let Some(v) = open(app, &mut tx, &tenant, &company, name).await?
            {
                cleanup = Some(("refresh_token", v));
            } else if let Some(v) = open(app, &mut tx, &tenant, &company, &access).await? {
                cleanup = Some(("access_token", v));
            }
        }
        let receipt = uuid::Uuid::new_v4().to_string();
        let sealed = cleanup
            .as_ref()
            .map(|(_, v)| {
                ring.seal(
                    &aicos_vault::Binding {
                        tenant: &tenant,
                        company: &company,
                        name: &binding_name(&receipt),
                        version: 1,
                    },
                    v.as_bytes(),
                )
                .map_err(|_| Problem::Internal)
            })
            .transpose()?;
        let disposition = if cleanup.is_some() {
            "pending"
        } else {
            "not_supported"
        };
        let (ct, kct) = sealed.map(|s| (s.value, s.data_key)).unzip();
        sqlx::query(
            "INSERT INTO mcp_oauth_revocations (id,tenant_id,company_id,connection_id,grant_id,
               requested_by,provider_disposition,completed_at,cleanup_hint,cleanup_ct,cleanup_key_ct,
               cleanup_key_version)
             VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,
               $6::text::uuid,$7,CASE WHEN $7='not_supported' THEN now() END,$8,$9,$10,$11)",
        )
        .bind(&receipt)
        .bind(&tenant)
        .bind(&company)
        .bind(&key)
        .bind(g.try_get::<&str, _>("id")?)
        .bind(&user)
        .bind(disposition)
        .bind(cleanup.as_ref().map(|(h, _)| *h))
        .bind(ct)
        .bind(kct)
        .bind(cleanup.as_ref().map(|_| ring.current()))
        .execute(&mut *tx)
        .await?;
        revoke_secret(&mut tx, &company, &access, &user).await?;
        if let Some(name) = &refresh {
            revoke_secret(&mut tx, &company, name, &user).await?;
        }
        sqlx::query(
            "UPDATE mcp_oauth_grants SET status='revoked',ended_at=now(),ended_by=$2::text::uuid
             WHERE id=$1::text::uuid",
        )
        .bind(g.try_get::<&str, _>("id")?)
        .bind(&user)
        .execute(&mut *tx)
        .await?;
        if t.is_some() {
            sqlx::query(
                "UPDATE connections SET status='failed', last_error=$2 WHERE id=$1::text::uuid",
            )
            .bind(&key)
            .bind(REVOKED)
            .execute(&mut *tx)
            .await?;
        }
        let metadata = json!({"receiptId":receipt,"providerDisposition":disposition});
        let mut payload = metadata.clone();
        payload["id"] = json!(key);
        Change {
            tenant: &tenant,
            user: &user,
            id,
            key: &key,
            kind: "connection",
            version: 1,
        }
        .record(
            &mut tx,
            "connection.oauth_revoked",
            "ConnectionOAuthRevoked",
            metadata,
            payload,
        )
        .await?;
        receipt
    } else {
        // Nothing active: retry the provider cleanup of the latest receipt, if it is unfinished.
        let open: Option<String> = sqlx::query_scalar(
            "SELECT id::text FROM mcp_oauth_revocations WHERE connection_id=$1::text::uuid
               AND provider_disposition IN ('pending','failed') ORDER BY requested_at DESC LIMIT 1",
        )
        .bind(&key)
        .fetch_optional(&mut *tx)
        .await?;
        open.ok_or_else(|| {
            conflict(
                "mcp_oauth_not_authorized",
                "This connection has no OAuth authorization to revoke, and no provider cleanup is outstanding.",
            )
        })?
    };
    tx.commit().await?;
    let policy = t.map_or(
        Policy {
            allow_private: false,
            allow_loopback: false,
        },
        |t| t.policy,
    );
    let receipt = cleanup(app, &tenant, &user, &receipt_id, policy).await?;
    let mut tx = user_tx(app, &user).await?;
    sqlx::query("SELECT set_config('app.tenant_id',$1,true)")
        .bind(&tenant)
        .execute(&mut *tx)
        .await?;
    let status: String =
        sqlx::query_scalar("SELECT status FROM connections WHERE id=$1::text::uuid")
            .bind(&key)
            .fetch_one(&mut *tx)
            .await?;
    tx.commit().await?;
    let mut body = receipt;
    body["connectionStatus"] = json!(status);
    Ok(Entity(body).into_response())
}

/// Ask the provider to revoke the receipt's token, once, and record the outcome.
async fn cleanup(
    app: &App,
    tenant: &str,
    user: &str,
    receipt: &str,
    mut policy: Policy,
) -> Result<Value, Problem> {
    let ring = app.keyring.as_ref().ok_or(Problem::StoreDisabled)?;
    let mut tx = user_tx(app, user).await?;
    sqlx::query("SELECT set_config('app.tenant_id',$1,true)")
        .bind(tenant)
        .execute(&mut *tx)
        .await?;
    let row = sqlx::query(concat!(
        receipt_select!(),
        " WHERE id=$1::text::uuid FOR UPDATE"
    ))
    .bind(receipt)
    .fetch_one(&mut *tx)
    .await?;
    let pending = matches!(
        row.try_get::<&str, _>("provider_disposition")?,
        "pending" | "failed"
    );
    let hint: Option<String> = row.try_get("cleanup_hint")?;
    let (Some(hint), true) = (hint, pending) else {
        let body = receipt_json(&row)?;
        tx.commit().await?;
        return Ok(body);
    };
    let company: String = row.try_get("company_id")?;
    let ct: Vec<u8> = row.try_get("cleanup_ct")?;
    let kct: Vec<u8> = row.try_get("cleanup_key_ct")?;
    let token = ring
        .open_text(
            &aicos_vault::Binding {
                tenant,
                company: &company,
                name: &binding_name(receipt),
                version: 1,
            },
            row.try_get("cleanup_key_version")?,
            &kct,
            &ct,
        )
        .map_err(|_| Problem::Internal)?;
    let grant = sqlx::query(
        "SELECT g.client_id, g.revocation_endpoint, c.allow_private_network
           FROM mcp_oauth_grants g JOIN connections c ON c.tenant_id=g.tenant_id AND c.id=g.connection_id
          WHERE g.id=$1::text::uuid",
    )
    .bind(row.try_get::<&str, _>("grant_id")?)
    .fetch_one(&mut *tx)
    .await?;
    // A revoked connection still reaches its own provider under the policy it was created with.
    if app.loopback_integrations && grant.try_get::<bool, _>("allow_private_network")? {
        policy = Policy {
            allow_private: true,
            allow_loopback: true,
        };
    }
    let endpoint: String = grant
        .try_get::<Option<String>, _>("revocation_endpoint")?
        .ok_or(Problem::Internal)?;
    // Do not hold the row lock across the network call; a concurrent retry waits on the update.
    tx.commit().await?;
    let form = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("token", &token)
        .append_pair("token_type_hint", &hint)
        .append_pair("client_id", grant.try_get("client_id")?)
        .finish();
    let outcome = send(app, policy, "POST", &endpoint, Some(form)).await;
    let (disposition, error) = match outcome {
        Ok((200, _)) => ("revoked", None),
        Ok((status, body)) => (
            "failed",
            Some(match error_code(&body) {
                Some(c) => format!("the revocation endpoint answered HTTP {status} ({c})"),
                None => format!("the revocation endpoint answered HTTP {status}"),
            }),
        ),
        Err(e) => (
            "failed",
            Some(format!("the revocation endpoint was {}", failure_text(&e))),
        ),
    };
    let mut tx = user_tx(app, user).await?;
    sqlx::query("SELECT set_config('app.tenant_id',$1,true)")
        .bind(tenant)
        .execute(&mut *tx)
        .await?;
    let done = disposition == "revoked";
    sqlx::query(
        "UPDATE mcp_oauth_revocations SET provider_disposition=$2, attempts=least(attempts+1,100),
           last_attempt_at=now(), last_error=$3,
           completed_at=CASE WHEN $4 THEN now() END,
           cleanup_hint=CASE WHEN $4 THEN NULL ELSE cleanup_hint END,
           cleanup_ct=CASE WHEN $4 THEN NULL ELSE cleanup_ct END,
           cleanup_key_ct=CASE WHEN $4 THEN NULL ELSE cleanup_key_ct END,
           cleanup_key_version=CASE WHEN $4 THEN NULL ELSE cleanup_key_version END
         WHERE id=$1::text::uuid AND provider_disposition IN ('pending','failed')",
    )
    .bind(receipt)
    .bind(disposition)
    .bind(error)
    .bind(done)
    .execute(&mut *tx)
    .await?;
    let row = sqlx::query(concat!(receipt_select!(), " WHERE id=$1::text::uuid"))
        .bind(receipt)
        .fetch_one(&mut *tx)
        .await?;
    let body = receipt_json(&row)?;
    tx.commit().await?;
    Ok(body)
}
