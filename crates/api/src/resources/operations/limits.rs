use super::super::{TenantScope, Tx};
use super::*;
use chrono::NaiveDate;

struct Project {
    id: String,
    company: String,
    month: String,
}

impl Project {
    async fn load(tx: &mut Tx, id: String) -> Result<Self, Problem> {
        let (company, month) = sqlx::query_as(
            "SELECT company_id::text, to_char(now() AT TIME ZONE 'UTC','YYYY-MM') FROM projects WHERE id=$1::text::uuid"
        ).bind(&id).fetch_optional(&mut **tx).await?.ok_or(Problem::Missing)?;
        Ok(Self { id, company, month })
    }

    fn day(&self) -> String {
        format!("{}-01", self.month)
    }

    async fn head(&self, tx: &mut Tx) -> Result<(i64, i64), Problem> {
        Ok(sqlx::query_as("SELECT settled_micros, held_micros FROM project_spend_months WHERE project_id=$1::text::uuid AND month=$2::text::date")
            .bind(&self.id).bind(self.day()).fetch_optional(&mut **tx).await?.unwrap_or_default())
    }

    async fn unresolved(&self, tx: &mut Tx) -> Result<Vec<String>, Problem> {
        let row = sqlx::query(include_str!("limits/history.sql"))
            .bind(&self.id)
            .bind(self.day())
            .fetch_one(&mut **tx)
            .await?;
        let mut reasons = Vec::new();
        for (key, name, reason) in [
            (
                "runs",
                "run",
                "started outside the spend ledger (before it, or by an older version)",
            ),
            (
                "plans",
                "planning run",
                "started outside the spend ledger (before it, or by an older version)",
            ),
            (
                "uncertain",
                "paid call",
                "whose cost is unknown (it may have been billed)",
            ),
            (
                "pool",
                "paid private-pool job",
                "that can still send a request",
            ),
        ] {
            let n: i32 = row.try_get(key)?;
            if n > 0 {
                reasons.push(format!(
                    "{n} {name}{} {reason}",
                    if n == 1 { "" } else { "s" }
                ));
            }
        }
        Ok(reasons)
    }

    async fn unfenced(&self, tx: &mut Tx) -> Result<(Vec<Value>, i32), Problem> {
        let rows = sqlx::query(include_str!("limits/unfenced.sql"))
            .bind(&self.id)
            .fetch_all(&mut **tx)
            .await?;
        let total = rows
            .first()
            .map(|r| r.try_get("total"))
            .transpose()?
            .unwrap_or(0);
        let mut items = Vec::with_capacity(rows.len());
        for r in rows {
            let kind: &str = r.try_get("kind")?;
            let id: &str = r.try_get("id")?;
            let task: &str = r.try_get("task_id")?;
            let title: &str = r.try_get("title")?;
            let created: &str = r.try_get("created")?;
            items.push(match kind {
                "planning_run" => json!({"kind":kind,"draftId":id,"objectiveId":task,"objectiveTitle":title,"createdAt":created}),
                "pool_job" => json!({"kind":kind,"jobId":id,"runId":r.try_get::<&str,_>("run_id")?,"taskId":task,"taskTitle":title,"status":r.try_get::<&str,_>("status")?,"createdAt":created}),
                "task_run" => json!({"kind":kind,"runId":id,"taskId":task,"taskTitle":title,"state":r.try_get::<&str,_>("status")?,"createdAt":created}),
                _ => return Err(Problem::Internal),
            });
        }
        Ok((items, total))
    }

