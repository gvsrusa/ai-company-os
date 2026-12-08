//! ADR-0236 (Cowork slice 12b): custom ACP agents registered on one enrolled private
//! installation. Owners and admins review and register an invocation (`register`: preview,
//! create, version-checked repair), read each registration's state, resolution, checks, attempts
//! and mode matrix (`read`), record a handshake attempt of the current revision against the
//! executable the installation resolved (`handshake`), and revoke a registration (`revoke`). The
//! installation lists what to resolve and reports each resolution with its own credential
//! (`worker`).
//!
//! A live handshake is execution behind the isolated job gate: until the queue 2a isolating
//! runtime and 2b broker proofs exist, every attempt is decided on its checks and recorded as
//! `refused` (migration 0221 admits nothing else from the API), and live ACP launch stays
//! disabled. ADR-0045's execution restriction holds for every registration.
mod handshake;
mod read;
mod register;
mod revoke;
mod worker;
use super::*;
use axum::{
    Router,
    routing::{get, post},
};
use serde_json::{Value, json};
use sqlx::Row;

pub(crate) const ADAPTER: &str = "acp_stdio";
pub(crate) const ADAPTER_VERSION: &str = "1.0.0";
pub(crate) const PROTOCOL_VERSION: &str = "acp/1";
pub(crate) const TRANSPORT: &str = "stdio";

/// Why live handshakes and launch are disabled (shown on every read, recorded with refusals).
pub(crate) const LIVE_DISABLED: &str = "Live ACP handshakes and launch are disabled: a handshake executes the agent, and no isolating runtime (queue 2a) and no broker mediation of its model and tool effects, credential cutoff, or replacement and drain (queue 2b) is proven.";

/// The platform-wide proofs a handshake needs (tasks/todo.md 2a/2b); none is met in this build.
const PLATFORM_PROOFS: [(&str, &str); 5] = [
    (
        "isolatingRuntime",
        "No isolating runtime (gVisor runsc, Kata or Firecracker) is qualified for ACP agent jobs (queue 2a).",
    ),
    (
        "brokerModelEffects",
        "The agent's model calls are not mediated by the platform broker (queue 2b).",
    ),
    (
        "brokerToolEffects",
        "The agent's MCP and client tool calls are not mediated by the platform broker (queue 2b).",
    ),
    (
        "credentialCutoff",
        "Broker cutoff of the agent's referenced credentials is not proven, and credentials the host holds independently are not cut off by the platform (queue 2b).",
    ),
    (
        "replacementDrain",
        "Canary replacement and drain of an ACP agent binary or runtime are not proven (queue 2b).",
    ),
];

pub fn router() -> Router<App> {
    let inst = "/v1/worker-pools/{pool_id}/installations/{installation_id}/acp-registrations";
    Router::new()
        .route(inst, get(read::read).post(register::create))
        .route(&format!("{inst}/preview"), post(register::preview))
        .route(
            "/v1/acp-registrations/{registration_id}/revisions",
            post(register::repair),
        )
        .route(
            "/v1/acp-registrations/{registration_id}/handshake-attempts",
            post(handshake::create),
        )
        .route(
            "/v1/acp-registrations/{registration_id}/revocation",
            post(revoke::revoke),
        )
        .route(
            "/v1/worker-pools/installations/{installation_id}/acp-registrations",
            get(worker::list),
        )
        .route(
            "/v1/worker-pools/installations/{installation_id}/acp-resolutions",
            post(worker::resolution),
        )
}

pub(crate) fn sha256_json(v: &Value) -> String {
    format!(
        "sha256:{}",
        hex::encode(ring::digest::digest(&ring::digest::SHA256, v.to_string().as_bytes()).as_ref())
    )
}

/// The reviewed invocation (`AcpReviewedInvocation`) of a path, arguments, transport and pinned
/// credential references (`{env, secretId, secretName, version}`, sorted by `env`).
pub(crate) fn reviewed(path: &str, arguments: &[String], transport: &str, refs: &[Value]) -> Value {
    let mut refs: Vec<Value> = refs.to_vec();
    refs.sort_by(|a, b| a["env"].as_str().cmp(&b["env"].as_str()));
    let args = json!(arguments);
    let identity: Vec<Value> = refs
        .iter()
        .map(|r| json!({"env": r["env"], "secretId": r["secretId"], "version": r["version"]}))
        .collect();
    let invocation = sha256_json(&json!({
        "adapter": ADAPTER,
        "adapterVersion": ADAPTER_VERSION,
        "protocolVersion": PROTOCOL_VERSION,
        "transport": transport,
        "executablePath": path,
        "arguments": args,
        "credentialReferences": identity,
    }));
    json!({
        "executablePath": path,
        "arguments": args,
        "argumentsDigest": sha256_json(&args),
        "transport": transport,
        "adapter": ADAPTER,
        "adapterVersion": ADAPTER_VERSION,
        "protocolVersion": PROTOCOL_VERSION,
        "credentialReferences": refs,
        "invocationDigest": invocation,
    })
}

