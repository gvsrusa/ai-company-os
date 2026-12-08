use super::*;

async fn end_run(
    tx: &mut Tx,
    c: &Change<'_>,
    actor: &str,
    end: &End,
    reason: &str,
) -> Result<(), Problem> {
    let (state, outcome, event) = match end {
        End::Failed => ("failed", "dispatch_failed", "RUN_FAILED"),
        End::Cancelled => ("cancelled", "cancelled", "RUN_CANCELLED"),
    };
    let ended=sqlx::query("UPDATE agent_runs SET state=$2,outcome=$3,failure_reason=CASE WHEN $2='failed' THEN $4 END,ended_at=clock_timestamp() WHERE id=$1::text::uuid AND state='queued' RETURNING company_id::text,task_id::text")
        .bind(c.key).bind(state).bind(outcome).bind(reason).fetch_optional(&mut **tx).await?;
    let Some(ended) = ended else {
        return Ok(());
    };
    let company: &str = ended.try_get("company_id")?;
    let task: &str = ended.try_get("task_id")?;
    sqlx::query("INSERT INTO run_events(tenant_id,company_id,run_id,seq,type,payload) VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,1,$4,$5::text::jsonb)")
        .bind(c.tenant).bind(company).bind(c.key).bind(event).bind(json!({"outcome":outcome,"reason":reason}).to_string()).execute(&mut **tx).await?;
    let moved =
        sqlx::query("UPDATE tasks SET state='ready' WHERE id=$1::text::uuid AND state='running'")
            .bind(task)
            .execute(&mut **tx)
            .await?;
    if moved.rows_affected() == 1 {
        sqlx::query("INSERT INTO task_transitions(tenant_id,company_id,task_id,from_state,to_state,actor_type,actor_id,reason,run_id,correlation_id) VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,'running','ready',$4,$5::text::uuid,left($6,2000),$7::text::uuid,$8::text::uuid)")
            .bind(c.tenant).bind(company).bind(task).bind(actor).bind(c.user).bind(format!("run {}: {reason}",outcome.replace('_'," "))).bind(c.key).bind(&c.id.0).execute(&mut **tx).await?;
    }
    Ok(())
}

async fn settle_intent(
    tx: &mut Tx,
    c: &Change<'_>,
    r: &PgRow,
    actor: &str,
    refusal: Option<&Refusal>,
) -> Result<(), Problem> {
    let Some(intent) = r.try_get::<Option<&str>, _>("intent_id")? else {
        return Ok(());
    };
    let task: &str = r.try_get("task_id")?;
    let cause: Value = serde_json::from_str(r.try_get("cause")?).map_err(|_| Problem::Internal)?;
    let (audit, event, mut meta, payload) = if let Some(v) = refusal {
        let detail = match &v.problem {
            Some(Problem::PoolOffline(s) | Problem::NotReadyDetail(s)) => s,
            _ => &v.reason,
        };
        let update=sqlx::query("UPDATE task_run_intents SET state='failed',failed_at=clock_timestamp(),failure_code='not_ready',failure_reason=left($2,2000) WHERE id=$1::text::uuid AND state='active'")
            .bind(intent).bind(detail).execute(&mut **tx).await?;
        if update.rows_affected() == 0 {
            return Ok(());
        }
        (
            "task.run_intent.failed",
            "TaskRunIntentFailed",
            json!({"intentId":intent,"code":"not_ready","reason":detail,"runId":c.key}),
            json!({"taskId":task,"intentId":intent,"code":"not_ready"}),
        )
    } else {
        let author:Option<String>=sqlx::query_scalar("UPDATE task_run_intents SET state='consumed',consumed_at=clock_timestamp() WHERE id=$1::text::uuid AND state='active' RETURNING created_by::text")
            .bind(intent).fetch_optional(&mut **tx).await?;
        let Some(author) = author else {
            return Ok(());
        };
        (
            "task.run_intent.consumed",
            "TaskRunIntentConsumed",
            json!({"intentId":intent,"runId":c.key,"authorizedBy":author}),
            json!({"taskId":task,"intentId":intent,"runId":c.key}),
        )
    };
    if let (Some(target), Value::Object(cause)) = (meta.as_object_mut(), cause) {
        target.extend(cause);
    }
    Change {
        key: task,
        kind: "task",
        ..*c
    }
    .record_as(tx, actor, audit, event, meta, payload)
    .await
}

