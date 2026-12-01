use super::{
    check,
    selection::{self, Selection, conflict},
};
use crate::resources::*;
use axum::{extract::Request, http::StatusCode};
use chrono::{DateTime, Utc};

const LOST: &str = "The check did not finish before its deadline; the worker running it was lost.";
const STALE: Problem = Problem::PreconditionFailed(
    "The repository’s test profile changed since it was shown. Review it, then check again.",
    None,
);

pub(crate) async fn submit(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(task): Path<String>,
    req: Request,
) -> Response {
    queue(&app, &id, &task, None, req)
        .await
        .map(|v| (StatusCode::ACCEPTED, Entity(v)).into_response())
        .unwrap_or_else(|p| p.response(&id))
}
pub(crate) async fn recover(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((task, key)): Path<(String, String)>,
    req: Request,
) -> Response {
    queue(&app, &id, &task, Some(&key), req)
        .await
        .map(|v| (StatusCode::ACCEPTED, Entity(v)).into_response())
        .unwrap_or_else(|p| p.response(&id))
}
async fn target(tx: &mut Tx, s: &Selection, key: &str) -> Result<PgRow, Problem> {
    sqlx::query("SELECT status,deadline_at<=now() AS overdue,to_char(deadline_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS deadline FROM repository_baseline_checks WHERE id=$1::text::uuid AND repository_id=$2::text::uuid AND worker_pool_id IS NOT DISTINCT FROM $3::text::uuid")
        .bind(key).bind(&s.repo).bind(&s.pool).fetch_optional(&mut **tx).await?.ok_or(Problem::Missing)
}
fn refusal(row: &PgRow) -> Result<Option<Problem>, Problem> {
    Ok(match row.try_get::<&str, _>("status")? {
        "completed" => Some(conflict(
            "baseline_check_already_finished",
            "The check finished after all; its result is shown now and nothing was queued.",
        )),
        "failed" => Some(conflict(
            "baseline_check_already_finished",
            "The check already ended (it was recovered or failed); nothing was queued.",
        )),
        _ if !row.try_get::<bool, _>("overdue")? => Some(conflict(
            "baseline_check_in_progress",
            format!(
                "The check is still within its deadline ({}); wait for its result.",
                row.try_get::<&str, _>("deadline")?
            ),
        )),
        _ => None,
    })
}
async fn insert(
    tx: &mut Tx,
    c: &change::Change<'_>,
    s: &Selection,
    info: &repositories::Info,
) -> Result<Value, Problem> {
    crate::resources::company_admission::require_open(tx, &s.company).await?;
    let key:String=sqlx::query_scalar("INSERT INTO repository_baseline_checks(tenant_id,company_id,project_id,task_id,agent_id,repository_id,connection_id,owner_name,repo_name,default_branch,commit_sha,runner_image,execution,worker_pool_id,requested_by) VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,$6::text::uuid,$7::text::uuid,$8,$9,$10,$11,$12,$13,$14::text::uuid,$15::text::uuid) RETURNING id::text")
        .bind(c.tenant).bind(&s.company).bind(&s.project).bind(&s.task).bind(&s.agent).bind(&s.repo).bind(&s.connection).bind(&s.owner).bind(&s.name).bind(&info.branch).bind(&info.head).bind(s.profile["image"].as_str().ok_or(Problem::Internal)?).bind(s.execution()).bind(&s.pool).bind(c.user).fetch_one(&mut **tx).await.map_err(|e|{
            if e.as_database_error().is_some_and(|e|e.is_unique_violation()){
                conflict("baseline_check_in_progress",format!("A baseline check of {} on this execution environment is still running; wait for its result.",s.label()))
            }else{e.into()}
        })?;
    let dto = check(tx, &key).await?;
    change::Change{key:&key,..*c}.record(tx,"repository.baseline_check_requested","RepositoryBaselineCheckRequested",json!({"repositoryId":s.repo,"taskId":s.task,"agentId":s.agent,"commitSha":dto["commitSha"],"profileVersion":dto["profile"]["version"],"execution":dto["execution"],"workerPoolId":s.pool}),json!({"id":key,"repositoryId":s.repo})).await?;
    Ok(dto)
}
async fn dispatch(
    app: &App,
    c: &change::Change<'_>,
    key: &[u8],
    dto: Value,
) -> Result<Value, Problem> {
    let id = dto["id"].as_str().ok_or(Problem::Internal)?;
    let deadline = dto["deadlineAt"]
        .as_str()
        .and_then(|s| s.parse::<DateTime<Utc>>().ok())
        .ok_or(Problem::Internal)?;
    let seconds = dto["profile"]["timeoutSeconds"]
        .as_u64()
        .and_then(|n| u32::try_from(n).ok())
        .ok_or(Problem::Internal)?;
    let token = aicos_api_core::envelope::sign(
        &json!({"runId":id,"tenantId":c.tenant,"exp":deadline.timestamp()+3600}).to_string(),
        key,
    );
    if app
        .execution
        .start_baseline(&format!("baseline-check-{id}"), &token, seconds)
        .await
        .is_ok()
    {
        return Ok(dto);
    }
    let mut tx = c.transaction(&app.db).await?;
    let changed=sqlx::query("UPDATE repository_baseline_checks SET status='failed',failure_reason='The worker service could not be reached; nothing ran. Try again.',finished_at=clock_timestamp() WHERE id=$1::text::uuid AND status='queued'")
        .bind(id).execute(&mut *tx).await?;
    let result = if changed.rows_affected() == 1 {
        check(&mut tx, id).await?
    } else {
        dto
    };
    tx.commit().await?;
    Ok(result)
}
async fn queue(
    app: &App,
    id: &RequestId,
    task: &str,
    previous: Option<&str>,
    req: Request,
) -> Result<Value, Problem> {
    let mut ctx = scope(app, req.headers(), None, "run.start").await?;
    let task = uuid_param("taskId", task)?;
    let previous = previous.map(|s| uuid_param("checkId", s)).transpose()?;
    let agent = selection::agent_id(input::object(&req)?)?;
    let expected = write::expected_or_zero(req.headers())?;
    let sel = Selection::load(&mut ctx, &task, &agent, None, app.pools.enabled).await?;
    let before = if let Some(key) = &previous {
        let target = target(&mut ctx.tx, &sel, key).await?;
        if let Some(p) = refusal(&target)? {
            return Err(p);
        }
        Some(target)
    } else {
        None
    };
    if let Some(reason) = &sel.reason {
        return Err(conflict("baseline_check_unavailable", reason));
    }
    if sel.offline {
        return Err(Problem::PoolOffline(selection::OFFLINE.into()));
    }
    if sel.profile["version"].as_i64() != Some(expected) {
        return Err(STALE);
    }
    let signing = app.work_key.as_deref().ok_or_else(|| {
        Problem::NotReadyDetail(
            "The worker envelope signing key is not configured on this deployment.".into(),
        )
    })?;
    let token = sel.token(app, &mut ctx).await?;
    ctx.tx.commit().await?;
    let info=sel.info(app,token).await.ok().flatten().ok_or_else(||Problem::NotReadyDetail(format!("GitHub did not report the head of {} right now; nothing was queued. Try again shortly.",sel.label())))?;
    let c = change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &task,
        kind: "repository_baseline_check",
        version: 1,
    };
    let mut tx = c.transaction(&app.db).await?;
    let version: Option<i32> = sqlx::query_scalar(
        "SELECT version FROM repository_test_profiles WHERE repository_id=$1::text::uuid FOR SHARE",
    )
    .bind(&sel.repo)
    .fetch_optional(&mut *tx)
    .await?;
    if i64::from(version.unwrap_or(0)) != expected {
        return Err(STALE);
    }
    if let Some(key) = &previous {
        let update=sqlx::query("UPDATE repository_baseline_checks SET status='failed',failure_reason=$2,finished_at=clock_timestamp() WHERE id=$1::text::uuid AND status IN ('queued','running') AND deadline_at<=now()")
            .bind(key).bind(LOST).execute(&mut *tx).await?;
        if update.rows_affected() == 0 {
            return Err(refusal(&target(&mut tx, &sel, key).await?)?.unwrap_or(Problem::Internal));
        }
    } else {
        sqlx::query("UPDATE repository_baseline_checks SET status='failed',failure_reason=$2,finished_at=clock_timestamp() WHERE repository_id=$1::text::uuid AND status IN ('queued','running') AND deadline_at<=now()")
            .bind(&sel.repo).bind(LOST).execute(&mut *tx).await?;
    }
    let dto = insert(&mut tx, &c, &sel, &info).await?;
    let expired = if let (Some(key), Some(before)) = (previous, before) {
        let expired = check(&mut tx, &key).await?;
        change::Change{key:&key,..c}.record(&mut tx,"repository.baseline_check_recovered","RepositoryBaselineCheckRecovered",json!({"repositoryId":sel.repo,"previousStatus":before.try_get::<&str,_>("status")?,"deadlineAt":expired["deadlineAt"],"replacementId":dto["id"]}),json!({"id":key,"replacementId":dto["id"],"repositoryId":sel.repo})).await?;
        Some(expired)
    } else {
        None
    };
    tx.commit().await?;
    let check = dispatch(app, &c, signing.as_bytes(), dto).await?;
    Ok(if let Some(expired) = expired {
        json!({"expired":expired,"replacement":check})
    } else {
        check
    })
}