fn refs_text(v: &Value) -> String {
    let refs: Vec<String> = v
        .as_array()
        .into_iter()
        .flatten()
        .map(|r| {
            format!(
                "{}=vault:{} (v{})",
                r["env"].as_str().unwrap_or_default(),
                r["secretName"].as_str().unwrap_or_default(),
                r["version"]
            )
        })
        .collect();
    if refs.is_empty() {
        "none".into()
    } else {
        refs.join(", ")
    }
}

/// What a repair changes, field by field (`AcpInvocationChange`), as display text.
pub(crate) fn changes(old: &Value, new: &Value) -> Vec<Value> {
    let mut out = Vec::new();
    if old["executablePath"] != new["executablePath"] {
        out.push(json!({"field":"executablePath","from":old["executablePath"],"to":new["executablePath"]}));
    }
    if old["arguments"] != new["arguments"] {
        out.push(json!({"field":"arguments","from":old["arguments"].to_string(),
            "to":new["arguments"].to_string()}));
    }
    if old["transport"] != new["transport"] {
        out.push(json!({"field":"transport","from":old["transport"],"to":new["transport"]}));
    }
    if old["credentialReferences"] != new["credentialReferences"] {
        out.push(json!({"field":"credentialReferences",
            "from":refs_text(&old["credentialReferences"]),
            "to":refs_text(&new["credentialReferences"])}));
    }
    out
}

/// The installation's current resolution of a revision's executable.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Resolved {
    /// Never resolved, or the latest resolution expired.
    None,
    Status(String, Option<String>),
}
impl Resolved {
    /// The digest a person reviews now (only a resolved executable has one).
    pub(crate) fn sha(&self) -> Option<&str> {
        match self {
            Self::Status(s, sha) if s == "resolved" => sha.as_deref(),
            _ => None,
        }
    }
}

/// The prerequisite checks of a handshake of the current revision now.
pub(crate) fn checks(
    pool_active: bool,
    installation_active: bool,
    online: bool,
    resolved: &Resolved,
    refs_current: Option<&str>,
) -> Vec<Value> {
    let active = pool_active && installation_active;
    let mut out = vec![
        json!({"check":"installationActive","met":active,"observedBy":"platform",
        "detail": if active { "The installation and its pool are active." }
                  else { "The installation or its pool is revoked." }}),
        json!({"check":"installationOnline","met":online,"observedBy":"platform",
        "detail": if online { "The installation sent a heartbeat within the last 120 seconds." }
                  else { "The installation has not sent a heartbeat within the last 120 seconds." }}),
    ];
    out.push(match resolved {
        Resolved::None => json!({"check":"executableResolved","met":false,"observedBy":"notObserved",
            "detail":"The installation has not resolved this revision's executable, or its resolution expired."}),
        Resolved::Status(s, Some(sha)) if s == "resolved" => json!({"check":"executableResolved",
            "met":true,"observedBy":"customerHost",
            "detail": format!("The installation resolved the executable to {sha}; the platform did not observe the file itself.")}),
        Resolved::Status(s, _) => json!({"check":"executableResolved","met":false,
            "observedBy":"customerHost",
            "detail": match s.as_str() {
                "missing" => "The installation reports no file at the registered path.",
                "notExecutable" => "The installation reports the registered path is not an executable file.",
                _ => "The installation could not resolve the registered path.",
            }}),
    });
    out.push(json!({"check":"transportSupported","met":true,"observedBy":"platform",
        "detail": format!("Adapter {ADAPTER} {ADAPTER_VERSION} speaks {PROTOCOL_VERSION} over {TRANSPORT}.")}));
    out.push(match refs_current {
        None => json!({"check":"credentialReferencesCurrent","met":true,"observedBy":"platform",
            "detail":"Every referenced secret is active at the version this revision pinned."}),
        Some(why) => json!({"check":"credentialReferencesCurrent","met":false,
            "observedBy":"platform","detail": why}),
    });
    for (check, detail) in PLATFORM_PROOFS {
        out.push(json!({"check":check,"met":false,"observedBy":"notObserved","detail":detail}));
    }
    out
}