pub(super) async fn apply(
    db: &PgPool,
    c: &Change<'_>,
    r: &PgRow,
    claim: Option<&str>,
    decision: Decision,
) -> Result<Delivery, Problem> {
    let mut tx = c.transaction(db).await?;
    let locked=sqlx::query("SELECT 1 FROM run_dispatches WHERE run_id=$1::text::uuid AND state='pending' AND ($2::text IS NULL OR claim_token=$2::text::uuid) FOR UPDATE")
        .bind(c.key).bind(claim).fetch_optional(&mut *tx).await?;
    if locked.is_none() {
        tx.commit().await?;
        return Ok(Delivery::Skipped);
    }
    let refusal = match decision {
        Decision::Started => None,
        Decision::Refused(f) => Some(f),
        Decision::Held(reason, deadline) => {
            // ADR-0221: the scheduler decides it again; the reconciler only at its deadline.
            sqlx::query("UPDATE run_dispatches SET last_error=left($2,2000),due_at=greatest(now(),coalesce($3::text::timestamptz,now()+interval '30 seconds')) WHERE run_id=$1::text::uuid")
                .bind(c.key).bind(reason).bind(deadline).execute(&mut *tx).await?;
            tx.commit().await?;
            return Ok(Delivery::Pending);
        }
        Decision::Pending(reason) => {
            sqlx::query("UPDATE run_dispatches SET attempts=attempts+1,last_error=left($2,2000),due_at=now()+make_interval(secs=>least(600,30*(1<<least(attempts,5)))) WHERE run_id=$1::text::uuid")
                .bind(c.key).bind(reason).execute(&mut *tx).await?;
            tx.commit().await?;
            return Ok(Delivery::Pending);
        }
    };
    let actor = if claim.is_some() { "service" } else { "human" };
    let mode = if claim.is_some() { "recover" } else { "now" };
    if let Some(Refusal {
        end: Some(end),
        reason,
        ..
    }) = &refusal
    {
        end_run(&mut tx, c, actor, end, reason).await?;
    }
    let state = if refusal.is_some() {
        "refused"
    } else {
        "started"
    };
    sqlx::query("UPDATE run_dispatches SET state=$2,settled_at=clock_timestamp(),last_error=coalesce(left($3,2000),last_error) WHERE run_id=$1::text::uuid")
        .bind(c.key).bind(state).bind(refusal.as_ref().map(|f|&f.reason)).execute(&mut *tx).await?;
    let task: &str = r.try_get("task_id")?;
    let payload = json!({"runId":c.key,"taskId":task});
    if let Some(f) = &refusal {
        c.record_as(
            &mut tx,
            actor,
            "agent_run.dispatch_refused",
            "AgentRunDispatchRefused",
            json!({"reason":f.reason,"mode":mode}),
            payload,
        )
        .await?;
    } else if claim.is_some() {
        c.record_as(
            &mut tx,
            actor,
            "agent_run.dispatch_recovered",
            "AgentRunDispatchRecovered",
            json!({"mode":mode}),
            payload,
        )
        .await?;
    }
    settle_intent(&mut tx, c, r, actor, refusal.as_ref()).await?;
    tx.commit().await?;
    match refusal {
        Some(f) if claim.is_none() => Err(f.problem.unwrap_or_else(|| {
            Problem::NotReadyDetail(format!("{} The task is ready again.", f.reason))
        })),
        Some(_) => Ok(Delivery::Refused),
        None => Ok(Delivery::Started),
    }
}
