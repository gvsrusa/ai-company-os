//! Start the work a person approved in advance when its final dependency clears.
use super::*;
use std::collections::BTreeSet;

pub(super) struct Authorization<'a> {
    pub id: &'a str,
    pub author: &'a str,
    pub cause: &'a Value,
}

pub(in crate::resources) async fn released(
    app: &App,
    ctx: &mut TenantScope,
    id: &RequestId,
    tasks: &[String],
    cause: &Value,
) -> Result<Vec<Value>, Problem> {
    let mut outcomes = Vec::new();
    for task in tasks.iter().collect::<BTreeSet<_>>() {
        let t = match readiness::task_row(&mut ctx.tx, task, true).await {
            Ok(t) => t,
            Err(Problem::Missing) => continue,
            Err(e) => return Err(e),
        };
        if readiness::open_dependency(&mut ctx.tx, task)
            .await?
            .is_some()
        {
            continue;
        }
        let Some(r)=sqlx::query("SELECT id::text,created_by::text,agent_id::text,task_version,expires_at<=clock_timestamp() AS expired,
            run_id IS NOT NULL AS started,test_repair,publish_only_if_green,repository_change_required,start_from_run_id::text,
            start_from_terminal_seq,start_from_manifest_digest,start_from_base_sha FROM task_run_intents WHERE task_id=$1::text::uuid AND state='active' FOR UPDATE")
            .bind(task).fetch_optional(&mut *ctx.tx).await? else {continue;};
        if r.try_get::<bool, _>("started")? {
            continue;
        }
        let intent = r.try_get::<&str, _>("id")?;
        let author = r.try_get::<&str, _>("created_by")?;
        let agent = r.try_get::<&str, _>("agent_id")?;
        let mut data = json!({"agentId":agent,"testRepair":r.try_get::<bool,_>("test_repair")?,"publishOnlyIfGreen":r.try_get::<bool,_>("publish_only_if_green")?,
            "repositoryChangeRequired":r.try_get::<bool,_>("repository_change_required")?});
        if let Some(pin) = r.try_get::<Option<&str>, _>("start_from_run_id")? {
            data["startFrom"] = json!({"runId":pin,"terminalSeq":r.try_get::<Option<i32>,_>("start_from_terminal_seq")?,
                "manifestDigest":r.try_get::<Option<&str>,_>("start_from_manifest_digest")?,"baseSha":r.try_get::<Option<&str>,_>("start_from_base_sha")?});
        }
        let authorized = Authorization {
            id: intent,
            author,
            cause,
        };
        let mut failure = preflight(app, ctx, task, &t, &r, &data).await?;
        let mut started = None;
        if failure.is_none() {
            sqlx::query("SAVEPOINT run_intent")
                .execute(&mut *ctx.tx)
                .await?;
            let result=async {
                mark_ready(ctx,id,task,&t,Ready{actor:authorized.author,reason:"ready: its dependencies cleared and a run was authorized in advance",link:Some(("runIntentId",authorized.id))}).await?;
                let dto=create(app,ctx,id,task,&data,None,Some(&authorized)).await?;
                let run=dto["id"].as_str().ok_or(Problem::Internal)?;
                sqlx::query("UPDATE task_run_intents SET run_id=$1::text::uuid WHERE id=$2::text::uuid AND state='active'")
                    .bind(run).bind(intent).execute(&mut *ctx.tx).await?;
                Ok::<_,Problem>(run.to_owned())
            }.await;
            match result {
                Ok(run) => started = Some(run),
                Err(e) => {
                    let (status, code, detail) = e.description();
                    if !status.is_client_error() {
                        return Err(e);
                    }
                    sqlx::query("ROLLBACK TO SAVEPOINT run_intent")
                        .execute(&mut *ctx.tx)
                        .await?;
                    let reason = match code {
                        "file_start_unavailable" | "precondition_failed"
                            if data.get("startFrom").is_some() =>
                        {
                            "source_unavailable"
                        }
                        "publish_gate_unavailable" => "publish_gate_unavailable",
                        "company_paused" => "company_paused",
                        _ => "not_ready",
                    };
                    failure = Some((reason, detail.to_owned()));
                }
            }
            sqlx::query("RELEASE SAVEPOINT run_intent")
                .execute(&mut *ctx.tx)
                .await?;
        }
        if let Some((code, message)) = failure {
            sqlx::query("UPDATE task_run_intents SET state='failed',failed_at=clock_timestamp(),failure_code=$1,failure_reason=left($2,2000) WHERE id=$3::text::uuid AND state='active'")
                .bind(code).bind(&message).bind(intent).execute(&mut *ctx.tx).await?;
            let mut metadata = json!({"intentId":intent,"code":code,"reason":message});
            metadata
                .as_object_mut()
                .ok_or(Problem::Internal)?
                .extend(cause.as_object().ok_or(Problem::Internal)?.clone());
            Change {
                tenant: &ctx.tenant,
                user: &ctx.user,
                id,
                key: task,
                kind: "task",
                version: 1,
            }
            .record(
                &mut ctx.tx,
                "task.run_intent.failed",
                "TaskRunIntentFailed",
                metadata,
                json!({"taskId":task,"intentId":intent,"code":code}),
            )
            .await?;
            outcomes.push(json!({"taskId":task,"intentId":intent,"status":"failed","runId":null,"failureReason":message}));
        } else {
            outcomes.push(json!({"taskId":task,"intentId":intent,"status":"consumed","runId":started.ok_or(Problem::Internal)?,"failureReason":null}));
        }
    }
    Ok(outcomes)
}

async fn preflight(
    app: &App,
    ctx: &mut TenantScope,
    task: &str,
    t: &PgRow,
    r: &PgRow,
    data: &Value,
) -> Result<Option<(&'static str, String)>, Problem> {
    let author: &str = r.try_get("created_by")?;
    let agent: &str = r.try_get("agent_id")?;
    let version = t.try_get::<i32, _>("version")?;
    let expected = r.try_get::<i32, _>("task_version")?;
    if r.try_get::<bool, _>("expired")? {
        return Ok(Some((
            "expired",
            "The authorization expired before the dependencies cleared.".into(),
        )));
    }
    if version != expected {
        return Ok(Some((
            "task_changed",
            format!(
                "The task changed after the run was authorized (version {expected}, now {version}). Authorize it again."
            ),
        )));
    }
    let role:Option<String>=sqlx::query_scalar("SELECT role FROM memberships WHERE tenant_id=$1::text::uuid AND user_id=$2::text::uuid AND state='active'").bind(&ctx.tenant).bind(author).fetch_optional(&mut *ctx.tx).await?;
    if !role
        .as_deref()
        .is_some_and(|s| aicos_authz::can(s, "run.start"))
    {
        return Ok(Some((
            "author_not_allowed",
            "The person who authorized the run can no longer start runs in this organization."
                .into(),
        )));
    }
    let state = t.try_get::<&str, _>("state")?;
    if !matches!(state, "proposed" | "ready" | "failed" | "blocked") {
        return Ok(Some((
            "not_ready",
            format!(
                "The task is {}, so no run started.",
                state.replace('_', " ")
            ),
        )));
    }
    let a = readiness::employee(&mut ctx.tx, t.try_get("company_id")?, agent, true)
        .await?
        .ok_or(Problem::Internal)?;
    let assessed = readiness::assess(ctx, task, t, agent, &a, app.pools.enabled)
        .await?
        .preview;
    let tools = assessed["effectiveTools"]
        .as_array()
        .ok_or(Problem::Internal)?;
    let repo = t.try_get::<Option<&str>, _>("repository_id")?.is_some();
    let pool = a.try_get::<Option<&str>, _>("worker_pool_id")?;
    if let Some(pin) = data.get("startFrom") {
        let coding = repo && tools.iter().any(|v| v == "workspace_write");
        let why=match file_starts::choice(&mut ctx.tx,task,pin["runId"].as_str().ok_or(Problem::Internal)?,coding,pool.is_some()).await?{
            file_starts::Choice::Missing=>Some("The authorized attempt is no longer a run of this task.".into()),
            file_starts::Choice::Refused(why)=>Some(format!("The authorized attempt’s files cannot be used: {why}")),
            file_starts::Choice::Eligible(s) if pin["terminalSeq"]!=s.terminal_seq || pin["manifestDigest"]!=s.digest =>Some("The authorized attempt’s files are no longer the ones recorded at authorization. Authorize the run again.".into()),
            file_starts::Choice::Eligible(s) if pin["baseSha"]!=s.base_sha=>Some("The authorized attempt’s base commit is not the one recorded. Authorize the run again.".into()),
            _=>None
        };
        if let Some(m) = why {
            return Ok(Some(("source_unavailable", m)));
        }
    }
    if let Some(reason) = assessed["reasons"]
        .as_array()
        .ok_or(Problem::Internal)?
        .iter()
        .find(|v| v["blocking"] == true && v["code"] != "task_not_ready")
    {
        return Ok(Some((
            "not_ready",
            reason["message"].as_str().ok_or(Problem::Internal)?.into(),
        )));
    }
    if data["publishOnlyIfGreen"] == true {
        if !(repo
            && tools
                .iter()
                .filter_map(Value::as_str)
                .any(readiness::workspace_tool))
        {
            return Ok(Some(("publish_gate_unavailable","Publishing only if the final tests pass needs a task with a repository and an AI employee with workspace tools.".into())));
        }
        if let Some(pool) = pool
            && let Some(why) =
                crate::resources::pool::publish_gate(&mut ctx.tx, pool, a.try_get("name")?).await?
        {
            return Ok(Some(("publish_gate_unavailable", why)));
        }
    }
    if app.work_key.is_none() {
        return Ok(Some((
            "not_ready",
            "The worker envelope signing key is not configured on this deployment.".into(),
        )));
    }
    Ok(None)
}

pub(in crate::resources) struct Ready<'a> {
    pub actor: &'a str,
    pub reason: &'a str,
    pub link: Option<(&'static str, &'a str)>,
}

