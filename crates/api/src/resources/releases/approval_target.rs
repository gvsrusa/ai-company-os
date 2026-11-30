use super::*;

fn shape(v: &Value, required: &[&str], optional: &[&str]) -> bool {
    v.as_object().is_some_and(|map| {
        required.iter().all(|k| map.contains_key(*k))
            && map
                .keys()
                .all(|k| required.contains(&k.as_str()) || optional.contains(&k.as_str()))
    })
}
fn uuid(v: &Value) -> bool {
    v.as_str().is_some_and(valid_dto_uuid)
}
fn sha(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        s.len() == 40
            && s.bytes()
                .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
    })
}
fn digest(v: &Value) -> bool {
    v.as_str().is_some_and(input::content_digest)
}
fn valid(t: &Value) -> bool {
    if !shape(
        t,
        &[
            "deploymentId",
            "applicationId",
            "environment",
            "revision",
            "artifactDigest",
        ],
        &[
            "artifactId",
            "buildId",
            "repositoryId",
            "replaces",
            "stagingEvidence",
        ],
    ) || !uuid(&t["deploymentId"])
        || !uuid(&t["applicationId"])
        || !matches!(
            t["environment"].as_str(),
            Some("development" | "staging" | "production")
        )
        || !sha(&t["revision"])
        || !digest(&t["artifactDigest"])
    {
        return false;
    }
    if ["artifactId", "buildId", "repositoryId"]
        .iter()
        .any(|k| t.get(k).is_some_and(|v| !uuid(v)))
    {
        return false;
    }
    if let Some(v) = t.get("replaces").filter(|v| !v.is_null())
        && (!shape(
            v,
            &["deploymentId", "revision"],
            &["artifactDigest", "buildId"],
        ) || !uuid(&v["deploymentId"])
            || !sha(&v["revision"])
            || v.get("artifactDigest").is_some_and(|v| !digest(v))
            || v.get("buildId").is_some_and(|v| !uuid(v)))
    {
        return false;
    }
    t.get("stagingEvidence").is_none_or(|v| {
        shape(v, &["deploymentId", "checkId"], &[])
            && uuid(&v["deploymentId"])
            && uuid(&v["checkId"])
    })
}
pub(in crate::resources) async fn verify_approval(tx: &mut Tx, t: &Value) -> Result<(), Problem> {
    if !valid(t) {
        return Err(Problem::Internal);
    }
    let app = t["applicationId"].as_str();
    let environment = t["environment"].as_str().ok_or(Problem::Internal)?;
    let revision = &t["revision"].as_str().ok_or(Problem::Internal)?[..12];
    let stale = |s| Problem::ApprovalConflict("release_predecessor_stale", s);
    if let Some(previous) = t.get("replaces") {
        let live:Option<(String,String)>=sqlx::query_as("SELECT id::text,revision FROM deployments WHERE application_id=$1::text::uuid AND environment=$2 AND status='succeeded' ORDER BY finished_at DESC NULLS LAST,created_at DESC,id DESC LIMIT 1").bind(app).bind(environment).fetch_optional(&mut **tx).await?;
        if live.as_ref().map(|(id, _)| id.as_str()) != previous["deploymentId"].as_str() {
            let was = previous["revision"]
                .as_str()
                .map(|s| &s[..12])
                .unwrap_or("nothing (a first launch)");
            let now = live
                .as_ref()
                .map(|(id, s)| {
                    format!(
                        "{} (deployment {})",
                        s.chars().take(12).collect::<String>(),
                        &id[..8]
                    )
                })
                .unwrap_or_else(|| "nothing".into());
            let new = live
                .as_ref()
                .map(|(_, s)| s.chars().take(12).collect::<String>())
                .unwrap_or_else(|| "nothing".into());
            return Err(stale(format!(
                "This approval reviewed {was} → {revision} in {environment}, but {now} is live there now. Request a new approval to review {new} → {revision}; nothing was changed."
            )));
        }
    } else if environment == "production" {
        return Err(stale(format!(
            "This approval was requested before production approvals named the release they replace, so it needs a fresh review. Request a new approval for {revision}."
        )));
    }
    let row=sqlx::query("SELECT d.staging_deployment_id::text AS staging,d.staging_check_id::text AS check_id,coalesce(p.require_verified_staging,false) AS required
        FROM deployments d LEFT JOIN application_release_policies p ON p.application_id=d.application_id
        WHERE d.id=$1::text::uuid AND d.environment='production' AND d.rolls_back_deployment_id IS NULL")
        .bind(t["deploymentId"].as_str()).fetch_optional(&mut **tx).await?;
    let Some(row) = row else {
        return Ok(());
    };
    let staging: Option<&str> = row.try_get("staging")?;
    let check: Option<&str> = row.try_get("check_id")?;
    if staging != t["stagingEvidence"]["deploymentId"].as_str()
        || check != t["stagingEvidence"]["checkId"].as_str()
    {
        return Err(Problem::StagingStale("The approval covers other staging evidence than this deployment carries now. Request a new approval.".into()));
    }
    let (Some(staging), Some(check)) = (staging, check) else {
        return if row.try_get("required")? {
            Err(Problem::ApprovalConflict("staging_evidence_required","This application promotes to production only an artifact verified in staging. Open the verified staging deployment's trace and use “Promote this verified staging deployment”.".into()))
        } else {
            Ok(())
        };
    };
    let state = staging_view::Decision::read(tx, staging, true).await?;
    if let Some(why) = state.problem {
        return Err(Problem::StagingStale(format!(
            "The staging evidence no longer holds: {why} Nothing was sent to a provider."
        )));
    }
    if state.check.as_deref() != Some(check) {
        return Err(Problem::StagingStale("The deciding staging check changed after this deployment was bound to it. Review the new check, promote the staging deployment again to bind it, and request a new approval.".into()));
    }
    Ok(())
}