    async fn view(&self, tx: &mut Tx) -> Result<Value, Problem> {
        let limit = sqlx::query(
            r#"SELECT version,limit_micros,to_char(effective_month,'YYYY-MM') AS effective,
            to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated
            FROM project_spend_limits WHERE project_id=$1::text::uuid"#,
        )
        .bind(&self.id)
        .fetch_optional(&mut **tx)
        .await?;
        let amount = limit
            .as_ref()
            .map(|r| r.try_get::<Option<i64>, _>("limit_micros"))
            .transpose()?
            .flatten();
        let effective = limit
            .as_ref()
            .filter(|_| amount.is_some())
            .map(|r| r.try_get::<Option<&str>, _>("effective"))
            .transpose()?
            .flatten();
        let enforced = effective.is_some_and(|m| m <= self.month.as_str());
        let (unfenced, total) = if amount.is_some() {
            self.unfenced(tx).await?
        } else {
            (Vec::new(), 0)
        };
        let deferral = if enforced && total > 0 {
            let work = if total == 1 {
                "1 run, planning run or private-pool job".into()
            } else {
                format!("{total} runs, planning runs or private-pool jobs")
            };
            json!({"code":"spend_work_unfenced","message":format!("This limit is enforced on every paid call reserved in the spend ledger, but it is not active yet: {work} can still send model requests outside the ledger. It becomes active when that work finishes or is cancelled.")})
        } else if let Some(m) = effective.filter(|_| !enforced) {
            let open = self.unresolved(tx).await?;
            let start = month_words(m)?;
            let now = month_words(&self.month)?;
            let message = if open.is_empty() {
                format!(
                    "This limit applies from {start}. {now} is now fully accounted for; save the limit again to apply it now."
                )
            } else {
                format!(
                    "This limit applies from {start}: {now} has spend the ledger cannot account for ({}).",
                    open.join("; ")
                )
            };
            json!({"code":"spend_history_unresolved","message":message})
        } else {
            Value::Null
        };
        let (settled, held) = self.head(tx).await?;
        let (runs, plans): (i32, i32) = sqlx::query_as(include_str!("limits/waiting.sql"))
            .bind(&self.id)
            .fetch_one(&mut **tx)
            .await?;
        let rows = sqlx::query(concat!(include_str!("hold_source.sql"), " WHERE x.project_id=$1::text::uuid AND x.month=$2::text::date AND x.state IN ('held','ambiguous') AND x.reserved_micros>0 ORDER BY x.created_at DESC,x.id LIMIT 100"))
            .bind(&self.id).bind(self.day()).fetch_all(&mut **tx).await?;
        let mut holds = Vec::new();
        for r in rows {
            let mut hold = parse(r.try_get("item")?)?;
            if !hold["source"].is_null() {
                hold.as_object_mut()
                    .ok_or(Problem::Internal)?
                    .shift_remove("month");
                holds.push(hold);
            }
        }
        let version = limit
            .as_ref()
            .map(|r| r.try_get::<i32, _>("version"))
            .transpose()?
            .unwrap_or(0);
        let updated = limit
            .as_ref()
            .map(|r| r.try_get::<&str, _>("updated"))
            .transpose()?;
        Ok(
            json!({"projectId":self.id,"companyId":self.company,"limitMicros":amount,"effectiveMonth":effective,
            "activeThisMonth":enforced && total==0,"enforcedThisMonth":enforced,"deferral":deferral,
            "unfencedWork":unfenced,"unfencedWorkTotal":total,"ledgerWorkers":{"state":null,"waitingTaskRuns":runs,"waitingPlanningRuns":plans},
            "version":version,"month":self.month,"settledMicros":settled,"heldMicros":held,
            "availableMicros":amount.filter(|_|enforced).map(|n|(n as f64-settled as f64-held as f64).max(0.0)),
            "holds":holds,"updatedAt":updated}),
        )
    }
}

fn month_words(month: &str) -> Result<String, Problem> {
    NaiveDate::parse_from_str(&format!("{month}-01"), "%Y-%m-%d")
        .map(|d| d.format("%B %Y").to_string())
        .map_err(|_| Problem::Internal)
}

async fn respond(app: &App, ctx: TenantScope, mut view: Value) -> Result<Response, Problem> {
    ctx.tx.commit().await?;
    view["ledgerWorkers"]["state"] = json!(app.execution.ledger_worker_state().await.name());
    Ok(write::versioned(view))
}
pub(super) async fn get(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(project): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "run.read").await?;
        let project = Project::load(&mut ctx.tx, uuid_param("projectId", &project)?).await?;
        let view = project.view(&mut ctx.tx).await?;
        respond(&app, ctx, view).await
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