/// The registration state (`AcpRegistrationState`). `latest` is the newest attempt of the current
/// revision: its outcome and the executable digest it reviewed.
pub(crate) fn state(
    revoked: bool,
    online: bool,
    resolved: &Resolved,
    revision: i32,
    latest: Option<(&str, Option<&str>)>,
    certified_now: bool,
) -> &'static str {
    if revoked {
        return "revoked";
    }
    if !online {
        return "offline";
    }
    let sha = match resolved {
        Resolved::None => return "unresolved",
        Resolved::Status(s, _) if s != "resolved" => return "missingExecutable",
        Resolved::Status(_, sha) => sha.as_deref(),
    };
    if let Some((_, Some(reviewed))) = latest
        && Some(reviewed) != sha
    {
        return "drifted";
    }
    match latest {
        None if revision > 1 => "retestRequired",
        None => "unchecked",
        Some(("refused", _)) => "refused",
        Some(("handshaken", _)) if certified_now => "certified",
        Some(("handshaken", _)) => "handshaken",
        Some(("missingExecutable", _)) => "missingExecutable",
        Some(("offline", _)) => "offline",
        Some(("authenticationRequired", _)) => "authenticationRequired",
        Some(("incompatible", _)) => "incompatible",
        Some(_) => "failed",
    }
}

/// The stable code of the first unmet check, and the bounded refusal reason.
pub(crate) fn refusal(checks: &[Value]) -> (&'static str, String) {
    let unmet: Vec<&Value> = checks.iter().filter(|c| c["met"] != true).collect();
    let Some(first) = unmet.first() else {
        return ("live_execution_disabled", LIVE_DISABLED.to_owned());
    };
    let code = match first["check"].as_str().unwrap_or_default() {
        "installationActive" => "installation_inactive",
        "installationOnline" => "installation_offline",
        "executableResolved" => "executable_unresolved",
        "credentialReferencesCurrent" => "credentials_changed",
        "isolatingRuntime" => "runtime_unqualified",
        "brokerModelEffects" | "brokerToolEffects" => "broker_unqualified",
        "credentialCutoff" => "cutoff_unproven",
        "replacementDrain" => "drain_unproven",
        _ => "prerequisites_unmet",
    };
    let reason = format!(
        "{} of {} prerequisites unmet. {}",
        unmet.len(),
        checks.len(),
        first["detail"].as_str().unwrap_or_default()
    );
    (code, reason.chars().take(500).collect())
}

