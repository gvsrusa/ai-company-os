//! Key-group rotation of run and planning model calls (ADR-0225 addendum item 7, migration 0232).
//!
//! An endpoint with a key group is called through its ordered references instead of its single
//! `credential_ref`. Each reference is tried under its own spend-ledger reservation, claimed with
//! a `model_key_run_attempts` row in the same transaction and committed before transmission. A
//! definitive refusal that precedes billable work (401/403 refused credential, 404 not entitled,
//! 429 rate limited) releases only that reservation and the call tries the next reference within
//! the same bound; anything that may have been processed (5xx, deadline, transport failure after
//! sending) keeps the reservation and stops. The destination, model and body never change.
use super::{RunActivities, Tx, credentials};
use aicos_api_core::envelope::WorkEnvelope;
use aicos_models::key_group::{self, Disposition};
use aicos_worker_execution::model::{ModelFailure, ModelRoute};
use sqlx::Row;
use temporalio_sdk::activities::ActivityError;

/// One reference of the group a call tries, in order.
#[derive(Clone, Debug)]
pub struct Reference {
    pub position: i16,
    pub credential_ref: String,
}

/// The key group of the endpoint a route names, as the run-bound worker may read it.
#[derive(Clone, Debug)]
pub struct KeyGroup {
    pub company: String,
    pub group_id: String,
    pub revision: i32,
    pub endpoint_id: String,
    pub endpoint_version: i32,
    /// Enabled members not in a rate-limit backoff, in group order.
    pub references: Vec<Reference>,
    /// Whether any member is enabled (only backoff keeps them out now).
    pub any_enabled: bool,
}

/// The key group of an `openai-compatible:<alias>:<model>` route's endpoint; `None` when the
/// endpoint has no group (its single `credential_ref` path applies unchanged) or the route is not
/// an endpoint route. RLS (0232) limits this to endpoints the current run names.
pub async fn load(
    tx: &mut Tx,
    company: &str,
    route: &str,
) -> Result<Option<KeyGroup>, ActivityError> {
    let Some((alias, _)) = route
        .strip_prefix("openai-compatible:")
        .and_then(|r| r.split_once(':'))
    else {
        return Ok(None);
    };
    let Some(g) = sqlx::query(
        "SELECT g.id::text AS gid,g.revision,e.id::text AS eid,e.version,extract(epoch FROM now())::bigint AS now
           FROM model_endpoints e JOIN model_key_groups g
             ON g.tenant_id=e.tenant_id AND g.company_id=e.company_id AND g.endpoint_id=e.id
          WHERE e.company_id=$1::text::uuid AND e.alias=$2",
    )
    .bind(company)
    .bind(alias)
    .fetch_optional(&mut **tx)
    .await?
    else {
        return Ok(None);
    };
    let group_id: String = g.try_get("gid")?;
    let revision: i32 = g.try_get("revision")?;
    let now: i64 = g.try_get("now")?;
    let rows = sqlx::query(
        "SELECT m.position,m.credential_ref,m.enabled,extract(epoch FROM b.backoff_until)::bigint AS backoff
           FROM model_key_group_members m
           LEFT JOIN auth.model_key_backoffs($1::text::uuid) b ON b.credential_ref=m.credential_ref
          WHERE m.group_id=$1::text::uuid AND m.group_revision=$2 ORDER BY m.position",
    )
    .bind(&group_id)
    .bind(revision)
    .fetch_all(&mut **tx)
    .await?;
    let mut members = Vec::with_capacity(rows.len());
    let mut refs = Vec::with_capacity(rows.len());
    for r in rows {
        let position: i16 = r.try_get("position")?;
        members.push(key_group::Member {
            position: position as u8,
            enabled: r.try_get("enabled")?,
            backoff_until: r.try_get("backoff")?,
        });
        refs.push(Reference {
            position,
            credential_ref: r.try_get("credential_ref")?,
        });
    }
    let references = key_group::order(&members, now)
        .into_iter()
        .filter_map(|p| refs.iter().find(|r| r.position == i16::from(p)).cloned())
        .collect();
    Ok(Some(KeyGroup {
        company: company.to_owned(),
        group_id,
        revision,
        endpoint_id: g.try_get("eid")?,
        endpoint_version: g.try_get("version")?,
        references,
        any_enabled: members.iter().any(|m| m.enabled),
    }))
}

