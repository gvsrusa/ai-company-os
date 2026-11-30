use super::*;
use chrono::{DateTime, Duration, SecondsFormat, Utc};

fn term(code: &'static str, why: &str, field: &'static str, renewal: bool) -> Problem {
    let detail = if renewal {
        format!(
            "{why} Renewing keeps the AI employee, the files and every term of this authorization, so nothing was renewed. Use Change to choose what the run should do now."
        )
    } else {
        why.to_owned()
    };
    Problem::RunTerm {
        code,
        detail,
        renewal_field: renewal.then_some(field),
    }
}

fn stale(renew: bool, consumed: bool) -> Problem {
    let message = match (renew, consumed) {
        (true, true) => {
            "The authorization you were renewing was just used: its run is starting. Nothing was renewed."
        }
        (false, true) => {
            "The authorization you were changing was just used: its run is starting. Nothing was changed."
        }
        (true, false) => {
            "The run authorization changed since you opened it (a teammate replaced, cancelled or used it). Review the current authorization; nothing was renewed."
        }
        (false, false) => {
            "The run authorization changed since you opened it (a teammate replaced, cancelled or used it). Review the current authorization; nothing was changed."
        }
    };
    Problem::PreconditionFailed(message, None)
}

async fn terms(tx: &mut Tx, task: &str, input: &Value, renew: bool) -> Result<Value, Problem> {
    let mut data = input.clone();
    let expected = if renew {
        input.get("intentId")
    } else {
        input.get("replacesIntentId")
    };
    let Some(expected) = expected else {
        return Ok(data);
    };
    let pending=sqlx::query("SELECT id::text,run_id::text,agent_id::text,test_repair,publish_only_if_green,repository_change_required,start_from_run_id::text,start_from_terminal_seq,start_from_manifest_digest,start_from_base_sha FROM task_run_intents WHERE task_id=$1::text::uuid AND state='active' FOR UPDATE")
        .bind(task).fetch_optional(&mut **tx).await?;
    let pending_id = pending
        .as_ref()
        .map(|r| r.try_get::<&str, _>("id"))
        .transpose()?;
    let used = pending
        .as_ref()
        .map(|r| r.try_get::<Option<&str>, _>("run_id"))
        .transpose()?
        .flatten()
        .is_some();
    if expected.as_str() != pending_id || used {
        return Err(stale(renew, used));
    }
    let Some(row) = pending else {
        return Ok(data);
    };
    if data.get("repositoryChangeRequired").is_none() {
        data["repositoryChangeRequired"] =
            json!(row.try_get::<bool, _>("repository_change_required")?);
    }
    if renew {
        data["replacesIntentId"] = expected.clone();
        data["agentId"] = json!(row.try_get::<&str, _>("agent_id")?);
        data["testRepair"] = json!(row.try_get::<bool, _>("test_repair")?);
        data["publishOnlyIfGreen"] = json!(row.try_get::<bool, _>("publish_only_if_green")?);
        if let Some(run) = row.try_get::<Option<&str>, _>("start_from_run_id")? {
            let source = (
                row.try_get::<Option<i32>, _>("start_from_terminal_seq")?,
                row.try_get::<Option<&str>, _>("start_from_manifest_digest")?,
                row.try_get::<Option<&str>, _>("start_from_base_sha")?,
            );
            let (Some(seq), Some(digest), Some(base)) = source else {
                return Err(term(
                    "file_start_unavailable",
                    "The files this authorization starts from are not fully recorded on it.",
                    "startFrom",
                    true,
                ));
            };
            data["startFrom"] =
                json!({"runId":run,"terminalSeq":seq,"manifestDigest":digest,"baseSha":base});
        }
    }
    Ok(data)
}

async fn source(
    tx: &mut Tx,
    task: &str,
    data: &Value,
    coding: bool,
    pool: bool,
    renew: bool,
) -> Result<Value, Problem> {
    let Some(pin) = data.get("startFrom") else {
        return Ok(Value::Null);
    };
    let run = pin["runId"].as_str().ok_or(Problem::Internal)?;
    let source = match file_starts::choice(tx, task, run, coding, pool).await? {
        file_starts::Choice::Eligible(source) => source,
        file_starts::Choice::Missing if !renew => return Err(Problem::Missing),
        file_starts::Choice::Missing => {
            return Err(term(
                "file_start_unavailable",
                "The attempt this authorization starts from can no longer be found.",
                "startFrom",
                true,
            ));
        }
        file_starts::Choice::Refused(message) => {
            return Err(term("file_start_unavailable", &message, "startFrom", renew));
        }
    };
    if Some(f64::from(source.terminal_seq)) != pin["terminalSeq"].as_f64()
        || pin["manifestDigest"] != source.digest
    {
        return Err(term(
            "precondition_failed",
            "The attempt’s files are not the ones shown. Open the start again to see them as recorded.",
            "startFrom",
            renew,
        ));
    }
    if pin
        .get("baseSha")
        .is_some_and(|base| base != &source.base_sha)
    {
        return Err(term(
            "precondition_failed",
            "The attempt’s files now resolve to another base commit than the one authorized.",
            "startFrom",
            renew,
        ));
    }
    Ok(
        json!({"runId":run,"terminalSeq":source.terminal_seq,"baseSha":source.base_sha,"manifestDigest":source.digest,"files":source.files}),
    )
}