/// The installation of a pool, and whether it is online (ADR-0220's rule).
pub(crate) const INSTALLATION: &str = r#"SELECT i.status='active' AS installation_active, p.status='active' AS pool_active,
    coalesce(i.status='active' AND p.status='active'
             AND i.last_seen_at>now()-interval '120 seconds',false) AS online,
    to_char(now() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS checked
    FROM worker_installations i JOIN worker_pools p ON p.tenant_id=i.tenant_id AND p.id=i.pool_id
    WHERE i.pool_id=$1::text::uuid AND i.id=$2::text::uuid"#;

pub(crate) struct Installation {
    pub(crate) pool_active: bool,
    pub(crate) installation_active: bool,
    pub(crate) online: bool,
    pub(crate) checked: String,
}
impl Installation {
    pub(crate) async fn load(tx: &mut Tx, pool: &str, installation: &str) -> Result<Self, Problem> {
        let r = sqlx::query(INSTALLATION)
            .bind(pool)
            .bind(installation)
            .fetch_optional(&mut **tx)
            .await?
            .ok_or(Problem::Missing)?;
        Ok(Self {
            pool_active: r.try_get("pool_active")?,
            installation_active: r.try_get("installation_active")?,
            online: r.try_get("online")?,
            checked: r.try_get("checked")?,
        })
    }
}

/// The latest unexpired resolution of a revision.
pub(crate) async fn resolution(
    tx: &mut Tx,
    registration: &str,
    revision: i32,
) -> Result<(Resolved, Value), Problem> {
    let row = sqlx::query(
        r#"SELECT status, executable_sha256, expires_at>now() AS fresh,
            to_char(observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS observed,
            to_char(received_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS received,
            to_char(expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS expires
           FROM acp_executable_resolutions
           WHERE registration_id=$1::text::uuid AND revision=$2
           ORDER BY received_at DESC, id DESC LIMIT 1"#,
    )
    .bind(registration)
    .bind(revision)
    .fetch_optional(&mut **tx)
    .await?;
    let Some(r) = row else {
        return Ok((Resolved::None, Value::Null));
    };
    let fresh: bool = r.try_get("fresh")?;
    let status: String = r.try_get("status")?;
    let sha: Option<String> = r.try_get("executable_sha256")?;
    let body = json!({
        "status": status,
        "executableSha256": sha,
        "observedAt": r.try_get::<&str, _>("observed")?,
        "receivedAt": r.try_get::<&str, _>("received")?,
        "expiresAt": r.try_get::<&str, _>("expires")?,
        "current": fresh,
    });
    Ok((
        if fresh {
            Resolved::Status(status, sha)
        } else {
            Resolved::None
        },
        body,
    ))
}

/// Why the pinned credential references are not current (None: they are).
pub(crate) async fn refs_drift(tx: &mut Tx, refs: &Value) -> Result<Option<String>, Problem> {
    for r in refs.as_array().into_iter().flatten() {
        let row = sqlx::query(
            "SELECT status, version FROM tenant_secrets WHERE id=$1::text::uuid",
        )
        .bind(r["secretId"].as_str().unwrap_or_default())
        .fetch_optional(&mut **tx)
        .await?;
        let name = r["secretName"].as_str().unwrap_or_default();
        match row {
            None => return Ok(Some(format!("Secret {name} no longer exists; repair the registration."))),
            Some(s) if s.try_get::<&str, _>("status")? != "active" => {
                return Ok(Some(format!("Secret {name} is revoked; repair the registration.")));
            }
            Some(s) if Some(i64::from(s.try_get::<i32, _>("version")?)) != r["version"].as_i64() => {
                return Ok(Some(format!(
                    "Secret {name} changed since this revision pinned version {}; repair to review the new version.",
                    r["version"]
                )));
            }
            Some(_) => {}
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn st(s: &str, sha: Option<&str>) -> Resolved {
        Resolved::Status(s.into(), sha.map(Into::into))
    }

    #[test]
    fn no_check_is_met_by_a_proof_that_does_not_exist() {
        let c = checks(true, true, true, &st("resolved", Some("sha256:a")), None);
        assert_eq!(c.len(), 10);
        assert!(c[..5].iter().all(|c| c["met"] == true));
        assert!(c[5..].iter().all(|c| c["met"] == false && c["observedBy"] == "notObserved"));
        assert_eq!(c[2]["observedBy"], "customerHost");
        let (code, reason) = refusal(&c);
        assert_eq!(code, "runtime_unqualified");
        assert!(reason.starts_with("5 of 10 prerequisites unmet."));
        let c = checks(true, true, true, &Resolved::None, None);
        assert_eq!(c[2]["observedBy"], "notObserved");
        assert_eq!(refusal(&c).0, "executable_unresolved");
        let c = checks(true, true, true, &st("resolved", Some("s")), Some("changed"));
        assert_eq!(refusal(&c).0, "credentials_changed");
        assert_eq!(refusal(&checks(true, true, false, &Resolved::None, None)).0, "installation_offline");
    }

    #[test]
    fn states_separate_resolution_drift_repair_and_outcomes() {
        let ok = st("resolved", Some("s1"));
        assert_eq!(state(true, true, &ok, 1, None, false), "revoked");
        assert_eq!(state(false, false, &ok, 1, None, false), "offline");
        assert_eq!(state(false, true, &Resolved::None, 1, None, false), "unresolved");
        assert_eq!(state(false, true, &st("missing", None), 1, None, false), "missingExecutable");
        assert_eq!(state(false, true, &ok, 1, None, false), "unchecked");
        assert_eq!(state(false, true, &ok, 2, None, false), "retestRequired");
        assert_eq!(state(false, true, &ok, 1, Some(("refused", Some("s1"))), false), "refused");
        // Another executable than the one last reviewed.
        assert_eq!(state(false, true, &ok, 1, Some(("refused", Some("s0"))), false), "drifted");
        // A refusal while missing does not make a later resolution drifted.
        assert_eq!(state(false, true, &ok, 1, Some(("refused", None)), false), "refused");
        assert_eq!(state(false, true, &ok, 1, Some(("handshaken", Some("s1"))), false), "handshaken");
        assert_eq!(state(false, true, &ok, 1, Some(("handshaken", Some("s1"))), true), "certified");
        for (o, s) in [
            ("authenticationRequired", "authenticationRequired"),
            ("incompatible", "incompatible"),
            ("offline", "offline"),
            ("timedOut", "failed"),
        ] {
            assert_eq!(state(false, true, &ok, 1, Some((o, Some("s1"))), false), s);
        }
    }

    #[test]
    fn the_invocation_digest_covers_every_reviewed_field() {
        let r = |p: &str, a: &[&str], v: i64| {
            let args: Vec<String> = a.iter().map(|s| s.to_string()).collect();
            reviewed(p, &args, "stdio", &[json!({"env":"K","secretId":"00000000-0000-4000-8000-000000000001","secretName":"KEY","version":v})])
        };
        let base = r("/opt/a", &["--acp"], 1);
        assert_eq!(base, r("/opt/a", &["--acp"], 1));
        for other in [r("/opt/b", &["--acp"], 1), r("/opt/a", &["--acp", "-v"], 1), r("/opt/a", &["--acp"], 2)] {
            assert_ne!(base["invocationDigest"], other["invocationDigest"]);
        }
        let c = changes(&base, &r("/opt/a", &["--acp", "-v"], 2));
        let fields: Vec<&str> = c.iter().map(|c| c["field"].as_str().unwrap()).collect();
        assert_eq!(fields, ["arguments", "credentialReferences"]);
        assert_eq!(c[1]["to"], "K=vault:KEY (v2)");
    }
}
