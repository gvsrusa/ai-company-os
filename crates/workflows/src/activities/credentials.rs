//! Resolve each endpoint and credential under the signed run's tenant and company scope.
use super::{RunActivities, Tx};
use aicos_api_core::envelope::WorkEnvelope;
use serde_json::{Value, json};
use sqlx::Row;
use std::{env, sync::Arc};
use temporalio_sdk::activities::ActivityError;

pub(super) fn keyring() -> anyhow::Result<Option<Arc<aicos_vault::Keyring>>> {
    let spec = env::var("SECRET_STORE_MASTER_KEY_REF").unwrap_or_default();
    if spec.trim().is_empty() {
        return Ok(None);
    }
    let local = matches!(env::var("NODE_ENV").as_deref(), Ok("development" | "test"));
    Ok(Some(Arc::new(aicos_vault::Keyring::parse(
        &spec,
        local,
        |k| env::var(k).ok(),
    )?)))
}

pub async fn endpoint(tx: &mut Tx, company: &str, route: &str) -> Result<Value, ActivityError> {
    let Some((alias, _)) = route
        .strip_prefix("openai-compatible:")
        .and_then(|r| r.split_once(':'))
    else {
        return Ok(Value::Null);
    };
    let value:Option<Value>=sqlx::query_scalar("SELECT jsonb_build_object('alias',alias,'baseUrl',base_url,'credentialRef',credential_ref,
        'pricing',jsonb_build_object('promptPer1kMicros',price_per_1k_prompt_micros,'completionPer1kMicros',price_per_1k_completion_micros),
        'storeCompletions',store_completions,'version',version) FROM model_endpoints WHERE company_id=$1::text::uuid AND alias=$2")
        .bind(company).bind(alias).fetch_optional(&mut **tx).await?;
    Ok(value.unwrap_or(json!(null)))
}

pub async fn resolve(
    host: &RunActivities,
    tx: &mut Tx,
    scope: &WorkEnvelope,
    company: &str,
    reference: &str,
) -> Result<Result<String, String>, ActivityError> {
    let Some(name) = reference.strip_prefix("vault:").filter(|n| {
        (3..=64).contains(&n.len())
            && n.as_bytes()[0].is_ascii_uppercase()
            && n.bytes()
                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
    }) else {
        return Ok(
            aicos_worker_execution::resolve_env(reference, &scope.tenant_id).map_err(|e| e.message),
        );
    };
    let Some(ring) = &host.secrets else {
        return Ok(Err(
            "the secret store is not configured on this deployment (SECRET_STORE_MASTER_KEY_REF)"
                .into(),
        ));
    };
    let row = sqlx::query(
        "SELECT version,status,key_version,data_key_ct,value_ct FROM tenant_secrets
        WHERE tenant_id=$1::text::uuid AND company_id=$2::text::uuid AND name=$3",
    )
    .bind(&scope.tenant_id)
    .bind(company)
    .bind(name)
    .fetch_optional(&mut **tx)
    .await?;
    let Some(row) = row else {
        return Ok(Err(format!("secret {name} does not exist in this company")));
    };
    let revoked = || {
        Err(format!(
            "secret {name} was revoked; set a new value to use it again"
        ))
    };
    if row.try_get::<&str, _>("status")? != "active" {
        return Ok(revoked());
    }
    let (Some(version), Some(key), Some(ciphertext)) = (
        row.try_get::<Option<i32>, _>("key_version")?,
        row.try_get::<Option<&[u8]>, _>("data_key_ct")?,
        row.try_get::<Option<&[u8]>, _>("value_ct")?,
    ) else {
        return Ok(revoked());
    };
    let binding = aicos_vault::Binding {
        tenant: &scope.tenant_id,
        company,
        name,
        version: row.try_get("version")?,
    };
    let plaintext = match ring.open_text(&binding, version, key, ciphertext) {
        Ok(plaintext) => plaintext,
        Err(aicos_vault::OpenError::MissingKey(v)) => {
            return Ok(Err(format!(
                "the secret was encrypted with master key version {v}, which this process does not have"
            )));
        }
        Err(aicos_vault::OpenError::InvalidEnvelope) => {
            return Ok(Err(
                "the secret could not be decrypted (it was altered or moved)".into(),
            ));
        }
    };
    // Independent best-effort timestamp; a concurrent reader must never wait on our row lock.
    let (host, scope, company, name) = (
        host.clone(),
        scope.clone(),
        company.to_owned(),
        name.to_owned(),
    );
    tokio::spawn(async move {
        let touch = async {
            let mut tx = host.transaction(&scope).await?;
            sqlx::query("UPDATE tenant_secrets SET last_used_at=now() WHERE id IN (SELECT id FROM tenant_secrets WHERE company_id=$1::text::uuid AND name=$2 AND (last_used_at IS NULL OR last_used_at < now()-interval '1 minute') FOR UPDATE SKIP LOCKED)")
            .bind(company).bind(name).execute(&mut *tx).await?;
            tx.commit().await
        };
        if touch.await.is_err() {
            eprintln!("Hosted worker could not record credential use")
        }
    });
    Ok(Ok(plaintext.to_string()))
}
