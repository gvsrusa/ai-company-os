//! `GET /v1/worker-pools/{pool_id}/installations/{installation_id}/cli-inventory`: what one
//! installation last reported, for owners and admins (`policy.manage`; the table's RLS also
//! admits only them). Freshness, availability, certification and eligibility are derived here,
//! from the current pool and installation, on every read; nothing a worker reported decides them.
use super::CATALOG;
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    resources::{scope, uuid_param},
};
use axum::{
    extract::{Extension, Path, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::Row;
use std::collections::HashMap;

const INSTALLATION: &str = r#"SELECT i.status, p.status AS pool_status,
    coalesce(i.status='active' AND p.status='active'
             AND i.last_seen_at>now()-interval '120 seconds',false) AS online,
    to_char(i.last_seen_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS seen,
    to_char(now() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS checked
    FROM worker_installations i JOIN worker_pools p ON p.tenant_id=i.tenant_id AND p.id=i.pool_id
    WHERE i.pool_id=$1::text::uuid AND i.id=$2::text::uuid"#;

const LATEST: &str = r#"SELECT report_id::text AS report, sequence, expires_at>now() AS fresh,
    to_char(observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS observed,
    to_char(received_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS received,
    to_char(expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS expires,
    observations::text AS observations
    FROM installation_cli_reports
    WHERE pool_id=$1::text::uuid AND installation_id=$2::text::uuid
    ORDER BY sequence DESC LIMIT 1"#;

/// Each probe's two latest detections (the latest successful observation, and the one before it
/// to tell whether the executable was replaced), newest first.
const DETECTIONS: &str = r#"SELECT p.probe, d.report_id::text AS report,
    to_char(d.received_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS received,
    to_char(d.expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS expires,
    d.obs->>'version' AS version, d.obs->>'executableSha256' AS sha
    FROM unnest($3::text[]) WITH ORDINALITY AS p(probe, n)
    CROSS JOIN LATERAL (
      SELECT r.report_id, r.received_at, r.expires_at, r.sequence, o AS obs
        FROM installation_cli_reports r CROSS JOIN LATERAL jsonb_array_elements(r.observations) o
       WHERE r.pool_id=$1::text::uuid AND r.installation_id=$2::text::uuid
         AND o->>'probe'=p.probe AND o->>'status'='detected'
       ORDER BY r.sequence DESC LIMIT 2) d
    ORDER BY p.n, d.sequence DESC"#;

/// What a reader may conclude about one backend now. Only a fresh observation in the latest
/// report of an active, online installation of an active pool says `detected`.
pub(super) fn state(
    pool_active: bool,
    installation_active: bool,
    online: bool,
    report: Option<bool>,
    status: Option<&str>,
) -> &'static str {
    if !pool_active || !installation_active {
        return "revoked";
    }
    let (Some(fresh), Some(status)) = (report, status) else {
        return "neverProbed";
    };
    if !online {
        return "offline";
    }
    if !fresh {
        return "stale";
    }
    match status {
        "detected" => "detected",
        "missing" => "missing",
        "timedOut" => "timedOut",
        "unsupportedProbe" => "unsupportedProbe",
        _ => "failed",
    }
}

/// ADR-0229: a current (unrevoked) certified tuple of this installation. None exists until a
/// live certification passes.
const CERTIFIED: &str = r#"SELECT t.probe, t.binary_version, t.executable_sha256
    FROM harness_certified_tuples t
    WHERE t.pool_id=$1::text::uuid AND t.installation_id=$2::text::uuid
      AND NOT EXISTS (SELECT 1 FROM harness_tuple_revocations r
                       WHERE r.tenant_id=t.tenant_id AND r.tuple_id=t.id)"#;

/// ADR-0045/0229: launch stays unavailable for every tuple while live harness execution is
/// disabled (`harness_certification::LIVE_DISABLED`), certified or not.
const LIVE_HARNESS_EXECUTION: bool = false;

pub(super) async fn read(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((pool, installation)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "policy.manage").await?;
        let pool = uuid_param("poolId", &pool)?;
        let installation = uuid_param("installationId", &installation)?;
        let row = sqlx::query(INSTALLATION)
            .bind(&pool)
            .bind(&installation)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .ok_or(Problem::Missing)?;
        let installation_status: &str = row.try_get("status")?;
        let pool_status: &str = row.try_get("pool_status")?;
        let online: bool = row.try_get("online")?;
        let latest = sqlx::query(LATEST)
            .bind(&pool)
            .bind(&installation)
            .fetch_optional(&mut *ctx.tx)
            .await?;
        let probes: Vec<&str> = CATALOG.iter().map(|(p, _)| *p).collect();
        let mut detections: HashMap<String, Vec<Value>> = HashMap::new();
        for d in sqlx::query(DETECTIONS)
            .bind(&pool)
            .bind(&installation)
            .bind(&probes)
            .fetch_all(&mut *ctx.tx)
            .await?
        {
            detections
                .entry(d.try_get("probe")?)
                .or_default()
                .push(json!({
                    "version": d.try_get::<&str, _>("version")?,
                    "executableSha256": d.try_get::<&str, _>("sha")?,
                    "reportId": d.try_get::<&str, _>("report")?,
                    "receivedAt": d.try_get::<&str, _>("received")?,
                    "expiresAt": d.try_get::<&str, _>("expires")?,
                }));
        }
        let (report, entries) = match &latest {
            Some(r) => {
                let observations: Vec<Value> = serde_json::from_str(r.try_get("observations")?)
                    .map_err(|_| Problem::Internal)?;
                (
                    Some(json!({
                        "reportId": r.try_get::<&str, _>("report")?,
                        "sequence": r.try_get::<i64, _>("sequence")?,
                        "observedAt": r.try_get::<&str, _>("observed")?,
                        "receivedAt": r.try_get::<&str, _>("received")?,
                        "expiresAt": r.try_get::<&str, _>("expires")?,
                        "fresh": r.try_get::<bool, _>("fresh")?,
                    })),
                    observations,
                )
            }
            None => (None, Vec::new()),
        };
        let certified_tuples: Vec<(String, String, String)> = sqlx::query_as(CERTIFIED)
            .bind(&pool)
            .bind(&installation)
            .fetch_all(&mut *ctx.tx)
            .await?;
        let fresh = report.as_ref().and_then(|r| r["fresh"].as_bool());
        let backends: Vec<Value> = CATALOG
            .iter()
            .map(|(probe, name)| {
                let entry = entries.iter().find(|o| o["probe"] == *probe);
                let status = entry.and_then(|o| o["status"].as_str());
                let state = state(
                    pool_status == "active",
                    installation_status == "active",
                    online,
                    fresh,
                    status,
                );
                let latest = match (entry, &report) {
                    (Some(o), Some(r)) => json!({
                        "status": o["status"],
                        "version": o["version"],
                        "executableSha256": o["executableSha256"],
                        "failure": o["failure"],
                        "reportId": r["reportId"],
                        "receivedAt": r["receivedAt"],
                        "expiresAt": r["expiresAt"],
                    }),
                    _ => Value::Null,
                };
                let found = detections.remove(*probe).unwrap_or_default();
                let replaced = found.len() == 2
                    && found[0]["executableSha256"] != found[1]["executableSha256"];
                // Certified only for the binary detected now: another version or executable
                // than the certified one has drifted and is not certified.
                let certified = state == "detected"
                    && certified_tuples.iter().any(|(p, v, sha)| {
                        p == probe
                            && entry.is_some_and(|o| {
                                o["version"] == v.as_str() && o["executableSha256"] == sha.as_str()
                            })
                    });
                json!({
                    "probe": probe,
                    "name": name,
                    "state": state,
                    "latest": latest,
                    "lastDetected": found.into_iter().next(),
                    "executableReplaced": replaced,
                    "compatibleRunner": null,
                    "certified": certified,
                    "eligibleNow": certified && LIVE_HARNESS_EXECUTION,
                })
            })
            .collect();
        let body = json!({
            "poolId": pool,
            "installationId": installation,
            "poolStatus": pool_status,
            "installationStatus": installation_status,
            "online": online,
            "lastSeenAt": row.try_get::<Option<&str>, _>("seen")?,
            "checkedAt": row.try_get::<&str, _>("checked")?,
            "latestReport": report,
            "backends": backends,
        });
        ctx.tx.commit().await?;
        Ok(Entity(body).into_response())
    }
    .await;
    result.unwrap_or_else(|p: Problem| p.response(&id))
}

#[cfg(test)]
mod tests {
    use super::state;

    #[test]
    fn only_a_fresh_attributable_observation_is_detected() {
        assert_eq!(
            state(true, true, true, Some(true), Some("detected")),
            "detected"
        );
        // Expiry, an offline host and revocation keep the observation but not availability.
        assert_eq!(
            state(true, true, true, Some(false), Some("detected")),
            "stale"
        );
        assert_eq!(
            state(true, true, false, Some(true), Some("detected")),
            "offline"
        );
        assert_eq!(
            state(true, false, true, Some(true), Some("detected")),
            "revoked"
        );
        assert_eq!(
            state(false, true, true, Some(true), Some("detected")),
            "revoked"
        );
        assert_eq!(state(true, true, true, None, None), "neverProbed");
        assert_eq!(state(true, false, false, None, None), "revoked");
        assert_eq!(
            state(true, true, true, Some(true), Some("missing")),
            "missing"
        );
        assert_eq!(
            state(true, true, true, Some(true), Some("timedOut")),
            "timedOut"
        );
        assert_eq!(
            state(true, true, true, Some(true), Some("failed")),
            "failed"
        );
        assert_eq!(
            state(true, true, true, Some(true), Some("unsupportedProbe")),
            "unsupportedProbe"
        );
    }

    #[test]
    fn nothing_is_eligible_while_live_harness_execution_is_disabled() {
        const { assert!(!super::LIVE_HARNESS_EXECUTION) };
    }
}