async fn check(
    ctx: &mut TenantScope,
    task: &str,
    t: &PgRow,
    data: &Value,
    expiry: DateTime<Utc>,
    renew: bool,
    pools_enabled: bool,
) -> Result<(String, Value), Problem> {
    let state: &str = t.try_get("state")?;
    if !matches!(state, "proposed" | "blocked" | "failed" | "ready") {
        return Err(Problem::LifecycleConflict(format!(
            "A {} task cannot be authorized to start later.",
            state.replacen('_', " ", 1)
        )));
    }
    if readiness::open_dependency(&mut ctx.tx, task)
        .await?
        .is_none()
    {
        return Err(Problem::ResourceConflict(
            "This task waits for nothing; start a run now instead of authorizing one in advance.",
        ));
    }
    let now = Utc::now();
    if expiry <= now + Duration::minutes(1) || expiry > now + Duration::days(7) {
        return Err(Problem::InvalidInput(
            "The authorization must expire between one minute and 7 days from now.",
            json!([issue("expiresAt", "within 7 days")]),
        ));
    }
    let agent = data["agentId"].as_str().ok_or(Problem::Internal)?;
    let a = readiness::employee(&mut ctx.tx, t.try_get("company_id")?, agent, false).await?;
    let Some(a) = a else {
        if renew && data.get("startFrom").is_some() {
            return Err(term(
                "file_start_unavailable",
                "The attempt this authorization starts from can no longer be found.",
                "startFrom",
                true,
            ));
        }
        return Err(Problem::MissingFields(
            "The agent was not found in this company.",
            json!([issue("agentId", "Not an AI employee of this company.")]),
        ));
    };
    let assessment = readiness::assess(ctx, task, t, agent, &a, pools_enabled)
        .await?
        .preview;
    for reason in assessment["reasons"].as_array().ok_or(Problem::Internal)? {
        if reason["blocking"] == true
            && !matches!(
                reason["code"].as_str(),
                Some("dependency_open" | "task_not_ready")
            )
        {
            return Err(term(
                "conflict",
                reason["message"].as_str().ok_or(Problem::Internal)?,
                "agentId",
                renew,
            ));
        }
    }
    let tools = assessment["effectiveTools"]
        .as_array()
        .ok_or(Problem::Internal)?;
    let repo = t.try_get::<Option<&str>, _>("repository_id")?.is_some();
    let workspace = repo
        && tools
            .iter()
            .filter_map(Value::as_str)
            .any(readiness::workspace_tool);
    let coding = repo && tools.iter().any(|t| t == "workspace_write");
    let pool = a.try_get::<Option<&str>, _>("worker_pool_id")?;
    if data["testRepair"] == true && !workspace {
        return Err(term(
            "test_repair_unavailable",
            "A repair of failing tests needs a task with a repository and an AI employee with workspace tools.",
            "testRepair",
            renew,
        ));
    }
    if data["publishOnlyIfGreen"] == true {
        if !workspace {
            return Err(term(
                "publish_gate_unavailable",
                "Publishing only if the final tests pass needs a task with a repository and an AI employee with workspace tools.",
                "publishOnlyIfGreen",
                renew,
            ));
        }
        if let Some(pool) = pool
            && let Some(reason) =
                crate::resources::pool::publish_gate(&mut ctx.tx, pool, a.try_get("name")?).await?
        {
            return Err(term(
                "publish_gate_unavailable",
                &reason,
                "publishOnlyIfGreen",
                renew,
            ));
        }
    }
    if data["repositoryChangeRequired"] == true && !coding {
        return Err(term(
            "repository_change_unavailable",
            "Requiring a repository change needs a task with a repository and an AI employee that may write workspace files.",
            "repositoryChangeRequired",
            renew,
        ));
    }
    Ok((
        a.try_get("id")?,
        source(&mut ctx.tx, task, data, coding, pool.is_some(), renew).await?,
    ))
}

pub(super) async fn save(
    app: &App,
    id: &RequestId,
    key: &str,
    req: Request,
    renew: bool,
) -> Result<Value, Problem> {
    let mut ctx = scope(app, req.headers(), None, "run.start").await?;
    let task = uuid_param("taskId", key)?;
    let expected = write::expected(req.headers())?;
    let (input, expiry) = fields::parse(&req, renew)?;
    let t = readiness::task_row(&mut ctx.tx, &task, true).await?;
    let version: i32 = t.try_get("version")?;
    if expected != i64::from(version) {
        return Err(Problem::PreconditionFailed(
            "The task changed since you loaded it. Reload and retry.",
            Some(version),
        ));
    }
    let data = terms(&mut ctx.tx, &task, &input, renew).await?;
    let dto = record(
        &mut ctx,
        id,
        &task,
        &data,
        expiry,
        app.pools.enabled,
        Mode::Direct { renew },
    )
    .await?;
    ctx.tx.commit().await?;
    Ok(dto)
}

