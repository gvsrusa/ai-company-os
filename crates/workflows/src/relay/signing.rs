use super::{Relay, Tx, service_tx};
use anyhow::Result;
use sqlx::Row;
use std::env;
use zeroize::Zeroizing;

const UNAVAILABLE: &str = "the signing secret is not available to the relay";

impl Relay {
    pub(super) async fn signing_key(
        &self,
        tx: &mut Tx,
        tenant: &str,
        company: &str,
        reference: &str,
    ) -> Result<Result<Zeroizing<String>, String>> {
        if let Some(key) = reference.strip_prefix("env:") {
            let tenant_prefix = format!("T_{}_", tenant.replace('-', "").to_uppercase());
            let shared = env::var("SHARED_SECRET_REFS").unwrap_or_default();
            if valid_name(key)
                && (key.starts_with(&tenant_prefix)
                    || shared.split(',').any(|r| r.trim() == reference))
                && let Ok(value) = env::var(key)
                && !value.is_empty()
            {
                return Ok(Ok(Zeroizing::new(value)));
            }
            return Ok(Err(UNAVAILABLE.into()));
        }
        let Some(name) = reference
            .strip_prefix("vault:")
            .filter(|name| valid_name(name))
        else {
            return Ok(Err(UNAVAILABLE.into()));
        };
        let unavailable = |reason: &str| format!("the signing secret is not available: {reason}");
        let Some(ring) = self.secrets.as_ref() else {
            return Ok(Err(unavailable(
                "the tenant secret store is not configured on this process",
            )));
        };
        let row = sqlx::query(
            "SELECT version,status,key_version,data_key_ct,value_ct FROM tenant_secrets
             WHERE tenant_id=$1::text::uuid AND company_id=$2::text::uuid AND name=$3",
        )
        .bind(tenant)
        .bind(company)
        .bind(name)
        .fetch_optional(&mut **tx)
        .await?;
        let Some(row) = row else {
            return Ok(Err(unavailable(&format!(
                "secret {name} does not exist in this company"
            ))));
        };
        let (Some(key_version), Some(key), Some(ciphertext)) = (
            row.try_get::<Option<i32>, _>("key_version")?,
            row.try_get::<Option<&[u8]>, _>("data_key_ct")?,
            row.try_get::<Option<&[u8]>, _>("value_ct")?,
        ) else {
            return Ok(Err(unavailable(&format!(
                "secret {name} was revoked; set a new value to use it again"
            ))));
        };
        if row.try_get::<&str, _>("status")? != "active" {
            return Ok(Err(unavailable(&format!(
                "secret {name} was revoked; set a new value to use it again"
            ))));
        }
        let binding = aicos_vault::Binding {
            tenant,
            company,
            name,
            version: row.try_get("version")?,
        };
        let value = match ring.open_text(&binding, key_version, key, ciphertext) {
            Ok(value) => value,
            Err(aicos_vault::OpenError::MissingKey(version)) => {
                return Ok(Err(unavailable(&format!(
                    "the secret was encrypted with master key version {version}, which this process does not have"
                ))));
            }
            Err(aicos_vault::OpenError::InvalidEnvelope) => {
                return Ok(Err(unavailable(
                    "the secret could not be decrypted (it was altered or moved)",
                )));
            }
        };
        // The network call never holds a lock on the secret. Record usage in a separate context.
        let mark_used = async {
            let (mut inner, _) = service_tx(&self.db, tenant).await?;
            sqlx::query(
                "UPDATE tenant_secrets SET last_used_at=now() WHERE id IN (
                    SELECT id FROM tenant_secrets WHERE company_id=$1::text::uuid AND name=$2
                      AND (last_used_at IS NULL OR last_used_at<now()-interval '1 minute')
                    FOR UPDATE SKIP LOCKED
                )",
            )
            .bind(company)
            .bind(name)
            .execute(&mut *inner)
            .await?;
            inner.commit().await?;
            Ok::<_, anyhow::Error>(())
        };
        if mark_used.await.is_err() {
            eprintln!("Failed to record webhook signing credential use for company {company}");
        }
        Ok(Ok(value))
    }
}

fn valid_name(name: &str) -> bool {
    (3..=64).contains(&name.len())
        && name.as_bytes()[0].is_ascii_uppercase()
        && name
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
}
