use super::*;
mod check;
pub(super) mod recovery;
use crate::resources::integration_input::uuid;
use axum::{extract::Request, http::StatusCode};
pub(super) use check::handle as check;

fn outside(message: impl Into<String>, field: &str) -> Problem {
    let message = message.into();
    let errors = json!([issue(field, &message)]);
    Problem::VerificationScope(message, errors)
}
fn invalid(message: &str, field: &str) -> Problem {
    Problem::ValidationDetail(message.into(), json!([issue(field, message)]))
}

fn scope_problem(d: &Value, app: Option<&str>, env: Option<&str>, what: &str) -> Option<String> {
    let app = match app {
        Some(app) => app,
        None => {
            return Some(format!(
                "{what} names no application yet; triage it to an application first."
            ));
        }
    };
    if d["applicationId"] != app {
        return Some(format!(
            "{what} belongs to another application than this deployment."
        ));
    }
    env.filter(|env| d["environment"] != *env).map(|env| {
        format!(
            "{what} was reported from {env}; this deployment is to {}.",
            d["environment"].as_str().unwrap_or_default()
        )
    })
}

async fn record(
    ctx: &mut TenantScope,
    id: &RequestId,
    d: &Value,
    action: &str,
    event: &str,
    data: Value,
) -> Result<Response, Problem> {
    let key = d["id"].as_str().ok_or(Problem::Internal)?;
    let change = Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key,
        kind: "deployment",
        version: d["version"].as_i64().ok_or(Problem::Internal)? as i32,
    };
    let mut metadata = data.clone();
    metadata["applicationId"] = d["applicationId"].clone();
    metadata["environment"] = d["environment"].clone();
    let mut payload = data;
    payload["id"] = json!(key);
    change
        .record(&mut ctx.tx, action, event, metadata, payload)
        .await?;
    Ok((
        StatusCode::CREATED,
        Entity(verification::view(&mut ctx.tx, key).await?),
    )
        .into_response())
}

pub(super) async fn link(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    create_link(&app, &id, &key, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}
async fn create_link(
    app: &App,
    id: &RequestId,
    key: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "signal.write").await?;
    let key = uuid_param("deploymentId", key)?;
    let obj = input::object(&req)?;
    let mut errors = vec![];
    let signal = obj
        .get("signalId")
        .and_then(|v| uuid("signalId", Some(v), &mut errors));
    let change = obj
        .get("changeRecordId")
        .and_then(|v| uuid("changeRecordId", Some(v), &mut errors));
    let note = obj
        .get("note")
        .and_then(|v| input::text(Some(v), "note", 1, 2000, &mut errors));
    input::check_keys(obj, &["signalId", "changeRecordId", "note"], &mut errors);
    if errors.iter().all(|e| {
        e["path"] != "(body)"
            && !e["message"]
                .as_str()
                .unwrap_or("")
                .starts_with("Invalid input:")
    }) && signal.is_some() == change.is_some()
    {
        errors.push(issue(
            "signalId",
            "name exactly one of signalId or changeRecordId",
        ));
    }
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let d = deploy::detail(&mut ctx.tx, &key).await?;
    let (field, subject, what, sql) = if let Some(subject) = signal {
        (
            "signalId",
            subject,
            "The signal",
            "SELECT company_id::text,application_id::text,environment,id::text AS signal_id FROM signals WHERE id=$1::text::uuid",
        )
    } else {
        (
            "changeRecordId",
            change.ok_or(Problem::Internal)?,
            "The change record’s signal",
            "SELECT c.company_id::text,s.application_id::text,s.environment,c.signal_id::text FROM change_records c LEFT JOIN signals s ON s.id=c.signal_id WHERE c.id=$1::text::uuid",
        )
    };
    let target = sqlx::query(sql)
        .bind(subject)
        .fetch_optional(&mut *ctx.tx)
        .await?;
    let target = target
        .filter(|r| r.try_get::<&str, _>("company_id").ok() == d["companyId"].as_str())
        .ok_or_else(|| {
            invalid(
                if signal.is_some() {
                    "signalId is not a signal of this company."
                } else {
                    "changeRecordId is not a change record of this company."
                },
                field,
            )
        })?;
    if target.try_get::<Option<&str>, _>("signal_id")?.is_none() {
        return Err(outside(
            "The change record remediates no signal, so its application is not established.",
            field,
        ));
    }
    if let Some(p) = scope_problem(
        &d,
        target.try_get("application_id")?,
        target.try_get("environment")?,
        what,
    ) {
        return Err(outside(p, field));
    }
    let link:String=sqlx::query_scalar("INSERT INTO deployment_verification_links(tenant_id,company_id,deployment_id,signal_id,change_record_id,note,linked_by)
        VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,$6,$7::text::uuid) RETURNING id::text")
        .bind(&ctx.tenant).bind(d["companyId"].as_str()).bind(&key).bind(signal).bind(change).bind(note).bind(&ctx.user).fetch_one(&mut *ctx.tx)
        .await.map_err(|e|match e.as_database_error() {
            Some(db) if db.is_unique_violation()=>Problem::ResourceConflict("That record is already linked to this deployment."),
            Some(db) if db.is_check_violation()=>outside("The record does not belong to this deployment’s application and environment.",field),
            _=>e.into(),
        })?;
    let result = record(
        &mut ctx,
        id,
        &d,
        "deployment.verification_linked",
        "DeploymentVerificationLinked",
        json!({"linkId":link,"signalId":signal,"changeRecordId":change}),
    )
    .await?;
    ctx.tx.commit().await?;
    Ok(result)
}

