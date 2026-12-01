//! Revalidate independently approved evidence under the same locks that protect publication.
use super::*;
use std::collections::BTreeSet;

pub(super) async fn lock(tx: &mut Tx, interface: &str) -> Result<(), Problem> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
        .bind(format!("interface_publication:{interface}"))
        .execute(&mut **tx)
        .await?;
    sqlx::query("SELECT id FROM interface_versions WHERE interface_id=$1::text::uuid FOR UPDATE")
        .bind(interface)
        .fetch_all(&mut **tx)
        .await?;
    sqlx::query("SELECT e.id FROM dependency_edges e JOIN interface_versions v ON v.id=e.interface_version_id
        WHERE v.interface_id=$1::text::uuid AND e.retired_at IS NULL FOR SHARE OF e")
        .bind(interface).fetch_all(&mut **tx).await?;
    Ok(())
}

pub(super) async fn gate(
    tx: &mut Tx,
    interface: &str,
    contract: &Value,
    digest: &str,
    proposal: Option<&str>,
) -> Result<Option<String>, Problem> {
    let published: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM interface_versions WHERE interface_id=$1::text::uuid)",
    )
    .bind(interface)
    .fetch_one(&mut **tx)
    .await?;
    if !published {
        return Ok(None);
    }
    let a = analyse(
        tx,
        interface,
        contract,
        &mut aicos_catalog::impact::Budget::default(),
    )
    .await?;
    if !matches!(a.worst, "breaking" | "unknown") {
        let Some(key) = proposal else { return Ok(None) };
        let found: Option<String> = sqlx::query_scalar("SELECT id::text FROM change_proposals WHERE id=$1::text::uuid AND interface_id=$2::text::uuid AND candidate_digest=$3")
            .bind(key).bind(interface).bind(digest).fetch_optional(&mut **tx).await?;
        return found.map(Some).ok_or(Problem::ResourceConflict(
            "The change proposal does not match this interface and contract.",
        ));
    }
    let key = proposal.ok_or_else(|| missing_approval(&a))?;
    let row = sqlx::query("SELECT status, candidate_digest, proposed_by::text, decided_by::text, version_results::text,
            evidence_digest, baseline_version_id::text, known_consumers::text, rules_version
            FROM change_proposals WHERE id=$1::text::uuid AND interface_id=$2::text::uuid FOR UPDATE")
        .bind(key).bind(interface).fetch_optional(&mut **tx).await?
        .ok_or(Problem::MissingDetail("The change proposal was not found for this interface."))?;
    if row.try_get::<&str, _>("candidate_digest")? != digest {
        return Err(Problem::ResourceConflict(
            "The contract differs from the one that was reviewed. Propose the change again.",
        ));
    }
    let status: &str = row.try_get("status")?;
    if status != "approved" {
        return Err(Problem::LifecycleConflict(format!(
            "The change proposal is {}, not approved.",
            status.replacen('_', " ", 1)
        )));
    }
    let decider: Option<&str> = row.try_get("decided_by")?;
    if decider.is_none() || decider == Some(row.try_get("proposed_by")?) {
        return Err(Problem::ResourceConflict(
            "The change proposal was not independently approved.",
        ));
    }
    let snapshot: Option<&str> = row.try_get("version_results")?;
    let previous: Option<&str> = row.try_get("evidence_digest")?;
    let (Some(snapshot), Some(previous)) = (snapshot, previous) else {
        return Err(Problem::ApprovalConflict("publication_evidence_stale",
            "The change proposal was approved before impact on pinned versions was recorded. Propose the change again for a fresh review.".into()));
    };
    if digest_evidence(&a, digest)? != previous {
        let snapshot: Value = serde_json::from_str(snapshot).map_err(|_| Problem::Internal)?;
        let versions = contract_evidence::version_rows(&snapshot)?.ok_or(Problem::Internal)?;
        let consumers: Vec<Value> =
            serde_json::from_str(row.try_get("known_consumers")?).map_err(|_| Problem::Internal)?;
        let mut reasons = vec![];
        if row.try_get::<&str, _>("baseline_version_id")? != a.baseline_id {
            reasons.push("baseline changed");
        }
        if keys(&versions, &["versionId", "digest"]) != keys(&a.versions, &["versionId", "digest"])
        {
            reasons.push("versions changed");
        }
        if keys(&consumers, &["edgeId", "semanticVersion", "environment"])
            != keys(&a.consumers, &["edgeId", "semanticVersion", "environment"])
        {
            reasons.push("consumers changed");
        }
        if row.try_get::<&str, _>("rules_version")? != a.diff.rules_version {
            reasons.push("rules changed");
        }
        if reasons.is_empty() {
            reasons.push("outcomes changed");
        }
        return Err(Problem::ApprovalConflict(
            "publication_evidence_stale",
            format!(
                "The approved change proposal no longer describes this publication ({}). Propose the change again for a fresh review.",
                reasons.join(", ")
            ),
        ));
    }
    Ok(Some(key.to_owned()))
}

fn keys<'a>(rows: &'a [Value], fields: &[&str]) -> BTreeSet<Vec<&'a str>> {
    rows.iter()
        .map(|row| {
            fields
                .iter()
                .map(|f| row[*f].as_str().unwrap_or_default())
                .collect()
        })
        .collect()
}

fn missing_approval(a: &Analysis) -> Problem {
    let why = match a.versions.iter().find(|v| v["compatibility"] == a.worst) {
        Some(v) => {
            let semver = v["semanticVersion"].as_str().unwrap_or_default();
            if !v["reason"].is_null() {
                format!("{semver} could not be compared within the comparison limit")
            } else {
                let count = v["findings"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|f| matches!(f["severity"].as_str(), Some("breaking" | "unknown")))
                    .count();
                let pin = if v["latest"] == true {
                    ""
                } else {
                    ", which consumers still pin"
                };
                format!("{} versus {semver}{pin} ({count} findings)", a.worst)
            }
        }
        None => a.worst.to_owned(),
    };
    Problem::LifecycleConflict(format!(
        "This change is {why}. Create a change proposal and get it approved before publishing."
    ))
}
