use super::*;

pub(super) async fn note(
    ctx: &mut TenantScope,
    id: &RequestId,
    row: &PgRow,
    kind: &str,
    reason: &str,
    mut metadata: Value,
    mut payload: Value,
) -> Result<(), Problem> {
    let request: &str = row.try_get("id")?;
    let bounded = String::from_utf16_lossy(&reason.encode_utf16().take(2000).collect::<Vec<_>>());
    sqlx::query("INSERT INTO capability_decisions(tenant_id,company_id,request_id,kind,actor_id,reason,from_state,to_state,related_request_id)
        SELECT tenant_id,company_id,id,$2,$3::text::uuid,$4,state,state,$5::text::uuid FROM capability_requests WHERE id=$1::text::uuid")
        .bind(request).bind(kind).bind(&ctx.user).bind(bounded).bind(metadata["primaryRequestId"].as_str()).execute(&mut *ctx.tx).await?;
    metadata["reason"] = json!(reason);
    payload["kind"] = json!(kind);
    payload["requestId"] = json!(request);
    change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: request,
        kind: "capability_request",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        &format!("capability_request.{kind}"),
        "CapabilityRequestChanged",
        metadata,
        payload,
    )
    .await
}

async fn move_task(
    ctx: &mut TenantScope,
    id: &RequestId,
    task: &str,
    from: &str,
    to: &str,
    reason: &str,
) -> Result<Option<String>, Problem> {
    Ok(sqlx::query_scalar("WITH moved AS (UPDATE tasks SET state=$2 WHERE id=$1::text::uuid AND state=$3 RETURNING tenant_id,company_id,id)
        INSERT INTO task_transitions(tenant_id,company_id,task_id,from_state,to_state,actor_type,actor_id,reason,correlation_id)
        SELECT tenant_id,company_id,id,$3,$2,'human',$4::text::uuid,$5,$6::text::uuid FROM moved RETURNING id::text")
        .bind(task).bind(to).bind(from).bind(&ctx.user).bind(reason).bind(&id.0).fetch_optional(&mut *ctx.tx).await?)
}

pub(super) async fn accept_provider(
    ctx: &mut TenantScope,
    id: &RequestId,
    row: &PgRow,
    task: &str,
) -> Result<(), Problem> {
    let Some(t)=sqlx::query("SELECT state,reviewer_user_id::text,version,title,description,acceptance_criteria::text FROM tasks WHERE id=$1::text::uuid FOR UPDATE").bind(task).fetch_optional(&mut *ctx.tx).await? else{return Ok(());};
    if t.try_get::<&str, _>("state")? != "in_review"
        || t.try_get::<Option<&str>, _>("reviewer_user_id")?
            .is_some_and(|r| r != ctx.user)
    {
        return Ok(());
    }
    let hold: Option<String> = sqlx::query_scalar("SELECT design_acceptance_block($1::text::uuid)")
        .bind(task)
        .fetch_one(&mut *ctx.tx)
        .await?;
    if let Some(reason) = hold {
        return note(
            ctx,
            id,
            row,
            "provider_task_held",
            &format!(
                "Provider task left in review: {reason}. Accept it after the design re-review."
            ),
            json!({"providerTaskId":task}),
            json!({"taskId":task}),
        )
        .await;
    }
    let reason = "provider delivery verified and published";
    let Some(transition) = move_task(ctx, id, task, "in_review", "accepted", reason).await? else {
        return Ok(());
    };
    let pr = tasks::latest_pull(&mut ctx.tx, task)
        .await?
        .unwrap_or(Value::Null);
    sqlx::query("INSERT INTO task_acceptance_receipts(tenant_id,company_id,task_id,transition_id,source,task_version,task_title,task_description,acceptance_criteria,reviewer_id,reason,evidence_basis,
        pull_request_id,pr_number,pr_url,pr_head_sha,pr_checks_status,pr_checks_head_sha,pr_selection,pr_observation_sha256)
        SELECT $1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,'capability_delivery',$5,$6,$7,$8::text::jsonb,$9::text::uuid,$10,'not_stated',
        (p->>'id')::uuid,(p->>'number')::int,p->>'url',p->>'headSha',p->>'checksStatus',p->>'checksHeadSha','not_stated',p->>'checksObservationSha256' FROM (VALUES ($11::text::jsonb)) pr(p)")
        .bind(&ctx.tenant).bind(row.try_get::<&str,_>("company_id")?).bind(task).bind(transition).bind(t.try_get::<i32,_>("version")?).bind(t.try_get::<&str,_>("title")?)
        .bind(t.try_get::<&str,_>("description")?).bind(t.try_get::<&str,_>("acceptance_criteria")?).bind(&ctx.user).bind(reason).bind(pr.to_string()).execute(&mut *ctx.tx).await?;
    Ok(())
}

pub(super) async fn consumers(
    app: &App,
    ctx: &mut TenantScope,
    id: &RequestId,
    row: &PgRow,
    started: &mut Vec<Value>,
) -> Result<(), Problem> {
    let request: &str = row.try_get("id")?;
    let cause = json!({"capabilityRequestId":request});
    let reason = format!(
        "provider published {}; integrate and verify",
        row.try_get::<&str, _>("title")?
    );
    let tasks:Vec<String>=sqlx::query_scalar("SELECT blocked_task_id::text FROM capability_request_links WHERE request_id=$1::text::uuid ORDER BY blocked_task_id")
        .bind(request).fetch_all(&mut *ctx.tx).await?;
    for task in tasks {
        if let Some(open) = readiness::open_dependency(&mut ctx.tx, &task).await? {
            let blocked: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM tasks WHERE id=$1::text::uuid AND state='blocked')",
            )
            .bind(&task)
            .fetch_one(&mut *ctx.tx)
            .await?;
            if blocked {
                let blocker: &str = open.try_get("id")?;
                let detail = format!(
                    "Task {task} stays blocked: it also depends on \"{}\" ({blocker}), which is {} and not accepted yet.",
                    open.try_get::<&str, _>("title")?,
                    open.try_get::<&str, _>("state")?
                );
                note(
                    ctx,
                    id,
                    row,
                    "consumer_task_held",
                    &detail,
                    json!({"taskId":task,"blockingTaskId":blocker}),
                    json!({"taskId":task}),
                )
                .await?;
            }
            continue;
        }
        let active = tasks::released(app, ctx, id, std::slice::from_ref(&task), &cause).await?;
        if active.iter().any(|r| !r["runId"].is_null()) {
            started.extend(active);
            continue;
        }
        move_task(ctx, id, &task, "blocked", "ready", &reason).await?;
    }
    Ok(())
}