pub(super) async fn withdraw(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((key, link)): Path<(String, String)>,
    req: Request,
) -> Response {
    withdraw_link(&app, &id, &key, &link, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}
async fn withdraw_link(
    app: &App,
    id: &RequestId,
    key: &str,
    link: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "signal.write").await?;
    let key = uuid_param("deploymentId", key)?;
    let link = uuid_param("linkId", link)?;
    let obj = input::object(&req)?;
    let mut errors = vec![];
    let reason = input::text(obj.get("reason"), "reason", 1, 2000, &mut errors);
    input::check_keys(obj, &["reason"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let d = deploy::detail(&mut ctx.tx, &key).await?;
    let target=sqlx::query("SELECT signal_id::text,change_record_id::text FROM deployment_verification_links WHERE id=$1::text::uuid AND deployment_id=$2::text::uuid")
        .bind(&link).bind(&key).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
    sqlx::query("INSERT INTO deployment_verification_link_withdrawals (tenant_id,company_id,deployment_id,link_id,reason,withdrawn_by)
        VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6::text::uuid)")
        .bind(&ctx.tenant).bind(d["companyId"].as_str()).bind(&key).bind(&link).bind(reason).bind(&ctx.user).execute(&mut *ctx.tx)
        .await.map_err(|e|if e.as_database_error().is_some_and(|db|db.is_unique_violation()){Problem::ResourceConflict("That link was already withdrawn.")}else{e.into()})?;
    let change: Option<&str> = target.try_get("change_record_id")?;
    let flagged:Vec<String>=sqlx::query_scalar("SELECT DISTINCT v.id::text FROM deployment_verifications v JOIN deployment_verification_evidence ev ON ev.verification_id=v.id
        JOIN evidence_records r ON r.id=ev.evidence_id WHERE v.deployment_id=$1::text::uuid AND r.subject_type='change_record' AND r.subject_id=$2::text::uuid ORDER BY v.id::text")
        .bind(&key).bind(change).fetch_all(&mut *ctx.tx).await?;
    let result=record(&mut ctx,id,&d,"deployment.verification_link_withdrawn","DeploymentVerificationLinkWithdrawn",json!({"linkId":link,"signalId":target.try_get::<Option<&str>,_>("signal_id")?,"changeRecordId":change,"flaggedCheckIds":flagged})).await?;
    ctx.tx.commit().await?;
    Ok(result)
}
