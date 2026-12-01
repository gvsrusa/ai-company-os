//! ADR-0204: the runtime components retired by the operator, read before a sandboxed job starts,
//! and the components that executed one, recorded by the worker for its own run.
use super::Tx;
use aicos_api_core::envelope::WorkEnvelope;
use aicos_sandbox::runtime::{KINDS, Refusal, Retirement, retired};
use serde_json::Value;

/// The retirements in force (platform-wide; readable by the worker role).
pub(crate) async fn retirements(tx: &mut Tx) -> Result<Vec<Retirement>, sqlx::Error> {
    let rows: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT kind, version, reason FROM runtime_retirements WHERE unretired_at IS NULL ORDER BY kind, version",
    )
    .fetch_all(&mut **tx)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(kind, version, reason)| Retirement {
            kind,
            version,
            reason,
        })
        .collect())
}

/// The components a sandbox result reports (`runtime.components`), keeping only well-formed
/// entries of known kinds, at most one per kind.
pub(crate) fn components(sandbox: &Value) -> Vec<aicos_sandbox::runtime::Component> {
    let mut out: Vec<aicos_sandbox::runtime::Component> = Vec::new();
    for c in sandbox["runtime"]["components"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default()
        .iter()
        .take(16)
    {
        let (Some(kind), Some(version)) = (c["kind"].as_str(), c["version"].as_str()) else {
            continue;
        };
        if !KINDS.contains(&kind)
            || !(1..=300).contains(&version.chars().count())
            || version.chars().any(char::is_control)
            || out.iter().any(|o| o.kind == kind)
        {
            continue;
        }
        out.push(aicos_sandbox::runtime::Component {
            kind: kind.into(),
            version: version.into(),
        });
    }
    out
}

/// Record what executed the sandboxed job of tool call `seq` (idempotent per run, call and
/// kind). Returns the refusal when one of them is retired: a private worker that ran on a
/// retired component (one too old to know the list, say) gets no result recorded for it.
pub(crate) async fn record(
    tx: &mut Tx,
    scope: &WorkEnvelope,
    company: &str,
    seq: i32,
    executor: &str,
    sandbox: &Value,
) -> Result<Option<String>, sqlx::Error> {
    let found = components(sandbox);
    for c in &found {
        sqlx::query(
            "INSERT INTO run_runtime_components (tenant_id, company_id, run_id, seq, executor, kind, version)
             VALUES ($1::text::uuid, $2::text::uuid, $3::text::uuid, $4, $5, $6, $7)
             ON CONFLICT (tenant_id, run_id, seq, kind) DO NOTHING",
        )
        .bind(&scope.tenant_id)
        .bind(company)
        .bind(&scope.run_id)
        .bind(seq)
        .bind(executor)
        .bind(&c.kind)
        .bind(&c.version)
        .execute(&mut **tx)
        .await?;
    }
    let list = retirements(tx).await?;
    Ok(retired(&found, &list).map(|r| Refusal::Retired(r.clone()).message()))
}
