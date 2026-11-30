use super::*;
use crate::resources::integration_input::string;
use axum::extract::Request;
pub(super) fn parse(req: &Request, create: bool) -> Result<Value, Problem> {
    let obj = input::object(req)?;
    let mut errors = Vec::new();
    let mut rules = vec![
        "artifactId",
        "revision",
        "artifactDigest",
        "restoresDeploymentId",
    ];
    let mut typed = true;
    if create {
        rules.insert(0, "environment");
        rules.insert(4, "rollsBackDeploymentId");
        if !matches!(
            obj.get("environment").and_then(Value::as_str),
            Some("development" | "staging" | "production")
        ) {
            errors.push(issue(
                "environment",
                r#"Invalid option: expected one of "development"|"staging"|"production""#,
            ));
            typed = false;
        }
    }
    for &field in &rules {
        if field == "environment" || !obj.contains_key(field) {
            continue;
        }
        let Some(v) = string(field, obj.get(field), &mut errors) else {
            typed = false;
            continue;
        };
        match field {
            "revision" if !super::build_input::hex(v, 40) => {
                errors.push(issue(field, "must be a 40-character lowercase commit SHA"))
            }
            "artifactDigest"
                if !v
                    .strip_prefix("sha256:")
                    .is_some_and(|h| super::build_input::hex(h, 64)) =>
            {
                errors.push(issue(field, "must be sha256:<64 lowercase hex>"))
            }
            _ if field.ends_with("Id") && !valid_dto_uuid(v) => {
                errors.push(issue(field, "Invalid UUID"))
            }
            _ => {}
        }
    }
    typed &= obj.keys().all(|k| rules.contains(&k.as_str()));
    input::check_keys(obj, &rules, &mut errors);
    let present = |key| {
        obj.get(key)
            .and_then(Value::as_str)
            .is_some_and(|v| !v.is_empty())
    };
    if typed {
        if create && present("restoresDeploymentId") && !present("rollsBackDeploymentId") {
            errors.push(issue(
                "restoresDeploymentId",
                "Only a rollback (rollsBackDeploymentId) restores an earlier deployment.",
            ));
        }
        if present("artifactId") {
            if create && present("rollsBackDeploymentId") {
                errors.push(issue("artifactId","A rollback restores an earlier deployment (restoresDeploymentId), not an artifact."));
            }
            if !create && present("restoresDeploymentId") {
                errors.push(issue(
                    "artifactId",
                    "Send artifactId or restoresDeploymentId, not both.",
                ));
            }
        } else if !present("restoresDeploymentId") {
            for key in ["revision", "artifactDigest"] {
                if !present(key) {
                    errors.push(issue(
                        key,
                        &format!(
                            "{key} is required unless {} is given.",
                            if create {
                                "artifactId (or, for a rollback, restoresDeploymentId)"
                            } else {
                                "restoresDeploymentId"
                            }
                        ),
                    ));
                }
            }
        }
    }
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(Value::Object(obj.clone()))
}
fn invalid(field: &str, detail: String) -> Problem {
    let errors = json!([issue(field, &detail)]);
    Problem::ValidationDetail(detail, errors)
}
pub(super) struct Artifact {
    pub repository: String,
    pub build: String,
    pub artifact: String,
    pub revision: String,
    pub digest: String,
    pub restored: Option<String>,
}
impl Artifact {
    fn row(r: &PgRow, restored: Option<String>) -> Result<Self, Problem> {
        Ok(Self {
            repository: r.try_get("repository")?,
            build: r.try_get("build")?,
            artifact: r.try_get("artifact")?,
            revision: r.try_get("revision")?,
            digest: r.try_get("digest")?,
            restored,
        })
    }
    pub fn fields(&self) -> Value {
        json!({"revision":self.revision,"artifactDigest":self.digest,"buildId":self.build,"artifactId":self.artifact,"restoresDeploymentId":self.restored})
    }
}
pub(super) async fn forward(
    tx: &mut Tx,
    application: &str,
    pick: &Value,
) -> Result<Artifact, Problem> {
    let named = pick["artifactId"].as_str();
    let rev = pick["revision"].as_str();
    let digest = pick["artifactDigest"].as_str();
    let rows=sqlx::query(r#"SELECT b.application_id::text AS app,b.repository_id::text AS repository,b.id::text AS build,a.id::text AS artifact,b.revision,a.digest,b.status,
        json_build_object('buildId',b.id,'artifactId',a.id,'repositoryId',b.repository_id,'source',b.source,'name',b.name,'externalId',b.external_id,
            'runAttempt',b.run_attempt,'finishedAt',to_char(b.finished_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'revision',b.revision,'artifactDigest',a.digest)::text AS choice
        FROM artifacts_built a JOIN builds b ON b.tenant_id=a.tenant_id AND b.id=a.build_id WHERE b.application_id=$1::text::uuid AND
        CASE WHEN $2::text IS NOT NULL THEN a.id=$2::text::uuid ELSE b.status='succeeded' AND b.revision=$3 AND a.digest=$4 END
        ORDER BY b.finished_at DESC,a.id LIMIT 21"#)
        .bind(application).bind(named).bind(rev).bind(digest).fetch_all(&mut **tx).await?;
    let Some(first) = rows.first() else {
        if named.is_some() {
            return Err(invalid(
                "artifactId",
                "artifactId is not a built artifact of this application.".into(),
            ));
        }
        return Err(Problem::LifecycleConflict(format!(
            "No succeeded build of this application at {} produced the artifact {}. Record the build first.",
            &rev.ok_or(Problem::Internal)?[..12],
            &digest.ok_or(Problem::Internal)?[..19]
        )));
    };
    let a = Artifact::row(first, None)?;
    let status: &str = first.try_get("status")?;
    if status != "succeeded" {
        return Err(Problem::LifecycleConflict(format!(
            "The build that recorded this artifact is {status}; only a succeeded build's artifact is deployed."
        )));
    }
    if rev.is_some_and(|r| r != a.revision) {
        return Err(invalid(
            "revision",
            format!(
                "The artifact was built from {}; the revision sent does not match it.",
                &a.revision[..12]
            ),
        ));
    }
    if digest.is_some_and(|d| d != a.digest) {
        return Err(invalid(
            "artifactDigest",
            format!(
                "The artifact's digest is {}; the digest sent does not match it.",
                &a.digest[..19]
            ),
        ));
    }
    if rows.len() > 1 {
        let count = if rows.len() > 20 {
            "More than 20".into()
        } else {
            rows.len().to_string()
        };
        let choices: Vec<Value> = rows
            .iter()
            .take(20)
            .map(|r| serde_json::from_str(r.try_get("choice")?).map_err(|_| Problem::Internal))
            .collect::<Result<_, _>>()?;
        return Err(Problem::ArtifactAmbiguous(
            format!(
                "{count} succeeded builds of this application at {} recorded the artifact {}. Choose the exact one: send its artifactId.",
                &a.revision[..12],
                &a.digest[..19]
            ),
            choices,
        ));
    }
    Ok(a)
}
pub(super) async fn restore(tx: &mut Tx, prior: &PgRow, pick: &Value) -> Result<Artifact, Problem> {
    let named = pick["restoresDeploymentId"].as_str();
    let revision = pick["revision"].as_str();
    let digest = pick["artifactDigest"].as_str();
    let env: &str = prior.try_get("environment")?;
    if let Some(id) = named {
        sqlx::query("SELECT 1 FROM deployments WHERE id=$1::text::uuid")
            .bind(id)
            .fetch_optional(&mut **tx)
            .await?
            .ok_or(Problem::Missing)?;
    }
    let row=sqlx::query("SELECT id::text,repository_id::text AS repository,build_id::text AS build,artifact_id::text AS artifact,revision,artifact_digest AS digest
        FROM deployments WHERE application_id=$1::text::uuid AND environment=$2 AND status IN ('succeeded','rolled_back') AND id<>$3::text::uuid AND finished_at<=$4::text::timestamptz
        AND CASE WHEN $5::text IS NOT NULL THEN id=$5::text::uuid ELSE revision=$6 AND artifact_digest=$7 END ORDER BY finished_at DESC,id DESC LIMIT 1")
        .bind(prior.try_get::<&str,_>("application")?).bind(env).bind(prior.try_get::<&str,_>("id")?).bind(prior.try_get::<Option<&str>,_>("finished")?)
        .bind(named).bind(revision).bind(digest).fetch_optional(&mut **tx).await?;
    let Some(row) = row else {
        return Err(Problem::LifecycleConflict(match named {
            Some(id) => format!(
                "A rollback restores an earlier deployment of this application that went live in {env} before the one it replaces; {id} is not one."
            ),
            None => format!(
                "No earlier deployment of this application in {env} ran {} with the artifact {}. Choose the deployment to restore (restoresDeploymentId).",
                &revision.ok_or(Problem::Internal)?[..12],
                &digest.ok_or(Problem::Internal)?[..19]
            ),
        }));
    };
    let a = Artifact::row(&row, Some(row.try_get("id")?))?;
    if a.revision == prior.try_get::<&str, _>("revision")?
        && a.digest == prior.try_get::<&str, _>("digest")?
    {
        return Err(Problem::LifecycleConflict(format!(
            "The deployment to restore ran exactly the artifact live now ({}, {}); restoring it would change nothing. Choose an earlier deployment of another revision or artifact.",
            &a.revision[..12],
            &a.digest[..19]
        )));
    }
    if revision.is_some_and(|r| r != a.revision) || digest.is_some_and(|d| d != a.digest) {
        return Err(Problem::LifecycleConflict(format!(
            "The deployment to restore ran {} with the artifact {}; the revision and digest sent do not match it.",
            &a.revision[..12],
            &a.digest[..19]
        )));
    }
    Ok(a)
}
