use super::*;
use aicos_catalog::{
    diff::{Report, Severity},
    impact::{self, Budget, CandidateBase, ConsumerPin, PublishedVersion, Version},
};
fn decoded(raw: &str) -> Result<Value, Problem> {
    serde_json::from_str(raw).map_err(|_| Problem::Internal)
}

pub(super) struct Analysis {
    pub company: String,
    pub application: String,
    pub interface_name: String,
    pub protocol: String,
    pub baseline_id: String,
    pub baseline_digest: String,
    pub baseline_version: String,
    pub diff: Report,
    pub consumers: Vec<Value>,
    pub pins: Vec<Value>,
    pub versions: Vec<Value>,
    pub worst: &'static str,
    pub required_checks: Vec<&'static str>,
}

struct Consumers {
    direct: Vec<Value>,
    pins: Vec<Value>,
    versions: Vec<Version>,
}

async fn load_consumers(
    tx: &mut Tx,
    interface: &str,
    latest: Option<&str>,
) -> Result<Consumers, Problem> {
    let rows=sqlx::query("SELECT e.id::text AS edge,e.consumer_application_id::text AS app,e.interface_version_id::text AS version,a.name,a.owning_project_id::text AS project,v.semantic_version,e.environment,e.provenance
        FROM dependency_edges e JOIN interface_versions v ON v.id=e.interface_version_id JOIN applications a ON a.id=e.consumer_application_id
        WHERE v.interface_id=$1::text::uuid AND e.retired_at IS NULL AND e.provenance<>'inferred_candidate' ORDER BY e.environment,a.name,e.id")
        .bind(interface).fetch_all(&mut **tx).await?;
    let mut direct = Vec::new();
    let mut pins = Vec::new();
    let mut order_pins = Vec::new();
    let mut ids: std::collections::BTreeSet<String> =
        latest.into_iter().map(str::to_owned).collect();
    for r in rows {
        let edge = r.try_get::<String, _>("edge")?;
        let app = r.try_get::<String, _>("app")?;
        let version = r.try_get::<String, _>("version")?;
        let env = r.try_get::<String, _>("environment")?;
        let name = r.try_get::<String, _>("name")?;
        direct.push(json!({"edgeId":edge,"consumerApplicationId":app,"consumerName":name,"owningProjectId":r.try_get::<Option<String>,_>("project")?,"semanticVersion":r.try_get::<String,_>("semantic_version")?,"environment":env,"provenance":r.try_get::<String,_>("provenance")?,"migrationTaskId":null}));
        pins.push(json!({"edgeId":edge,"versionId":version,"environment":env,"consumerId":app}));
        ids.insert(version.clone());
        order_pins.push(ConsumerPin {
            version_id: version,
            consumer_application_id: app,
            environment: env,
            consumer_name: name,
        });
    }
    let rows=sqlx::query("SELECT id::text,semantic_version,contract_digest,octet_length(contract::text)::bigint AS bytes,floor(extract(epoch FROM published_at)*1000)::bigint AS ms FROM interface_versions WHERE id=ANY($1::text[]::uuid[])")
        .bind(ids.into_iter().collect::<Vec<_>>()).fetch_all(&mut **tx).await?;
    let metadata = rows
        .iter()
        .map(|r| {
            Ok::<_, sqlx::Error>(PublishedVersion {
                id: r.try_get("id")?,
                semantic_version: r.try_get("semantic_version")?,
                digest: r.try_get("contract_digest")?,
                bytes: r.try_get::<i64, _>("bytes")? as u64,
                published_ms: r.try_get("ms")?,
            })
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok(Consumers {
        direct,
        pins,
        versions: impact::order(latest, metadata, order_pins),
    })
}

fn diff(protocol: &str, base: &Value, candidate: &Value) -> Report {
    if protocol == "openapi" {
        aicos_catalog::diff::openapi::diff(base, candidate)
    } else {
        aicos_catalog::diff::events::diff(base, candidate, protocol == "asyncapi")
    }
}

fn result(v: &Version, report: Option<&Report>, reason: &str) -> Value {
    let findings: Vec<_> = report
        .into_iter()
        .flat_map(|d| &d.findings)
        .filter(|f| f.severity != Severity::Info)
        .take(20)
        .collect();
    json!({"versionId":v.id,"semanticVersion":v.semantic_version,"digest":v.digest,"latest":v.latest,"consumers":v.consumers,
        "compatibility":report.map_or("unknown",|d|d.compatibility),"reason":report.is_none().then_some(reason),
        "findings":findings,"findingCount":report.map_or(0,|d|d.findings.len())})
}
pub(super) async fn uncompared_versions(
    tx: &mut Tx,
    interface: &str,
    latest: Option<&str>,
    reason: &str,
) -> Result<Vec<Value>, Problem> {
    let c = load_consumers(tx, interface, latest).await?;
    Ok(c.versions.iter().map(|v| result(v, None, reason)).collect())
}

pub(super) async fn indirect_consumers(
    tx: &mut Tx,
    interface: &str,
    analysis: &Analysis,
) -> Result<Vec<Value>, Problem> {
    let direct_ids = analysis
        .consumers
        .iter()
        .filter_map(|v| v["consumerApplicationId"].as_str())
        .collect::<Vec<_>>();
    let mut indirect = sqlx::query_scalar::<_, String>(include_str!("indirect.sql"))
        .bind(&analysis.company)
        .bind(interface)
        .bind(direct_ids)
        .fetch_all(&mut **tx)
        .await?
        .iter()
        .map(|s| decoded(s))
        .collect::<Result<Vec<_>, _>>()?;
    indirect.sort_by(|a, b| {
        a["depth"].as_i64().cmp(&b["depth"].as_i64()).then_with(|| {
            collation::COLLATOR.compare(
                a["name"].as_str().unwrap_or_default(),
                b["name"].as_str().unwrap_or_default(),
            )
        })
    });
    Ok(indirect)
}

pub(super) async fn analyse(
    tx: &mut Tx,
    interface: &str,
    candidate: &Value,
    budget: &mut Budget,
) -> Result<Analysis, Problem> {
    let r=sqlx::query("SELECT i.company_id::text AS company,i.application_id::text AS app,i.name,i.protocol,v.id::text AS baseline,v.semantic_version,v.contract_digest,v.contract::text
        FROM interfaces i LEFT JOIN LATERAL (SELECT * FROM interface_versions WHERE interface_id=i.id ORDER BY published_at DESC LIMIT 1) v ON true WHERE i.id=$1::text::uuid")
        .bind(interface).fetch_optional(&mut **tx).await?.ok_or(Problem::Missing)?;
    let baseline_id =
        r.try_get::<Option<String>, _>("baseline")?
            .ok_or(Problem::ResourceConflict(
                "Publish a first version before proposing changes.",
            ))?;
    let protocol = r.try_get::<String, _>("protocol")?;
    let company = r.try_get::<String, _>("company")?;
    let latest_diff = diff(&protocol, &decoded(r.try_get("contract")?)?, candidate);
    let c = load_consumers(tx, interface, Some(&baseline_id)).await?;
    let bases = c
        .versions
        .iter()
        .map(|v| CandidateBase {
            id: v.id.clone(),
            bytes: v.bytes,
            latest: v.latest,
        })
        .collect();
    let charges = impact::select(
        bases,
        aicos_js_json::stringify::ordinary(candidate).len() as u64,
        *budget,
    )
    .into_iter()
    .map(|c| (c.id, c.budget))
    .collect::<HashMap<_, _>>();
    let mut versions = Vec::new();
    let grades = ["compatible", "potentially_breaking", "unknown", "breaking"];
    let mut maximum = 0;
    for v in &c.versions {
        let pinned;
        let compared = if v.latest {
            Some(&latest_diff)
        } else if let Some(next) = charges.get(&v.id) {
            *budget = *next;
            let base: String = sqlx::query_scalar(
                "SELECT contract::text FROM interface_versions WHERE id=$1::text::uuid",
            )
            .bind(&v.id)
            .fetch_one(&mut **tx)
            .await?;
            pinned = diff(&protocol, &decoded(&base)?, candidate);
            Some(&pinned)
        } else {
            None
        };
        let grade = compared.map_or("unknown", |d| d.compatibility);
        maximum = maximum.max(
            grades
                .iter()
                .position(|g| *g == grade)
                .ok_or(Problem::Internal)?,
        );
        versions.push(result(v, compared, "comparison_limit"));
    }
    let worst = grades[maximum];
    let mut required_checks = vec![];
    if worst != "compatible" {
        required_checks
            .push("Consumer contract tests for every known consumer pass against the candidate");
    }
    if worst == "unknown" {
        required_checks
            .push("Manual compatibility review of the changes the rules could not decide");
    }
    required_checks.push("Provider tests pass for the candidate");
    Ok(Analysis {
        company,
        application: r.try_get("app")?,
        interface_name: r.try_get("name")?,
        protocol,
        baseline_id,
        baseline_digest: r.try_get("contract_digest")?,
        baseline_version: r.try_get("semantic_version")?,
        diff: latest_diff,
        consumers: c.direct,
        pins: c.pins,
        versions,
        worst,
        required_checks,
    })
}
pub(super) fn digest_evidence(a: &Analysis, candidate_digest: &str) -> Result<String, Problem> {
    let evidence=serde_json::from_value(json!({"candidateDigest":candidate_digest,"rulesVersion":a.diff.rules_version,"baselineId":a.baseline_id,"baselineDigest":a.baseline_digest,"versions":a.versions,"pins":a.pins})).map_err(|_|Problem::Internal)?;
    Ok(impact::evidence_digest(evidence))
}
