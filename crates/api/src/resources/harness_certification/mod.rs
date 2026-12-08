//! ADR-0229 (Cowork slice 12): certification of one mediated external harness (Codex CLI
//! `exec --json`, read-only mode, stdio) on an enrolled private installation. Owners and admins
//! read each catalog backend's tuple state, prerequisites, certified tuples and attempts
//! (`read`), record a certification attempt for the binary the installation currently detects
//! (`attempt`) and revoke a certified tuple (`revoke`).
//!
//! Live certification and launch are disabled: the queue 2a isolating runtime and the 2b broker
//! (model and MCP effects, credential cutoff, replacement and drain) are not proven for harness
//! jobs, so every attempt is decided on those checks and recorded as `refused`; the database
//! itself lets the API record nothing else (migration 0212). Detection is never certification
//! (ADR-0220), and ADR-0045's execution restriction holds for every tuple.
mod attempt;
mod read;
mod revoke;
use super::*;
use axum::{
    Router,
    routing::{get, post},
};
use serde_json::{Value, json};
use sqlx::Row;

/// The single adapter, as `crates/worker-execution/src/harness` implements it.
pub(crate) const ADAPTER: &str = "codex_exec";
pub(crate) const ADAPTER_PROBE: &str = "codex";
pub(crate) const ADAPTER_VERSION: &str = "1.0.0";
pub(crate) const PROTOCOL_VERSION: &str = "codex-exec-jsonl/1";
pub(crate) const TRANSPORT: &str = "stdio";
pub(crate) const MODES: [&str; 1] = ["readOnly"];

/// Why live execution is disabled (shown on every read and recorded with every refusal).
pub(crate) const LIVE_DISABLED: &str = "Live harness certification and launch are disabled: no isolating runtime (queue 2a) and no broker mediation of harness model and tool effects, credential cutoff, or replacement and drain (queue 2b) is proven.";

/// The platform-wide proofs a harness test needs (tasks/todo.md 2a/2b). None is met: each is a
/// fixed fact of this build, never inferred from a worker's report. When one is proven, it is
/// recorded here with its qualification record, and its check reports `platform` observation.
const PLATFORM_PROOFS: [(&str, &str); 5] = [
    (
        "isolatingRuntime",
        "No isolating runtime (gVisor runsc, Kata or Firecracker) is qualified for harness jobs (queue 2a).",
    ),
    (
        "brokerModelEffects",
        "The harness's model calls are not mediated by the platform broker (queue 2b).",
    ),
    (
        "brokerToolEffects",
        "The harness's MCP tool calls are not mediated by the platform broker; only scoped REST GET reads are brokered (queue 2b).",
    ),
    (
        "credentialCutoff",
        "Broker cutoff of a stopped grant is not proven for harness jobs, and credentials a customer-managed host holds independently are not cut off by the platform (queue 2b).",
    ),
    (
        "replacementDrain",
        "Canary replacement and drain of a harness binary or runtime are not proven (queue 2b).",
    ),
];

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/worker-pools/{pool_id}/installations/{installation_id}/harness-certification",
            get(read::read),
        )
        .route(
            "/v1/worker-pools/{pool_id}/installations/{installation_id}/harness-certification/attempts",
            post(attempt::create),
        )
        .route(
            "/v1/harness-tuples/{tuple_id}/revocation",
            post(revoke::revoke),
        )
}