/// The same route with one reference's credential.
pub fn with_credential(route: &ModelRoute, credential: String) -> ModelRoute {
    ModelRoute {
        provider: route.provider,
        model: route.model.clone(),
        url: route.url.clone(),
        credential: Some(credential),
        priced: route.priced,
        store: route.store,
    }
}

/// Resolve one reference in the run's scope: its secret and the secret's version.
pub async fn resolve(
    host: &RunActivities,
    scope: &WorkEnvelope,
    company: &str,
    reference: &str,
) -> Result<Result<(String, Option<i32>), String>, ActivityError> {
    let mut tx = host.transaction(scope).await?;
    let value = credentials::resolve(host, &mut tx, scope, company, reference).await?;
    let version =
        match &value {
            Ok(_) => sqlx::query_scalar::<_, i32>(
                "SELECT version FROM tenant_secrets WHERE company_id=$1::text::uuid AND name=$2",
            )
            .bind(company)
            .bind(reference.trim_start_matches("vault:"))
            .fetch_optional(&mut *tx)
            .await?,
            Err(_) => None,
        };
    tx.commit().await?;
    Ok(value.map(|v| (v, version)))
}

/// How a failed call through one reference ends that attempt, and whether the call may try the
/// next reference: `(disposition, code, reservation, rotate)`.
pub fn outcome(e: &ModelFailure) -> (Disposition, &'static str, &'static str, bool) {
    match (e.delivery, e.status) {
        ("refused", Some(n)) => {
            let (d, code) = key_group::classify_call_status(n);
            let rotate = matches!(
                d,
                Disposition::InvalidCredential
                    | Disposition::NotEntitled
                    | Disposition::RateLimited
            );
            (d, code, "released", rotate)
        }
        ("refused", None) => (Disposition::Failed, "http_status", "released", false),
        ("not_sent", _) => (Disposition::Unreachable, "unreachable", "released", false),
        _ => (Disposition::Ambiguous, "provider_error", "kept", false),
    }
}

/// Record a reference refused before anything was reserved or sent.
pub async fn refused(
    host: &RunActivities,
    scope: &WorkEnvelope,
    group: &KeyGroup,
    route: &str,
    call_key: &str,
    sequence: i16,
    reference: &Reference,
) -> Result<(), ActivityError> {
    let mut tx = host.transaction(scope).await?;
    sqlx::query(
        "INSERT INTO model_key_run_attempts(tenant_id,company_id,run_id,group_id,group_revision,endpoint_id,
           endpoint_version,route,call_key,sequence,position,credential_ref,state,disposition,code,reservation,finished_at)
         VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6::text::uuid,$7,$8,$9,$10,$11,$12,
           'finished','refused','credential_unavailable','none',now())",
    )
    .bind(&scope.tenant_id)
    .bind(&group.company)
    .bind(&scope.run_id)
    .bind(&group.group_id)
    .bind(group.revision)
    .bind(&group.endpoint_id)
    .bind(group.endpoint_version)
    .bind(route)
    .bind(call_key)
    .bind(sequence)
    .bind(reference.position)
    .bind(&reference.credential_ref)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

/// What one reference's claimed attempt records.
pub struct Claim<'a> {
    pub group: &'a KeyGroup,
    pub route: &'a str,
    pub call_key: &'a str,
    pub sequence: i16,
    pub reference: &'a Reference,
    pub credential_revision: Option<i32>,
    /// The reservation's ledger key (without the run id prefix).
    pub ledger_key: &'a str,
}

