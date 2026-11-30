use super::*;
pub(super) async fn citations(
    tx: &mut Tx,
    task: &str,
    run: Option<&str>,
    ids: &[&str],
) -> Result<Vec<PgRow>, Problem> {
    if let Some(run) = run {
        let visible = sqlx::query(
            "SELECT 1 FROM agent_runs WHERE id=$1::text::uuid AND task_id=$2::text::uuid",
        )
        .bind(run)
        .bind(task)
        .fetch_optional(&mut **tx)
        .await?;
        if visible.is_none() {
            return Err(Problem::MissingFields(
                "The reviewed run is not a run of this task.",
                json!([issue("reviewedRunId", "Not a run of this task.")]),
            ));
        }
    }
    if ids.is_empty() {
        return Ok(vec![]);
    }
    let rows = sqlx::query(include_str!("citations.sql"))
        .bind(task)
        .bind(ids)
        .fetch_all(&mut **tx)
        .await?;
    if rows.len() != ids.len() {
        return Err(Problem::MissingFields(
            "Cited evidence must be recorded for this task, its runs or its pull requests.",
            json!([issue(
                "evidenceIds",
                "Not evidence of this task, its runs or its pull requests."
            )]),
        ));
    }
    Ok(rows)
}
pub(super) async fn cite(
    ctx: &mut TenantScope,
    task: &Value,
    transition: &str,
    evidence: &[PgRow],
) -> Result<(), Problem> {
    for row in evidence {
        let mut summary: Value =
            serde_json::from_str(row.try_get("summary")?).map_err(|_| Problem::Internal)?;
        if !summary.is_object() {
            summary = json!({});
        }
        if aicos_js_json::stringify::ordinary(&summary).len() > 6000 {
            summary = json!({"omitted":"summary too long to cite"});
        }
        let origin = String::from_utf16_lossy(
            &row.try_get::<&str, _>("origin")?
                .encode_utf16()
                .take(500)
                .collect::<Vec<_>>(),
        );
        let uri = row
            .try_get::<Option<&str>, _>("artifact_uri")?
            .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 2000);
        sqlx::query("INSERT INTO task_transition_evidence(tenant_id,company_id,task_id,transition_id,evidence_id,evidence_type,origin,artifact_uri,summary,content_sha256,observed_at,created_by)
         VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,$6,$7,$8,$9::text::jsonb,$10,$11::text::timestamptz,$12::text::uuid)")
         .bind(&ctx.tenant)
        .bind(task["companyId"].as_str())
        .bind(task["id"].as_str())
        .bind(transition)
        .bind(row.try_get::<&str,_>("id")?)
        .bind(row.try_get::<&str,_>("evidence_type")?)
        .bind(origin)
        .bind(uri)
        .bind(summary.to_string())
        .bind(row.try_get::<Option<&str>,_>("content_sha256")?)
        .bind(row.try_get::<Option<&str>,_>("observed")?)
        .bind(&ctx.user)
        .execute(&mut *ctx.tx)
        .await?;
    }
    Ok(())
}
pub(super) async fn record(
    ctx: &mut TenantScope,
    task: &Value,
    transition: &str,
    review: &Value,
    basis: &str,
    pr: &Value,
    cited: &[String],
) -> Result<Value, Problem> {
    let selection = if review.get("reviewedPullRequest").is_some() {
        "reviewed"
    } else if review["noPullRequestReviewed"] == true {
        "none_reviewed"
    } else {
        "not_stated"
    };
    let evidence = if !cited.is_empty() {
        "cited"
    } else if review["noEvidenceCited"] == true {
        "none_cited"
    } else {
        "not_stated"
    };
    sqlx::query(include_str!("receipt.sql"))
        .bind(&ctx.tenant)
        .bind(task.to_string())
        .bind(transition)
        .bind(&ctx.user)
        .bind(basis)
        .bind(review["reason"].as_str())
        .bind(review["reviewedRunId"].as_str())
        .bind(evidence)
        .bind(selection)
        .bind(pr.to_string())
        .execute(&mut *ctx.tx)
        .await?;
    if let Some(entries) = review["criterionAssessments"]
        .as_array()
        .filter(|v| !v.is_empty())
    {
        let data = json!(entries).to_string();
        sqlx::query("INSERT INTO task_acceptance_criterion_assessments(tenant_id,company_id,task_id,transition_id,created_by,position,criterion,assessment)
            SELECT r.tenant_id,r.company_id,r.task_id,r.transition_id,r.reviewer_id,(j->>'position')::numeric::int,j->>'criterion',j->>'assessment'
            FROM task_acceptance_receipts r CROSS JOIN jsonb_array_elements($2::text::jsonb) AS j WHERE r.transition_id=$1::text::uuid")
        .bind(transition)
        .bind(&data)
        .execute(&mut *ctx.tx)
        .await?;
        sqlx::query("INSERT INTO task_acceptance_criterion_evidence(tenant_id,company_id,task_id,transition_id,created_by,position,evidence_id)
            SELECT r.tenant_id,r.company_id,r.task_id,r.transition_id,r.reviewer_id,(j->>'position')::numeric::int,e::uuid
            FROM task_acceptance_receipts r CROSS JOIN jsonb_array_elements($2::text::jsonb) AS j CROSS JOIN jsonb_array_elements_text(j->'evidenceIds') AS e WHERE r.transition_id=$1::text::uuid")
        .bind(transition)
        .bind(&data)
        .execute(&mut *ctx.tx)
        .await?;
    }
    Ok(
        json!({"taskVersion":task["version"],"evidenceBasis":evidence,"pullRequestId":pr["id"],"pullRequestHeadSha":pr["headSha"],"pullRequestSelection":selection,"pullRequestObservationSha256":pr["checksObservationSha256"]}),
    )
}