pub(super) async fn put(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(project): Path<String>,
    req: Request,
) -> Response {
    update(&app, &id, &project, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

pub(super) fn dollars(micros: f64) -> String {
    let whole = (micros / 1_000_000.0).floor() as u64;
    let fraction = format!("{:06}", (micros % 1_000_000.0) as u32);
    let fraction = fraction.trim_end_matches('0');
    if fraction.is_empty() {
        format!("${whole}")
    } else {
        format!("${whole}.{fraction}")
    }
}

async fn update(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "policy.manage").await?;
    let key = uuid_param("projectId", key)?;
    let expected = write::expected_or_zero(req.headers())?;
    let body = input::object(&req)?;
    let mut errors = Vec::new();
    let amount = usage::micros(body, "limitMicros", &mut errors);
    input::check_keys(body, &["limitMicros"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let project = Project::load(&mut ctx.tx, key).await?;
    sqlx::query("SELECT auth.lock_project_spend_month($1::text::uuid,$2::text::uuid)")
        .bind(&project.company)
        .bind(&project.id)
        .execute(&mut *ctx.tx)
        .await?;
    let previous:Option<(i32,Option<i64>,Option<String>)>=sqlx::query_as("SELECT version,limit_micros,to_char(effective_month,'YYYY-MM') FROM project_spend_limits WHERE project_id=$1::text::uuid FOR UPDATE")
        .bind(&project.id).fetch_optional(&mut *ctx.tx).await?;
    let (version, old_amount, old_month) = previous.unwrap_or_default();
    if i64::from(version) != expected {
        return Err(Problem::PreconditionFailed(
            "If-Match does not match the current version.",
            None,
        ));
    }
    let effective = if let Some(cap) = amount {
        let month = if let Some(bound) = old_month
            .as_ref()
            .filter(|m| old_amount.is_some() && *m <= &project.month)
        {
            bound.clone()
        } else if project.unresolved(&mut ctx.tx).await?.is_empty() {
            project.month.clone()
        } else {
            usage::Period::new(Some(&project.month))?
                .end
                .format("%Y-%m")
                .to_string()
        };
        if month <= project.month {
            let (settled, held) = project.head(&mut ctx.tx).await?;
            let sum = settled as f64 + held as f64;
            if sum > cap as f64 {
                return Err(Problem::LimitBelowObligations(format!(
                    "This month already has {} settled and {} held; a hard limit below {} cannot apply now.",
                    dollars(settled as f64),
                    dollars(held as f64),
                    dollars(sum)
                )));
            }
        }
        Some(month)
    } else {
        None
    };
    let day = effective.as_ref().map(|m| format!("{m}-01"));
    if version > 0 {
        sqlx::query("UPDATE project_spend_limits SET limit_micros=$1,effective_month=$2::text::date,updated_by=$3::text::uuid WHERE project_id=$4::text::uuid")
            .bind(amount).bind(day).bind(&ctx.user).bind(&project.id).execute(&mut *ctx.tx).await?;
    } else {
        sqlx::query("INSERT INTO project_spend_limits(tenant_id,company_id,project_id,created_by,updated_by,limit_micros,effective_month)
            VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$4::text::uuid,$5,$6::text::date)")
            .bind(&ctx.tenant).bind(&project.company).bind(&project.id).bind(&ctx.user).bind(amount).bind(day).execute(&mut *ctx.tx).await?;
    }
    let view = project.view(&mut ctx.tx).await?;
    Change{tenant:&ctx.tenant,user:&ctx.user,id,key:&project.id,kind:"project",version:1}
        .record(&mut ctx.tx,"project_spend_limit.updated","ProjectSpendLimitUpdated",
        json!({"from":version,"to":view["version"],"previousLimitMicros":old_amount,"previousEffectiveMonth":old_month,
            "limitMicros":amount,"effectiveMonth":effective,"deferral":view["deferral"]["code"]}),
        json!({"companyId":project.company,"projectId":project.id,"limitMicros":amount,"effectiveMonth":effective})).await?;
    respond(app, ctx, view).await
}