/// Claim one reference's attempt in the reserving transaction (before it commits).
pub async fn claim(
    tx: &mut Tx,
    scope: &WorkEnvelope,
    c: Claim<'_>,
) -> Result<String, ActivityError> {
    let Claim {
        group,
        route,
        call_key,
        sequence,
        reference,
        credential_revision,
        ledger_key,
    } = c;
    Ok(sqlx::query_scalar(
        "INSERT INTO model_key_run_attempts(tenant_id,company_id,run_id,group_id,group_revision,endpoint_id,
           endpoint_version,route,call_key,sequence,position,credential_ref,credential_revision,spend_key,
           state,reservation)
         VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6::text::uuid,$7,$8,$9,$10,$11,$12,$13,
           $3||':'||$14,'claimed','held') RETURNING id::text",
    )
    .bind(&scope.tenant_id)
    .bind(&group.company)
    .bind(&scope.run_id)
    .bind(&group.group_id)
    .bind(group.revision)
    .bind(&group.endpoint_id)
    .bind(group.endpoint_version)
    .bind(route)
    .bind(call_key)
    .bind(sequence)
    .bind(reference.position)
    .bind(&reference.credential_ref)
    .bind(credential_revision)
    .bind(ledger_key)
    .fetch_one(&mut **tx)
    .await?)
}

/// Finish a claimed attempt once.
pub async fn finish(
    host: &RunActivities,
    scope: &WorkEnvelope,
    id: &str,
    disposition: Disposition,
    code: Option<&str>,
    reservation: &str,
    failure: Option<&ModelFailure>,
) -> Result<(), ActivityError> {
    let backoff = (disposition == Disposition::RateLimited)
        .then(|| key_group::backoff_secs(failure.and_then(|f| f.retry_after.as_deref())) as i64);
    let mut tx = host.transaction(scope).await?;
    sqlx::query(
        "UPDATE model_key_run_attempts SET state='finished',disposition=$2,code=$3,reservation=$4,
           http_status=$5,retry_after_until=now()+make_interval(secs=>$6),finished_at=now()
         WHERE id=$1::text::uuid AND state='claimed'",
    )
    .bind(id)
    .bind(disposition.as_str())
    .bind(code)
    .bind(reservation)
    .bind(failure.and_then(|f| f.status).map(|s| s as i16))
    .bind(backoff.map(|b| b as f64))
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn failure(delivery: &'static str, status: Option<u16>) -> ModelFailure {
        ModelFailure {
            message: "x".into(),
            transient: false,
            delivery,
            response_id: None,
            status,
            retry_after: None,
        }
    }

    #[test]
    fn only_definitive_pre_billing_refusals_rotate() {
        for (status, d) in [
            (401, Disposition::InvalidCredential),
            (403, Disposition::InvalidCredential),
            (404, Disposition::NotEntitled),
            (429, Disposition::RateLimited),
        ] {
            let (got, _, reservation, rotate) = outcome(&failure("refused", Some(status)));
            assert_eq!(
                (got, reservation, rotate),
                (d, "released", true),
                "{status}"
            );
        }
        let (d, _, r, rotate) = outcome(&failure("refused", Some(400)));
        assert_eq!((d, r, rotate), (Disposition::Failed, "released", false));
        let (d, _, r, rotate) = outcome(&failure("unknown", Some(503)));
        assert_eq!((d, r, rotate), (Disposition::Ambiguous, "kept", false));
        let (d, _, r, rotate) = outcome(&failure("unknown", None));
        assert_eq!((d, r, rotate), (Disposition::Ambiguous, "kept", false));
        let (d, _, r, rotate) = outcome(&failure("not_sent", None));
        assert_eq!(
            (d, r, rotate),
            (Disposition::Unreachable, "released", false)
        );
    }
}
