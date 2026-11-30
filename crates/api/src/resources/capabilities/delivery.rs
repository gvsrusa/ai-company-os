mod release;
use super::*;
use crate::tenants::{issue, type_name};
use std::collections::HashSet;

struct Delivery {
    version: String,
    evidence: Vec<String>,
    reason: String,
}

fn fields(req: &Request) -> Result<Delivery, Problem> {
    let obj = input::object(req)?;
    let mut errors = vec![];
    let version = create::uuid(
        obj.get("interfaceVersionId"),
        "interfaceVersionId",
        &mut errors,
    );
    let items = obj.get("providerEvidenceIds");
    let mut evidence = vec![];
    if let Some(list) = items.and_then(Value::as_array) {
        for (i, v) in list.iter().enumerate() {
            if let Some(key) =
                create::uuid(Some(v), &format!("providerEvidenceIds.{i}"), &mut errors)
            {
                evidence.push(key.to_owned());
            }
        }
        if list.is_empty() {
            errors.push(issue(
                "providerEvidenceIds",
                "Too small: expected array to have >=1 items",
            ));
        }
        if list.len() > 20 {
            errors.push(issue(
                "providerEvidenceIds",
                "Too big: expected array to have <=20 items",
            ));
        }
    } else {
        errors.push(issue(
            "providerEvidenceIds",
            &format!(
                "Invalid input: expected array, received {}",
                type_name(items)
            ),
        ));
    }
    let reason = input::text(obj.get("reason"), "reason", 1, 2000, &mut errors);
    input::check_keys(
        obj,
        &["interfaceVersionId", "providerEvidenceIds", "reason"],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(Delivery {
        version: version.ok_or(Problem::Internal)?.to_ascii_lowercase(),
        evidence,
        reason: reason.ok_or(Problem::Internal)?.into(),
    })
}

pub(super) async fn handler(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    deliver(&app, &id, &key, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}

async fn publish(
    ctx: &mut TenantScope,
    id: &RequestId,
    row: &PgRow,
    version: &str,
    evidence: &str,
    reason: &str,
) -> Result<(), Problem> {
    Decision {
        company: row.try_get("company_id")?,
        request: row.try_get("id")?,
        evidence: Some(evidence),
        delivered: Some(version),
        provider_task: None,
        alternative: None,
        action: None,
    }
    .apply(
        ctx,
        id,
        row.try_get("version")?,
        StateChange {
            from: "provider_review",
            to: "published",
            kind: "published",
            reason,
        },
    )
    .await?;
    Ok(())
}

async fn evidence(tx: &mut Tx, row: &PgRow, input: &Delivery) -> Result<String, Problem> {
    let records=sqlx::query("SELECT e.id::text, e.subject_id=$3::text::uuid OR coalesce(e.subject_id=$4::text::uuid,false) OR EXISTS(
        SELECT 1 FROM pull_requests p JOIN repositories rp ON rp.id=p.repository_id WHERE rp.application_id=$5::text::uuid AND p.id=e.subject_id)
        OR EXISTS(SELECT 1 FROM agent_runs r WHERE r.task_id=$4::text::uuid AND r.id=e.subject_id) AS allowed FROM evidence_records e
        WHERE e.id=ANY($1::text[]::uuid[]) AND e.company_id=$2::text::uuid")
        .bind(&input.evidence).bind(row.try_get::<&str,_>("company_id")?).bind(&input.version).bind(row.try_get::<Option<&str>,_>("provider_task_id")?)
        .bind(row.try_get::<&str,_>("provider_application_id")?).fetch_all(&mut **tx).await?;
    for r in &records {
        if !r.try_get::<bool, _>("allowed")? {
            return Err(Problem::InvalidInput(
                "Provider evidence must be about the delivered version or the provider team’s own task, runs or pull requests.",
                json!([issue(
                    "providerEvidenceIds",
                    "not provider evidence for this request"
                )]),
            ));
        }
    }
    if records.len() != input.evidence.iter().collect::<HashSet<_>>().len() {
        return Err(Problem::InvalidDetail(
            "Every provider evidence id must exist in this company.",
        ));
    }
    Ok(records.first().ok_or(Problem::Internal)?.try_get("id")?)
}

const ROW:&str="SELECT id::text,company_id::text,requested_by::text,version,title,state,target_environment,provider_application_id::text,
    provider_task_id::text,consolidated_into_id::text FROM capability_requests WHERE id=$1::text::uuid FOR UPDATE";

async fn deliver(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "reuse.decide").await?;
    let key = uuid_param("requestId", key)?;
    let expected = write::expected(req.headers())?;
    let input = fields(&req)?;
    let row = sqlx::query(ROW)
        .bind(&key)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
    let version: i32 = row.try_get("version")?;
    if expected != i64::from(version) {
        return Err(Problem::PreconditionFailed(
            "The request changed since you loaded it.",
            Some(version),
        ));
    }
    if !matches!(ctx.role.as_str(), "owner" | "admin")
        || row.try_get::<&str, _>("requested_by")? == ctx.user
    {
        return Err(Problem::ForbiddenDetail(
            "Provider delivery is recorded by the provider team’s owner or admin, not the requester.",
        ));
    }
    if let Some(parent)=row.try_get::<Option<&str>,_>("consolidated_into_id")?
        && let Some(title)=sqlx::query_scalar::<_,String>("SELECT title FROM capability_requests WHERE id=$1::text::uuid AND state NOT IN ('cancelled','expired','rejected')").bind(parent).fetch_optional(&mut *ctx.tx).await? {
        return Err(Problem::LifecycleConflict(format!("This request is consolidated into \"{title}\" ({parent}); the provider acts on that request.")));
    }
    let state: &str = row.try_get("state")?;
    if state != "provider_review" {
        return Err(Problem::LifecycleConflict(format!(
            "Delivery is recorded from provider review (this request is {}).",
            state.replacen('_', " ", 1)
        )));
    }
    let v=sqlx::query("SELECT environments,semantic_version FROM interface_versions WHERE id=$1::text::uuid AND application_id=$2::text::uuid")
        .bind(&input.version).bind(row.try_get::<&str,_>("provider_application_id")?).fetch_optional(&mut *ctx.tx).await?.ok_or_else(||Problem::InvalidInput(
            "The delivered version must be a published version of the provider application.",json!([issue("interfaceVersionId","not a provider version")])))?;
    let envs: Vec<String> = v.try_get("environments")?;
    let env = row.try_get::<String, _>("target_environment")?;
    if !envs.contains(&env) {
        return Err(Problem::InvalidMessage(format!(
            "The version is not published for {env}."
        )));
    }
    let ev = evidence(&mut ctx.tx, &row, &input).await?;
    publish(&mut ctx, id, &row, &input.version, &ev, &input.reason).await?;
    let provider = row.try_get::<Option<&str>, _>("provider_task_id")?;
    if let Some(task) = provider {
        release::accept_provider(&mut ctx, id, &row, task).await?;
    }
    let mut started = vec![];
    release::consumers(app, &mut ctx, id, &row, &mut started).await?;
    let children:Vec<String>=sqlx::query_scalar("SELECT id::text FROM capability_requests WHERE consolidated_into_id=$1::text::uuid AND state NOT IN ('rejected','cancelled','expired','verified_closed') ORDER BY created_at,id").bind(&key).fetch_all(&mut *ctx.tx).await?;
    let title = row.try_get::<&str, _>("title")?;
    let shared_reason = String::from_utf16_lossy(
        &format!("{} (via consolidated request \"{title}\")", input.reason)
            .encode_utf16()
            .take(2000)
            .collect::<Vec<_>>(),
    );
    for child in children {
        let mut r = sqlx::query(ROW)
            .bind(&child)
            .fetch_one(&mut *ctx.tx)
            .await?;
        if r.try_get::<&str, _>("state")? != "provider_review" {
            consolidation::catch_up(
                &mut ctx,
                id,
                &r,
                consolidation::Primary {
                    state: "provider_review",
                    title,
                    reason: &input.reason,
                    task: None,
                    alternative: None,
                },
                r.try_get("version")?,
            )
            .await?;
            r = sqlx::query(ROW)
                .bind(&child)
                .fetch_one(&mut *ctx.tx)
                .await?;
        }
        if r.try_get::<&str, _>("state")? != "provider_review" {
            continue;
        }
        let env = r.try_get::<String, _>("target_environment")?;
        if !envs.contains(&env) {
            let reason = format!(
                "The shared delivery ({}) is not published for {env}; this request stays unpublished.",
                v.try_get::<&str, _>("semantic_version")?
            );
            release::note(
                &mut ctx,
                id,
                &r,
                "delivery_not_applicable",
                &reason,
                json!({"primaryRequestId":key}),
                json!({"primaryRequestId":key}),
            )
            .await?;
            continue;
        }
        publish(&mut ctx, id, &r, &input.version, &ev, &shared_reason).await?;
        release::consumers(app, &mut ctx, id, &r, &mut started).await?;
    }
    if let Some(task) = provider {
        let waiting:Vec<String>=sqlx::query_scalar("SELECT d.task_id::text FROM task_dependencies d JOIN task_run_intents i ON i.task_id=d.task_id AND i.state='active' WHERE d.depends_on_task_id=$1::text::uuid")
            .bind(task).fetch_all(&mut *ctx.tx).await?;
        started.extend(
            tasks::released(
                app,
                &mut ctx,
                id,
                &waiting,
                &json!({"capabilityRequestId":key}),
            )
            .await?,
        );
    }
    let dto = requests(&mut ctx.tx, None, Some(&key))
        .await?
        .pop()
        .ok_or(Problem::Missing)?;
    ctx.tx.commit().await?;
    tasks::settle(app, &ctx.tenant, &ctx.user, id, &mut started).await;
    Ok(write::versioned(dto))
}