pub(in crate::resources) async fn mark_ready(
    ctx: &mut TenantScope,
    id: &RequestId,
    task: &str,
    t: &PgRow,
    ready: Ready<'_>,
) -> Result<(), Problem> {
    let state = t.try_get::<&str, _>("state")?;
    if state == "ready" {
        return Ok(());
    }
    let reason = ready.reason;
    sqlx::query("UPDATE tasks SET state='ready' WHERE id=$1::text::uuid")
        .bind(task)
        .execute(&mut *ctx.tx)
        .await?;
    sqlx::query("INSERT INTO task_transitions(tenant_id,company_id,task_id,from_state,to_state,actor_type,actor_id,reason,correlation_id) VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,'ready','human',$5::text::uuid,$6,$7::text::uuid)")
        .bind(&ctx.tenant).bind(t.try_get::<&str,_>("company_id")?).bind(task).bind(state).bind(ready.actor).bind(reason).bind(&id.0).execute(&mut *ctx.tx).await?;
    let mut meta = json!({"from":state,"to":"ready","reason":reason,"unblockedDependents":[]});
    if let Some((key, value)) = ready.link {
        meta[key] = json!(value);
    }
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: task,
        kind: "task",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "task.ready",
        "TaskTransitioned",
        meta,
        json!({"taskId":task,"from":state,"to":"ready"}),
    )
    .await
}

pub(in crate::resources) async fn settle(
    app: &App,
    tenant: &str,
    user: &str,
    id: &RequestId,
    outcomes: &mut [Value],
) {
    let Some(key) = app.work_key.as_deref() else {
        return;
    };
    let dispatcher = dispatch::Dispatcher {
        db: &app.db,
        execution: &app.execution,
        signing_key: key.as_bytes(),
    };
    for outcome in outcomes {
        if let Some(run) = outcome["runId"].as_str()
            && let Err(e) = dispatcher
                .deliver(
                    &Change {
                        tenant,
                        user,
                        id,
                        key: run,
                        kind: "agent_run",
                        version: 1,
                    },
                    None,
                )
                .await
        {
            match e {
                Problem::NotReadyDetail(_) | Problem::PoolOffline(_) => {
                    outcome["status"] = json!("failed");
                    outcome["failureReason"] = json!(e.description().2);
                }
                _ => eprintln!("Run {run} will be retried through its persisted dispatch"),
            }
        }
    }
}
