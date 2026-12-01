//! A single leased planning call is never offered again. Once leased, a lost or malformed
//! response leaves its reservation ambiguous. Before lease it can be released safely.
use super::{ActivityContext, ActivityError, PlanningActivities, WorkEnvelope, text};
use crate::hosted::spend::{self, Call, integer};
use serde_json::{Value, json};
use std::time::{Duration, Instant};

pub(super) enum Attempt {
    Answer(Value, i64),
    Credential(String),
    Refused(String),
    Lost(String),
    Stopped(bool),
    Provider {
        message: String,
        transient: bool,
        unknown: bool,
    },
}
pub(super) struct Request<'a> {
    pub call: Call,
    pub messages: &'a Value,
    pub endpoint: Value,
    pub allowance: u64,
    pub deadline: Instant,
    pub index: i32,
}
fn required_release() -> &'static str {
    static RELEASES: std::sync::LazyLock<Value> = std::sync::LazyLock::new(|| {
        serde_json::from_str(include_str!(
            "../../../../packages/domain/src/pool-feature-releases.json"
        ))
        .expect("pool feature releases")
    });
    RELEASES["plan_call"].as_str().expect("plan_call release")
}
async fn cancel(
    app: &PlanningActivities,
    scope: &WorkEnvelope,
    id: &str,
) -> Result<(), ActivityError> {
    let mut tx = app.host.transaction(scope).await?;
    sqlx::query("UPDATE pool_jobs SET status='cancelled',lease_expires_at=NULL,finished_at=now() WHERE id=$1::text::uuid AND status IN ('queued','leased')").bind(id).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(())
}
pub(super) async fn attempt(
    app: &PlanningActivities,
    ctx: &ActivityContext,
    scope: &WorkEnvelope,
    d: &Value,
    request: Request<'_>,
) -> Result<Attempt, ActivityError> {
    use Attempt::*;
    let Request {
        call,
        messages,
        mut endpoint,
        allowance,
        deadline,
        index,
    } = request;
    let release = format!("aicos-private-worker/{}", required_release());
    let pool = text(d, "worker_pool_id");
    if !app.host.pools_enabled {
        return Ok(Refused("Private worker pools are disabled on this deployment (WORKER_POOLS_ENABLED is not true), so the planner on its pool cannot run; no model was called.".into()));
    }
    let mut tx = app.host.transaction(scope).await?;
    let online=sqlx::query_scalar::<_,bool>("SELECT coalesce(last_seen_at>now()-interval '120 seconds',false) FROM worker_pools WHERE id=$1::text::uuid AND company_id=$2::text::uuid AND status='active'").bind(pool).bind(text(d,"company_id")).fetch_optional(&mut *tx).await?;
    tx.commit().await?;
    match online {
        None => {
            return Ok(Refused(format!(
                "The private worker pool {} plans on was revoked, so no planning call was sent. Assign another pool or the platform worker, then draft the plan again.",
                text(d, "planner_name")
            )));
        }
        Some(false) => {
            return Ok(Refused(format!(
                "pool_offline: no private worker of the pool has been seen recently, so no planning call was sent. Start a worker of the pool ({release} or later), then generate the plan again."
            )));
        }
        _ => (),
    }
    if let Some((alias, _)) = call
        .route
        .strip_prefix("openai-compatible:")
        .and_then(|s| s.split_once(':'))
    {
        if endpoint.is_null() {
            return Ok(Refused(format!(
                "model route {} is unavailable: no model endpoint \"{alias}\" is configured for this company",
                call.route
            )));
        }
        let reference = text(&endpoint, "credentialRef");
        if reference.starts_with("vault:") {
            return Ok(Credential(format!(
                "The model endpoint \"{alias}\" uses the credential {reference}, which is in the company secret store. A private worker pool resolves credentials from its own environment and is never sent secret store material, so the planner on the pool cannot use it. Point the endpoint at an env: reference that the pool's host sets, then generate the plan again."
            )));
        }
        if let Some(o) = endpoint.as_object_mut() {
            o.remove("version");
            o.remove("storeCompletions");
        }
    }
    let input = json!({"tenantId":scope.tenant_id,"planningRunId":scope.run_id,"draftId":d["id"],"route":call.route,"endpoint":endpoint,"messages":messages,"maxOutputTokens":allowance,"timeoutMs":deadline.saturating_duration_since(Instant::now()).as_millis().clamp(1000,3_600_000) as u64});
    if input.to_string().len() > 1_048_576 {
        return Ok(Refused("the planning call is larger than the 1048576-byte pool job limit; shorten the objective or the selected requirements".into()));
    }
    let reservation = match spend::reserve(&app.host, scope, &call, None, true).await {
        Err(ActivityError::Application(e)) if e.type_name() == Some("PlanGenerationStopped") => {
            return Ok(Stopped(false));
        }
        other => other?,
    };
    if reservation["outcome"] != "reserved" {
        let (_, message) = spend::refusal(&reservation, &call.route);
        return Ok(Refused(format!(
            "The planning run was not started on {}: {message}.",
            call.route
        )));
    }
    let insert = async {
        let mut tx = app.host.transaction(scope).await?;
        let id=sqlx::query_scalar::<_,String>("INSERT INTO pool_jobs(tenant_id,company_id,pool_id,plan_draft_id,seq,kind,input) VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,'plan_step',$6) RETURNING id::text").bind(&scope.tenant_id).bind(text(d,"company_id")).bind(pool).bind(text(d,"id")).bind(index).bind(input).fetch_one(&mut *tx).await?;
        tx.commit().await?;
        Ok::<_, sqlx::Error>(id)
    };
    let id = match insert.await {
        Ok(id) => id,
        Err(e) => {
            spend::release(
                &app.host,
                scope,
                &call.key,
                "the planning call was not handed to the pool",
            )
            .await?;
            if e.as_database_error()
                .is_some_and(|e| e.message().contains("plan_generation_stopped"))
            {
                return Ok(Stopped(false));
            }
            return Err(e.into());
        }
    };
    let wait=async{
        let mut queued=Instant::now();
        loop{
            ctx.record_heartbeat(()).await?;
            let late=Instant::now()>deadline;
            let mut tx=app.host.transaction(scope).await?;
            for sql in [
                "UPDATE pool_jobs SET status='expired',lease_expires_at=NULL,finished_at=now(),error_type='PoolJobLeaseLost',error_message='the private worker that took the planning call stopped renewing its lease; the call may have been made' WHERE id=$1::text::uuid AND status='leased' AND lease_expires_at<=now()",
                "UPDATE pool_jobs SET status='expired',lease_expires_at=NULL,finished_at=now(),error_type='PlanningDeadlinePassed',error_message='the planning run''s time limit ended before a private worker took the call' WHERE id=$1::text::uuid AND status='queued' AND deadline_at<=clock_timestamp()",
            ]{sqlx::query(sql).bind(&id).execute(&mut *tx).await?;}
            if late{sqlx::query("UPDATE pool_jobs SET status='cancelled',lease_expires_at=NULL,finished_at=now() WHERE id=$1::text::uuid AND status IN ('queued','leased')").bind(&id).execute(&mut *tx).await?;}
            let job=sqlx::query_scalar::<_,Value>("SELECT jsonb_build_object('status',j.status,'result',j.result,'attempts',j.attempts,'error_type',j.error_type,'error_message',j.error_message,'passed_over_version',j.passed_over_version,'draft',d.status) FROM pool_jobs j JOIN plan_drafts d ON d.id=j.plan_draft_id WHERE j.id=$1::text::uuid FOR UPDATE OF j").bind(&id).fetch_one(&mut *tx).await?;
            let status=text(&job,"status");let sent=integer(&job["attempts"])>0;
            let timed_out=status=="queued" && queued.elapsed()>Duration::from_secs(app.host.pickup_seconds);
            if timed_out{sqlx::query("UPDATE pool_jobs SET status='cancelled',lease_expires_at=NULL,finished_at=now() WHERE id=$1::text::uuid AND status='queued'").bind(&id).execute(&mut *tx).await?;}
            tx.commit().await?;
            if status=="completed"{return answered(app,scope,&call,&job["result"]).await}
            if job["draft"]!="generating"{
                if sent{spend::ambiguous(&app.host,scope,&call.key,"the plan draft stopped generating while the pool worked",None).await?}
                else{spend::release(&app.host,scope,&call.key,"the plan draft stopped generating before a worker took the call").await?}
                return Ok(Stopped(sent))
            }
            if !matches!(status,"queued"|"leased"){
                if !sent{
                    spend::release(&app.host,scope,&call.key,"no private worker took the planning call").await?;
                    return Ok(Refused(if job["error_type"]=="PlanningDeadlinePassed" || late{format!("The planning run's time limit ended before a private worker of the pool took the planning call, so no model was called. Generate again when a worker of the pool ({release} or later) is running.")}else{format!("The planning call ended before a private worker took it ({status}); no model was called. Generate again.")}))
                }
                spend::ambiguous(&app.host,scope,&call.key,&format!("the private worker pool did not answer the planning call ({status})"),None).await?;
                return Ok(Lost(if job["error_type"]=="PoolJobLeaseLost"{"The private worker that took the planning call stopped answering (its lease ran out). The call may have reached the model, so the usage is unknown, and it was not sent again; no task was proposed. Generate again.".into()}
                    else if status=="failed"{format!("The private worker reported that the planning call failed: {}. The usage is unknown; no task was proposed.",spend::clipped(job["error_message"].as_str().unwrap_or("no reason given"),500))}
                    else if late{"The planning run's time limit ended while the private worker worked on the planning call. The usage is unknown and the call was not sent again; no task was proposed. Generate again, or raise the time limit of the execution policy.".into()}
                    else{format!("The planning call on the private worker pool ended without an answer ({status}). The usage is unknown and it was not sent again; no task was proposed.")}))
            }
            if timed_out{
                spend::release(&app.host,scope,&call.key,"no private worker took the planning call in time").await?;
                let seconds=app.host.pickup_seconds;
                return Ok(Refused(if let Some(version)=job["passed_over_version"].as_str(){format!("pool_worker_outdated: no private worker of the pool at {release} or later took the planning call within {seconds} seconds; a worker on {version} passed it over because it cannot make a tool-free planning call, so no model was called. Upgrade the pool's workers to {release} or later, then generate again.")}else{format!("pool_offline: no private worker of the pool took the planning call within {seconds} seconds, so no model was called. Start a worker of the pool ({release} or later), then generate again.")}))
            }
            if status=="leased"{queued=Instant::now()}
            tokio::select!{_=ctx.cancelled()=>return Err(ActivityError::cancelled()),_=tokio::time::sleep(Duration::from_millis(500))=>()}
        }
    }.await;
    if wait.is_err() && cancel(app, scope, &id).await.is_err() {
        eprintln!("Failed to cancel incomplete planning job {id}")
    }
    wait
}
async fn answered(
    app: &PlanningActivities,
    scope: &WorkEnvelope,
    call: &Call,
    raw: &Value,
) -> Result<Attempt, ActivityError> {
    let unknown = |message: String, transient| Attempt::Provider {
        message: format!(
            "model route {} failed on the private worker: {}",
            call.route,
            super::plan::short(&message, 300)
        ),
        transient,
        unknown: true,
    };
    if let Err(issue) = super::pool_response::validate(raw) {
        spend::ambiguous(
            &app.host,
            scope,
            &call.key,
            "the private worker returned an invalid planning result",
            None,
        )
        .await?;
        return Ok(Attempt::Lost(format!(
            "The private worker returned an invalid planning result ({issue}); nothing of it was kept. The usage is unknown; no task was proposed."
        )));
    }
    if raw["ok"] == false {
        let error = text(raw, "error");
        spend::ambiguous(
            &app.host,
            scope,
            &call.key,
            &format!("the pool reported the planning call failed: {error}"),
            None,
        )
        .await?;
        return Ok(unknown(error.into(), raw["transient"] == true));
    }
    let response = &raw["response"];
    if call.pricing.priced() && response["usageReported"] == false {
        spend::ambiguous(
            &app.host,
            scope,
            &call.key,
            "the provider reported no usage for a priced call",
            None,
        )
        .await?;
        return Ok(unknown(
            "model endpoint reported no token usage, so a priced route cannot be metered".into(),
            false,
        ));
    }
    let mut cost = aicos_models::spend::call_cost(
        integer(&response["promptTokens"]) as f64,
        integer(&response["completionTokens"]) as f64,
        call.pricing.prompt as f64,
        call.pricing.completion as f64,
    ) as i64;
    if let Ok(result) = spend::settle(&app.host, scope, &call.key, response).await
        && matches!(text(&result, "outcome"), "settled" | "already_settled")
    {
        cost = integer(&result["settledMicros"])
    }
    Ok(Attempt::Answer(response.clone(), cost))
}
