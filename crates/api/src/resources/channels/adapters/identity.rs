//! Data access for the provider-scoped transport identity of migration 0235 (ADR-0241 Part 1):
//! `channel_accounts`, `channel_external_ids` (through `public.channel_external_ref`),
//! `channel_inbound_receipts` and the provider/account columns of `channel_binding_challenges`.
//! Every query runs inside a tenant-scoped transaction (`scope` or `service_scope`); RLS decides
//! what is visible.
//!
//! Resolving an ingress endpoint to its tenant before any tenant context exists uses
//! `auth.channel_account_endpoint_target(text, uuid)` (migration 0244, ADR-0241 amendment): the
//! exact non-Telegram provider and account, credential references only.
//!
//! Changes to an account's credentials or verified identity and the approval of a claim on that
//! account are serialized by [`lock_account`], so an approval always compares the reviewed
//! account version with the one it commits under.
use super::Provider;
use crate::http::Problem;
use crate::resources::Tx;
use serde_json::Value;
use sqlx::Row;

pub(in crate::resources::channels) struct Account {
    pub id: String,
    pub status: String,
    pub external: Option<String>,
    pub display: Option<String>,
    pub refs: Vec<String>,
    pub version: i32,
    pub updated_at: String,
}

macro_rules! account_sql {
    ($tail:literal) => {
        concat!(
            r#"SELECT id::text, status, external_account_id, display_name,
       credential_refs::text AS refs, version,
       to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated_at
  FROM channel_accounts WHERE company_id=$1::text::uuid AND provider=$2"#,
            $tail
        )
    };
}

fn account_of(r: &sqlx::postgres::PgRow) -> Result<Account, Problem> {
    let refs: String = r.try_get("refs")?;
    Ok(Account {
        id: r.try_get("id")?,
        status: r.try_get("status")?,
        external: r.try_get("external_account_id")?,
        display: r.try_get("display_name")?,
        refs: serde_json::from_str(&refs).map_err(|_| Problem::Internal)?,
        version: r.try_get("version")?,
        updated_at: r.try_get("updated_at")?,
    })
}

/// The company's account for a provider, as the caller may see it.
pub(in crate::resources::channels) async fn account(
    tx: &mut Tx,
    company: &str,
    provider: Provider,
    lock: bool,
) -> Result<Option<Account>, Problem> {
    let sql = if lock {
        account_sql!(" FOR UPDATE")
    } else {
        account_sql!("")
    };
    sqlx::query(sql)
        .bind(company)
        .bind(provider.as_str())
        .fetch_optional(&mut **tx)
        .await?
        .as_ref()
        .map(account_of)
        .transpose()
}

/// Serialize credential and identity changes of one account with approvals of its claims.
pub(in crate::resources::channels) async fn lock_account(
    tx: &mut Tx,
    account: &str,
) -> Result<(), Problem> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('channel_account:' || $1, 0))")
        .bind(account)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

/// Create the account (`None` current version) or replace its references. New references
/// always leave the account unverified until a credential check passes again.
pub(in crate::resources::channels) async fn save_refs(
    tx: &mut Tx,
    tenant: &str,
    company: &str,
    provider: Provider,
    current: Option<&Account>,
    refs: &[String],
) -> Result<(), Problem> {
    let refs = Value::from(refs.to_vec()).to_string();
    let written =
        match current {
            None => sqlx::query(
                "INSERT INTO channel_accounts (tenant_id, company_id, provider, credential_refs,
                    created_by)
                 VALUES ($1::text::uuid,$2::text::uuid,$3,$4::jsonb,auth.current_user_id())",
            )
            .bind(tenant)
            .bind(company)
            .bind(provider.as_str())
            .bind(&refs)
            .execute(&mut **tx)
            .await,
            Some(a) => {
                lock_account(tx, &a.id).await?;
                sqlx::query(
                    "UPDATE channel_accounts SET credential_refs=$2::jsonb, status='unverified',
                    version=version+1, updated_at=now()
                  WHERE id=$1::text::uuid",
                )
                .bind(&a.id)
                .bind(&refs)
                .execute(&mut **tx)
                .await
            }
        };
    written.map_err(|e| match e.as_database_error().and_then(|d| d.code()) {
        Some(c) if c == "23505" => {
            Problem::PreconditionFailed("The channel account changed since you opened it.", None)
        }
        _ => Problem::from(e),
    })?;
    Ok(())
}

/// Record a passing credential check: the provider's own account ID and name.
pub(in crate::resources::channels) async fn mark_verified(
    tx: &mut Tx,
    account: &str,
    external: &str,
    display: Option<&str>,
) -> Result<(), Problem> {
    lock_account(tx, account).await?;
    sqlx::query(
        "UPDATE channel_accounts SET status='verified', external_account_id=$2, display_name=$3,
            version=version+1, updated_at=now()
          WHERE id=$1::text::uuid",
    )
    .bind(account)
    .bind(external)
    .bind(display)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// Record a failing credential check: the account no longer counts as verified.
pub(in crate::resources::channels) async fn mark_unverified(
    tx: &mut Tx,
    account: &str,
) -> Result<(), Problem> {
    lock_account(tx, account).await?;
    sqlx::query(
        "UPDATE channel_accounts SET status='unverified', version=version+1, updated_at=now()
          WHERE id=$1::text::uuid AND status='verified'",
    )
    .bind(account)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub(in crate::resources::channels) async fn has_active_bindings(
    tx: &mut Tx,
    account: &str,
) -> Result<bool, Problem> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM channel_bindings WHERE account_id=$1::text::uuid AND status='active')",
    )
    .bind(account)
    .fetch_one(&mut **tx)
    .await?)
}