pub(in crate::resources) enum Mode<'a> {
    Direct { renew: bool },
    Plan(&'a str),
}

pub(in crate::resources) async fn record(
    ctx: &mut TenantScope,
    id: &RequestId,
    task: &str,
    data: &Value,
    expiry: DateTime<Utc>,
    pools: bool,
    mode: Mode<'_>,
) -> Result<Value, Problem> {
    let renew = matches!(mode, Mode::Direct { renew: true });
    let t = readiness::task_row(&mut ctx.tx, task, true).await?;
    let version: i32 = t.try_get("version")?;
    let (agent, pin) = check(ctx, task, &t, data, expiry, renew, pools).await?;
    let audit = change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: task,
        kind: "task",
        version: 1,
    };
    let replaced=match mode{
        Mode::Plan(_)=>{
            let exists:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM task_run_intents WHERE task_id=$1::text::uuid AND state='active')").bind(task).fetch_one(&mut *ctx.tx).await?;
            if exists{return Err(Problem::ResourceConflict("This task already has an active run authorization; it was kept. Change it on the task page."));}
            None
        }
        Mode::Direct{..}=>sqlx::query("UPDATE task_run_intents SET state='cancelled',cancelled_at=clock_timestamp(),cancelled_by=$2::text::uuid WHERE task_id=$1::text::uuid AND state='active' AND run_id IS NULL AND ($3::text IS NULL OR id=$3::text::uuid) RETURNING id::text,expires_at<=clock_timestamp() AS expired")
        .bind(task).bind(&ctx.user).bind(data["replacesIntentId"].as_str()).fetch_optional(&mut *ctx.tx).await?
    };
    if let Some(old) = replaced {
        let key: &str = old.try_get("id")?;
        let mut meta = json!({"intentId":key,"replaced":true});
        if old.try_get::<bool, _>("expired")? {
            meta["expired"] = json!(true);
        }
        audit
            .record(
                &mut ctx.tx,
                "task.run_intent.cancelled",
                "TaskRunIntentCancelled",
                meta,
                json!({"taskId":task,"intentId":key}),
            )
            .await?;
    }
    let repair = data["testRepair"] == true;
    let green = data["publishOnlyIfGreen"] == true;
    let change = data["repositoryChangeRequired"] == true;
    let intent:String=sqlx::query_scalar("INSERT INTO task_run_intents(tenant_id,company_id,task_id,agent_id,task_version,expires_at,created_by,test_repair,publish_only_if_green,repository_change_required,start_from_run_id,start_from_terminal_seq,start_from_manifest_digest,start_from_base_sha) VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6,$7::text::uuid,$8,$9,$10,$11::text::uuid,$12,$13,$14) RETURNING id::text")
        .bind(&ctx.tenant).bind(t.try_get::<&str,_>("company_id")?).bind(task).bind(&agent).bind(version).bind(expiry).bind(&ctx.user)
        .bind(repair).bind(green).bind(change).bind(pin["runId"].as_str()).bind(pin["terminalSeq"].as_i64().map(|v|v as i32)).bind(pin["manifestDigest"].as_str()).bind(pin["baseSha"].as_str()).fetch_one(&mut *ctx.tx).await.map_err(|e|{
            if e.as_database_error().is_some_and(|e|e.is_unique_violation()){Problem::ResourceConflict("Another run intent was just recorded. Reload.")}else{e.into()}
        })?;
    let mut meta = json!({"intentId":intent,"agentId":agent,"taskVersion":version,"expiresAt":expiry.to_rfc3339_opts(SecondsFormat::Millis,true),"testRepair":repair});
    if green {
        meta["publishOnlyIfGreen"] = json!(true);
    }
    if change {
        meta["repositoryChangeRequired"] = json!(true);
    }
    if !pin.is_null() {
        meta["startsFrom"] = pin;
    }
    if let Some(old) = data["replacesIntentId"].as_str() {
        meta["replacesIntentId"] = json!(old);
    }
    if let Mode::Plan(draft) = mode {
        meta["draftId"] = json!(draft);
    }
    if renew {
        meta["renewal"] = json!(true);
    }
    audit
        .record(
            &mut ctx.tx,
            "task.run_intent.authorized",
            "TaskRunIntentAuthorized",
            meta,
            json!({"taskId":task,"intentId":intent,"agentId":agent}),
        )
        .await?;
    let dto = detail::rows(
        &mut ctx.tx,
        &intent,
        concat!(include_str!("../intent.sql"), " WHERE i.id=$1::text::uuid"),
    )
    .await?
    .pop()
    .ok_or(Problem::Internal)?;
    Ok(dto)
}
