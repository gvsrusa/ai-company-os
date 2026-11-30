use super::*;

pub(super) struct Decision {
    pub(super) check: Option<String>,
    pub(super) problem: Option<String>,
}
impl Decision {
    pub(super) async fn read(tx: &mut Tx, id: &str, lock: bool) -> Result<Self, Problem> {
        let row: Option<(Option<String>, Option<String>)> = sqlx::query_as(
            "SELECT check_id::text,problem FROM staging_verified_check($1::text::uuid,$2)",
        )
        .bind(id)
        .bind(lock)
        .fetch_optional(&mut **tx)
        .await?;
        let (check, problem) =
            row.unwrap_or_else(|| (None, Some("The staging deployment is not visible.".into())));
        Ok(Self { check, problem })
    }
    fn holds(&self, bound: &str) -> bool {
        self.problem.is_none() && self.check.as_deref() == Some(bound)
    }

    async fn invalidation(
        &self,
        tx: &mut Tx,
        d: &Value,
        id: &str,
        bound: &str,
    ) -> Result<Value, Problem> {
        if self.holds(bound) || d["status"] == "requested" {
            return Ok(Value::Null);
        }
        let doc: Option<String> = sqlx::query_scalar(include_str!("invalidation.sql"))
            .bind(id)
            .bind(bound)
            .bind(&self.check)
            .bind(&self.problem)
            .bind(d["id"].as_str())
            .fetch_optional(&mut **tx)
            .await?;
        doc.map(|s| serde_json::from_str(&s).map_err(|_| Problem::Internal))
            .transpose()
            .map(Option::unwrap_or_default)
    }
}

pub(super) async fn locked_invalidation(tx: &mut Tx, d: &Value) -> Result<Option<String>, Problem> {
    if d["environment"] != "production" || d["status"] == "requested" {
        return Ok(None);
    }
    let (Some(id), Some(bound)) = (
        d["stagingDeploymentId"].as_str(),
        d["stagingCheckId"].as_str(),
    ) else {
        return Ok(None);
    };
    let decision = Decision::read(tx, id, true).await?;
    let inv = decision.invalidation(tx, d, id, bound).await?;
    Ok(inv["key"].as_str().map(String::from))
}

pub(in crate::resources) async fn view(tx: &mut Tx, d: &Value) -> Result<Value, Problem> {
    if d["environment"] == "staging" {
        let id = d["id"].as_str().ok_or(Problem::Internal)?;
        let now = Decision::read(tx, id, false).await?;
        let deployments=docs(sqlx::query_scalar("SELECT json_build_object('deploymentId',id,'status',status,'checkId',staging_check_id,
            'createdAt',to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'))::text FROM deployments WHERE staging_deployment_id=$1::text::uuid
            ORDER BY created_at DESC,id DESC LIMIT 20").bind(id).fetch_all(&mut **tx).await?)?;
        return Ok(
            json!({"kind":"staging","eligible":now.problem.is_none() && now.check.is_some(),
            "reason":now.problem.as_deref().unwrap_or("Verified in staging: the deciding post-release check verified this exact artifact."),
            "checkId":now.check,"productionDeployments":deployments}),
        );
    }
    if d["environment"] != "production" {
        return Ok(Value::Null);
    }
    let rollback = !d["rollsBackDeploymentId"].is_null();
    let required=!rollback && sqlx::query_scalar::<_,bool>("SELECT require_verified_staging FROM application_release_policies WHERE application_id=$1::text::uuid")
        .bind(d["applicationId"].as_str()).fetch_optional(&mut **tx).await?.unwrap_or(false);
    let (Some(id), Some(bound)) = (
        d["stagingDeploymentId"].as_str(),
        d["stagingCheckId"].as_str(),
    ) else {
        let reason = if rollback {
            "A rollback restores an earlier production deployment exactly; staging evidence does not apply."
        } else if required && d["status"] == "requested" {
            "This application promotes to production only an artifact verified in staging. Open the verified staging deployment's trace and use “Promote this verified staging deployment”."
        } else {
            "Not promoted from a verified staging deployment."
        };
        return Ok(
            json!({"kind":"production","required":required,"stagingDeploymentId":null,"checkId":null,"holds":null,"reason":reason,"invalidation":null}),
        );
    };
    let now = Decision::read(tx, id, false).await?;
    let holds = now.holds(bound);
    let reason = if let Some(p) = &now.problem {
        format!("The staging evidence no longer holds: {p}")
    } else if holds {
        "The staging deployment of this exact artifact is verified by the check it was bound to."
            .into()
    } else {
        "The deciding staging check changed after this deployment was bound to it; promote the staging deployment again to bind the new check.".into()
    };
    let invalidation = now.invalidation(tx, d, id, bound).await?;
    Ok(
        json!({"kind":"production","required":required,"stagingDeploymentId":id,"checkId":bound,"holds":holds,"reason":reason,"invalidation":invalidation}),
    )
}