/// The provider conversation ID of an active binding of this account.
pub(in crate::resources::channels) async fn bound_conversation(
    tx: &mut Tx,
    account: &str,
    binding: &str,
) -> Result<Option<String>, Problem> {
    Ok(sqlx::query_scalar(
        "SELECT x.external_id FROM channel_bindings b
           JOIN channel_external_ids x ON x.tenant_id=b.tenant_id AND x.id=b.conversation_ref_id
          WHERE b.id=$2::text::uuid AND b.account_id=$1::text::uuid AND b.status='active'",
    )
    .bind(account)
    .bind(binding)
    .fetch_optional(&mut **tx)
    .await?)
}

/// An ingress endpoint (the account ID) resolved without tenant context.
pub(in crate::resources::channels) struct Target {
    pub tenant: String,
    pub company: String,
    pub account: String,
    pub external: Option<String>,
    pub refs: Vec<String>,
    pub verified: bool,
}

pub(in crate::resources::channels) async fn endpoint_target(
    tx: &mut Tx,
    provider: Provider,
    endpoint: &str,
) -> Result<Option<Target>, Problem> {
    let row = sqlx::query(
        "SELECT tenant_id::text, company_id::text, account_id::text, external_account_id,
                credential_refs::text AS refs, status
           FROM auth.channel_account_endpoint_target($1, $2::text::uuid)",
    )
    .bind(provider.as_str())
    .bind(endpoint)
    .fetch_optional(&mut **tx)
    .await?;
    row.map(|r| -> Result<Target, Problem> {
        let refs: String = r.try_get("refs")?;
        Ok(Target {
            tenant: r.try_get("tenant_id")?,
            company: r.try_get("company_id")?,
            account: r.try_get("account_id")?,
            external: r.try_get("external_account_id")?,
            refs: serde_json::from_str(&refs).map_err(|_| Problem::Internal)?,
            verified: r.try_get::<&str, _>("status")? == "verified",
        })
    })
    .transpose()
}

/// The opaque reference of one external actor or conversation of an account.
pub(in crate::resources::channels) async fn external_ref(
    tx: &mut Tx,
    company: &str,
    account: &str,
    kind: &str,
    external: &str,
) -> Result<String, Problem> {
    Ok(sqlx::query_scalar(
        "SELECT public.channel_external_ref($1::text::uuid,$2::text::uuid,$3,$4)::text",
    )
    .bind(company)
    .bind(account)
    .bind(kind)
    .bind(external)
    .fetch_one(&mut **tx)
    .await?)
}

/// A content-free inbound receipt; `false` when this event was already received.
#[allow(clippy::too_many_arguments)]
pub(in crate::resources::channels) async fn receipt(
    tx: &mut Tx,
    tenant: &str,
    company: &str,
    account: &str,
    event: &str,
    actor: Option<&str>,
    conversation: Option<&str>,
    disposition: &str,
) -> Result<bool, Problem> {
    let inserted: Option<i32> = sqlx::query_scalar(
        "INSERT INTO channel_inbound_receipts (tenant_id, company_id, account_id, external_event_id,
            actor_ref_id, conversation_ref_id, disposition)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5::text::uuid,$6::text::uuid,$7)
         ON CONFLICT DO NOTHING RETURNING 1",
    )
    .bind(tenant)
    .bind(company)
    .bind(account)
    .bind(event)
    .bind(actor)
    .bind(conversation)
    .bind(disposition)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(inserted.is_some())
}

/// Whether this event was already received for the account.
pub(in crate::resources::channels) async fn received(
    tx: &mut Tx,
    account: &str,
    event: &str,
) -> Result<bool, Problem> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM channel_inbound_receipts
            WHERE account_id=$1::text::uuid AND external_event_id=$2)",
    )
    .bind(account)
    .bind(event)
    .fetch_one(&mut **tx)
    .await?)
}

/// Claim an open challenge of this account by its code with the verified actor and
/// conversation. The code is one-use: claiming clears it.
pub(in crate::resources::channels) async fn claim(
    tx: &mut Tx,
    provider: Provider,
    account: &str,
    code_hash: &str,
    actor: &str,
    conversation: &str,
    display: Option<&str>,
) -> Result<Option<String>, Problem> {
    Ok(sqlx::query_scalar(
        "UPDATE channel_binding_challenges SET state='claimed', code_hash=NULL, claimed_at=now(),
            claimed_actor_ref_id=$4::text::uuid, claimed_conversation_ref_id=$5::text::uuid,
            external_display=$6
          WHERE provider=$1 AND account_id=$2::text::uuid AND code_hash=$3 AND state='pending'
            AND expires_at > now()
         RETURNING id::text",
    )
    .bind(provider.as_str())
    .bind(account)
    .bind(code_hash)
    .bind(actor)
    .bind(conversation)
    .bind(display)
    .fetch_optional(&mut **tx)
    .await?)
}