/// The installation, its pool, and whether it is online (the same rule as ADR-0220's read).
const INSTALLATION: &str = r#"SELECT i.status, p.status AS pool_status, i.company_id::text AS company,
    coalesce(i.status='active' AND p.status='active'
             AND i.last_seen_at>now()-interval '120 seconds',false) AS online,
    to_char(now() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS checked
    FROM worker_installations i JOIN worker_pools p ON p.tenant_id=i.tenant_id AND p.id=i.pool_id
    WHERE i.pool_id=$1::text::uuid AND i.id=$2::text::uuid"#;

/// The latest report: its freshness and each probe's observation.
const LATEST: &str = r#"SELECT report_id::text AS report, expires_at>now() AS fresh,
    observations::text AS observations
    FROM installation_cli_reports
    WHERE pool_id=$1::text::uuid AND installation_id=$2::text::uuid
    ORDER BY sequence DESC LIMIT 1"#;

/// Each probe's latest detection, current or not.
const DETECTIONS: &str = r#"SELECT DISTINCT ON (o->>'probe') o->>'probe' AS probe,
    r.report_id::text AS report, o->>'version' AS version, o->>'executableSha256' AS sha,
    to_char(r.received_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS received,
    to_char(r.expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS expires
    FROM installation_cli_reports r CROSS JOIN LATERAL jsonb_array_elements(r.observations) o
    WHERE r.pool_id=$1::text::uuid AND r.installation_id=$2::text::uuid
      AND o->>'status'='detected'
    ORDER BY o->>'probe', r.sequence DESC"#;

/// What the installation's latest report says about one probe now.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Inventory {
    /// The installation or its pool is revoked.
    Revoked,
    /// No report, or the probe is not detected in the latest report.
    NotDetected,
    /// The installation is offline or the latest report expired.
    Offline,
    /// Detected, freshly, in the latest report of an online installation.
    Detected { version: String, sha: String },
}

/// A certified tuple of this installation, newest first, as the state derivation needs it.
#[derive(Clone, Debug)]
pub(crate) struct TupleFacts {
    pub(crate) version: String,
    pub(crate) sha: String,
    pub(crate) revoked: bool,
}

/// Is `v` a plain `MAJOR.MINOR.PATCH` version (the form the adapter pins exactly)?
pub(crate) fn plain_version(v: &str) -> bool {
    let parts: Vec<&str> = v.split('.').collect();
    parts.len() == 3
        && parts
            .iter()
            .all(|p| !p.is_empty() && p.len() <= 9 && p.bytes().all(|b| b.is_ascii_digit()))
}

/// The prerequisite checks of a certification test of the detected `probe` binary now.
pub(crate) fn checks(
    pool_active: bool,
    installation_active: bool,
    online: bool,
    detection: Option<(&str, &str, &str)>,
) -> Vec<Value> {
    let mut out = vec![
        json!({"check":"installationActive","met":pool_active && installation_active,
        "observedBy":"platform",
        "detail": if pool_active && installation_active {
            "The installation and its pool are active."
        } else {
            "The installation or its pool is revoked."
        }}),
        json!({"check":"installationOnline","met":online,"observedBy":"platform",
        "detail": if online {
            "The installation sent a heartbeat within the last 120 seconds."
        } else {
            "The installation has not sent a heartbeat within the last 120 seconds."
        }}),
    ];
    out.push(match detection {
        Some((version, _, report)) => json!({"check":"binaryDetected","met":true,
            "observedBy":"customerHost",
            "detail": format!("Codex CLI {version} detected in the installation's current report {report}; the platform did not observe the binary itself.")}),
        None => json!({"check":"binaryDetected","met":false,"observedBy":"customerHost",
            "detail":"The installation's current report does not detect Codex CLI."}),
    });
    out.push(match detection {
        Some((version, _, _)) if plain_version(version) => json!({"check":"adapterSupportsVersion",
            "met":true,"observedBy":"platform",
            "detail": format!("Adapter {ADAPTER} {ADAPTER_VERSION} pins {version} exactly; a certification applies to this version only.")}),
        Some((version, _, _)) => json!({"check":"adapterSupportsVersion","met":false,
            "observedBy":"platform",
            "detail": format!("Adapter {ADAPTER} {ADAPTER_VERSION} pins only MAJOR.MINOR.PATCH versions, not {version}.")}),
        None => json!({"check":"adapterSupportsVersion","met":false,"observedBy":"notObserved",
            "detail":"No detected version to check."}),
    });
    for (check, detail) in PLATFORM_PROOFS {
        out.push(json!({"check":check,"met":false,"observedBy":"notObserved","detail":detail}));
    }
    out
}

/// The tuple state of one backend (see `HarnessTupleState`). `tuples` are this backend's
/// certified tuples on the installation, newest first.
pub(crate) fn state(
    has_adapter: bool,
    inventory: &Inventory,
    tuples: &[TupleFacts],
    checks: &[Value],
) -> &'static str {
    let (version, sha) = match inventory {
        Inventory::Revoked => return "revoked",
        Inventory::Offline => return "offline",
        Inventory::NotDetected => return "notDetected",
        Inventory::Detected { version, sha } => (version, sha),
    };
    if !has_adapter {
        return "unsupported";
    }
    let matching = |t: &&TupleFacts| t.version == *version && t.sha == *sha;
    if tuples.iter().filter(matching).any(|t| !t.revoked) {
        return "certified";
    }
    if tuples.iter().any(|t| matching(&t)) {
        return "revoked";
    }
    if tuples.first().is_some_and(|t| !t.revoked) {
        return "drifted";
    }
    if !plain_version(version) {
        return "unsupported";
    }
    if checks.iter().all(|c| c["met"] == true) {
        "eligibleForTest"
    } else {
        "detected"
    }
}

/// Everything about one installation that the reads and the attempt are decided on, read in the
/// caller's scoped transaction (owner/admin; RLS admits nobody else to reports or certifications).
pub(crate) struct Snapshot {
    pub(crate) company: String,
    pub(crate) pool_active: bool,
    pub(crate) installation_active: bool,
    pub(crate) online: bool,
    pub(crate) checked: String,
    latest: Option<(String, bool, Vec<Value>)>,
    detections: Vec<Value>,
}

impl Snapshot {
    pub(crate) async fn load(tx: &mut Tx, pool: &str, installation: &str) -> Result<Self, Problem> {
        let row = sqlx::query(INSTALLATION)
            .bind(pool)
            .bind(installation)
            .fetch_optional(&mut **tx)
            .await?
            .ok_or(Problem::Missing)?;
        let latest = match sqlx::query(LATEST)
            .bind(pool)
            .bind(installation)
            .fetch_optional(&mut **tx)
            .await?
        {
            Some(r) => Some((
                r.try_get::<String, _>("report")?,
                r.try_get::<bool, _>("fresh")?,
                serde_json::from_str(r.try_get("observations")?).map_err(|_| Problem::Internal)?,
            )),
            None => None,
        };
        let mut detections = Vec::new();
        for d in sqlx::query(DETECTIONS)
            .bind(pool)
            .bind(installation)
            .fetch_all(&mut **tx)
            .await?
        {
            detections.push(json!({
                "probe": d.try_get::<&str, _>("probe")?,
                "version": d.try_get::<&str, _>("version")?,
                "executableSha256": d.try_get::<&str, _>("sha")?,
                "reportId": d.try_get::<&str, _>("report")?,
                "receivedAt": d.try_get::<&str, _>("received")?,
                "expiresAt": d.try_get::<&str, _>("expires")?,
            }));
        }
        Ok(Self {
            company: row.try_get("company")?,
            pool_active: row.try_get::<&str, _>("pool_status")? == "active",
            installation_active: row.try_get::<&str, _>("status")? == "active",
            online: row.try_get("online")?,
            checked: row.try_get("checked")?,
            latest,
            detections,
        })
    }

    /// The probe's current inventory (ADR-0220's rule: revoked, never reported/not detected,
    /// offline or stale, detected).
    pub(crate) fn inventory(&self, probe: &str) -> Inventory {
        if !self.pool_active || !self.installation_active {
            return Inventory::Revoked;
        }
        let Some((_, fresh, observations)) = &self.latest else {
            return Inventory::NotDetected;
        };
        let Some(o) = observations.iter().find(|o| o["probe"] == probe) else {
            return Inventory::NotDetected;
        };
        if o["status"] != "detected" {
            return Inventory::NotDetected;
        }
        if !self.online || !fresh {
            return Inventory::Offline;
        }
        match (o["version"].as_str(), o["executableSha256"].as_str()) {
            (Some(v), Some(s)) => Inventory::Detected {
                version: v.to_owned(),
                sha: s.to_owned(),
            },
            _ => Inventory::NotDetected,
        }
    }

    /// The probe's latest detection (current or not), with `current` set.
    pub(crate) fn detection(&self, probe: &str) -> Option<Value> {
        let mut d = self
            .detections
            .iter()
            .find(|d| d["probe"] == probe)?
            .clone();
        let current = matches!(self.inventory(probe), Inventory::Detected { ref sha, ref version }
            if d["executableSha256"] == sha.as_str() && d["version"] == version.as_str());
        if let Some(o) = d.as_object_mut() {
            o.remove("probe");
            o.insert("current".into(), json!(current));
        }
        Some(d)
    }

    /// The report the current detection of `probe` comes from.
    pub(crate) fn latest_report(&self) -> Option<&str> {
        self.latest.as_ref().map(|(r, _, _)| r.as_str())
    }

    pub(crate) fn checks(&self, probe: &str) -> Vec<Value> {
        let inv = self.inventory(probe);
        let report = self.latest_report().unwrap_or_default();
        let detection = match &inv {
            Inventory::Detected { version, sha } => Some((version.as_str(), sha.as_str(), report)),
            _ => None,
        };
        checks(
            self.pool_active,
            self.installation_active,
            self.online,
            detection,
        )
    }
}

/// `harness_certification_attempts` row → `HarnessAttempt`.
macro_rules! attempt_columns {
    () => {
        r#"id::text AS id, probe, binary_version,
    executable_sha256, detection_report_id::text AS detection_report, adapter, adapter_version,
    protocol_version, transport, mode, runtime, mcp_config_digest, outcome, code, reason,
    checks::text AS checks, usage_disposition, input_tokens, cached_input_tokens, output_tokens,
    exit_receipt::text AS exit_receipt, cleanup_receipt::text AS cleanup_receipt,
    run_id::text AS run_id, requested_by::text AS requested_by,
    to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created"#
    };
}
pub(crate) use attempt_columns;

fn json_column(r: &sqlx::postgres::PgRow, column: &str) -> Result<Value, Problem> {
    match r.try_get::<Option<&str>, _>(column)? {
        Some(s) => serde_json::from_str(s).map_err(|_| Problem::Internal),
        None => Ok(Value::Null),
    }
}

pub(crate) fn attempt_json(r: &sqlx::postgres::PgRow) -> Result<Value, Problem> {
    Ok(json!({
        "id": r.try_get::<&str, _>("id")?,
        "probe": r.try_get::<&str, _>("probe")?,
        "binaryVersion": r.try_get::<&str, _>("binary_version")?,
        "executableSha256": r.try_get::<&str, _>("executable_sha256")?,
        "detectionReportId": r.try_get::<&str, _>("detection_report")?,
        "adapter": r.try_get::<&str, _>("adapter")?,
        "adapterVersion": r.try_get::<&str, _>("adapter_version")?,
        "protocolVersion": r.try_get::<&str, _>("protocol_version")?,
        "transport": r.try_get::<&str, _>("transport")?,
        "mode": r.try_get::<&str, _>("mode")?,
        "runtime": r.try_get::<Option<&str>, _>("runtime")?,
        "mcpConfigDigest": r.try_get::<Option<&str>, _>("mcp_config_digest")?,
        "outcome": r.try_get::<&str, _>("outcome")?,
        "code": r.try_get::<&str, _>("code")?,
        "reason": r.try_get::<&str, _>("reason")?,
        "checks": json_column(r, "checks")?,
        "usage": {
            "disposition": r.try_get::<&str, _>("usage_disposition")?,
            "inputTokens": r.try_get::<Option<i64>, _>("input_tokens")?,
            "cachedInputTokens": r.try_get::<Option<i64>, _>("cached_input_tokens")?,
            "outputTokens": r.try_get::<Option<i64>, _>("output_tokens")?,
        },
        "exit": json_column(r, "exit_receipt")?,
        "cleanup": json_column(r, "cleanup_receipt")?,
        "runId": r.try_get::<Option<&str>, _>("run_id")?,
        "requestedBy": r.try_get::<&str, _>("requested_by")?,
        "requestedAt": r.try_get::<&str, _>("created")?,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn detected(v: &str, s: &str) -> Inventory {
        Inventory::Detected {
            version: v.into(),
            sha: s.into(),
        }
    }
    fn tuple(v: &str, s: &str, revoked: bool) -> TupleFacts {
        TupleFacts {
            version: v.into(),
            sha: s.into(),
            revoked,
        }
    }

    #[test]
    fn no_check_is_met_by_a_platform_proof_that_does_not_exist() {
        let c = checks(true, true, true, Some(("0.172.0", "sha256:a", "r")));
        assert_eq!(c.len(), 9);
        assert!(c[..4].iter().all(|c| c["met"] == true));
        for p in &c[4..] {
            assert_eq!(p["met"], false);
            assert_eq!(p["observedBy"], "notObserved");
        }
        // The host reports the binary; the platform did not observe it.
        assert_eq!(c[2]["observedBy"], "customerHost");
    }

    #[test]
    fn states_separate_detection_certification_drift_and_revocation() {
        let unmet = checks(true, true, true, Some(("0.172.0", "s1", "r")));
        let all_met: Vec<Value> = unmet
            .iter()
            .map(|c| {
                let mut c = c.clone();
                c["met"] = json!(true);
                c
            })
            .collect();
        let d = detected("0.172.0", "s1");
        assert_eq!(state(true, &Inventory::Revoked, &[], &unmet), "revoked");
        assert_eq!(state(true, &Inventory::Offline, &[], &unmet), "offline");
        assert_eq!(
            state(true, &Inventory::NotDetected, &[], &unmet),
            "notDetected"
        );
        assert_eq!(state(false, &d, &[], &unmet), "unsupported");
        assert_eq!(state(true, &d, &[], &unmet), "detected");
        assert_eq!(state(true, &d, &[], &all_met), "eligibleForTest");
        assert_eq!(
            state(true, &d, &[tuple("0.172.0", "s1", false)], &unmet),
            "certified"
        );
        assert_eq!(
            state(true, &d, &[tuple("0.172.0", "s1", true)], &unmet),
            "revoked"
        );
        // Another binary or version than the certified one.
        assert_eq!(
            state(true, &d, &[tuple("0.172.0", "s0", false)], &unmet),
            "drifted"
        );
        assert_eq!(
            state(true, &d, &[tuple("0.171.0", "s1", false)], &unmet),
            "drifted"
        );
        // A revoked older tuple does not make the new binary drifted.
        assert_eq!(
            state(true, &d, &[tuple("0.171.0", "s0", true)], &unmet),
            "detected"
        );
        assert_eq!(
            state(true, &detected("0.172.0-beta", "s1"), &[], &all_met),
            "unsupported"
        );
    }

    #[test]
    fn only_plain_versions_are_pinned() {
        assert!(plain_version("0.172.0"));
        assert!(!plain_version("0.172"));
        assert!(!plain_version("0.172.0-alpha.1"));
        assert!(!plain_version("v1.2.3"));
    }
}
