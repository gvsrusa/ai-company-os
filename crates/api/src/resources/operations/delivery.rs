use super::*;
use chrono::{DateTime, SecondsFormat, Utc};
use serde::Serialize;
use sqlx::postgres::PgRow;
use std::collections::HashMap;
use usage::Period;

const TASKS:&str=concat!(include_str!("run_costs.sql")," SELECT a.task_id::text,t.title,a.accepted_at,p.id::text AS project,p.name AS project_name,
    c.id::text AS company,c.name AS company_name,count(rc.id)::int AS runs,count(rc.id) FILTER(WHERE rc.accounted)::int AS priced,
    coalesce(sum(rc.known),0)::float8 AS cost,coalesce(sum(rc.exposure),0)::float8 AS exposure FROM a JOIN tasks t ON t.id=a.task_id
    JOIN projects p ON p.id=t.project_id JOIN companies c ON c.id=p.company_id LEFT JOIN rc ON rc.task_id=a.task_id
    GROUP BY a.task_id,t.title,a.accepted_at,p.id,p.name,c.id,c.name ORDER BY c.name,p.name,p.id,a.accepted_at DESC,a.task_id");
const ATTEMPTS: &str = concat!(
    include_str!("run_costs.sql"),
    " SELECT id::text,task_id::text,state,created_at,source,known::float8,accounted,unresolved,exposure::float8,unbounded,months FROM rc ORDER BY created_at,id"
);
const CORRECTIONS:&str="SELECT x.run_id::text,c.reservation_id::text,to_char(c.month,'YYYY-MM') AS month,c.reserved_micros::float8 AS reserved,
    c.settled_micros::float8 AS settled,c.created_at FROM model_spend_reconciliations c JOIN model_spend_reservations x ON x.tenant_id=c.tenant_id AND x.id=c.reservation_id
    WHERE x.run_kind='task_run' AND x.run_id=ANY($1::text[]::uuid[]) ORDER BY c.created_at,c.id";

fn iso(row: &PgRow, column: &str) -> Result<String, Problem> {
    Ok(row
        .try_get::<DateTime<Utc>, _>(column)?
        .to_rfc3339_opts(SecondsFormat::Millis, true))
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Totals {
    accepted: i64,
    fully_priced: i64,
    without_runs: i64,
    known_cost_micros: f64,
    runs_without_cost: i64,
    unresolved_exposure_micros: f64,
    #[serde(skip)]
    priced_cost: f64,
}
impl Totals {
    fn add(&mut self, runs: i32, priced: i32, cost: f64, exposure: f64) {
        self.accepted += 1;
        self.known_cost_micros += cost;
        self.runs_without_cost += i64::from(runs - priced);
        self.unresolved_exposure_micros += exposure;
        if runs == 0 {
            self.without_runs += 1;
        } else if priced == runs {
            self.fully_priced += 1;
            self.priced_cost += cost;
        }
    }
    fn figures(&self) -> Value {
        let mut v = json!(self);
        v["averageCostMicros"] = json!(
            (self.fully_priced > 0).then(|| (self.priced_cost / self.fully_priced as f64).round())
        );
        v
    }
}

async fn drill(
    tx: &mut super::super::Tx,
    period: &Period,
    project: &str,
    rows: &[&PgRow],
) -> Result<Value, Problem> {
    const MAX_TASKS: usize = 200;
    let task_ids: Vec<&str> = rows
        .iter()
        .take(MAX_TASKS)
        .map(|r| r.try_get("task_id"))
        .collect::<Result<_, _>>()?;
    let mut by_task: HashMap<String, Vec<Value>> = HashMap::new();
    if !task_ids.is_empty() {
        let attempts = sqlx::query(ATTEMPTS)
            .bind(period.start)
            .bind(period.end)
            .bind(&task_ids)
            .fetch_all(&mut **tx)
            .await?;
        let run_ids = attempts
            .iter()
            .map(|r| r.try_get::<&str, _>("id"))
            .collect::<Result<Vec<_>, _>>()?;
        let mut corrections: HashMap<String, Vec<Value>> = HashMap::new();
        if !run_ids.is_empty() {
            for r in sqlx::query(CORRECTIONS)
                .bind(&run_ids)
                .fetch_all(&mut **tx)
                .await?
            {
                corrections.entry(r.try_get("run_id")?).or_default().push(json!({"reservationId":r.try_get::<&str,_>("reservation_id")?,"month":r.try_get::<&str,_>("month")?,
                    "reservedMicros":r.try_get::<f64,_>("reserved")?,"settledMicros":r.try_get::<f64,_>("settled")?,"reconciledAt":iso(&r,"created_at")?}));
            }
        }
        for r in attempts {
            let id: &str = r.try_get("id")?;
            by_task.entry(r.try_get("task_id")?).or_default().push(json!({"id":id,"state":r.try_get::<&str,_>("state")?,"createdAt":iso(&r,"created_at")?,
                "costSource":r.try_get::<&str,_>("source")?,"costMicros":r.try_get::<Option<f64>,_>("known")?,"accounted":r.try_get::<bool,_>("accounted")?,
                "unresolvedCalls":r.try_get::<i32,_>("unresolved")?,"exposureMicros":r.try_get::<f64,_>("exposure")?,"exposureUnbounded":r.try_get::<bool,_>("unbounded")?,
                "ledgerMonths":r.try_get::<Vec<String>,_>("months")?,"corrections":corrections.remove(id).unwrap_or_default()}));
        }
    }
    let mut tasks = Vec::with_capacity(task_ids.len());
    for (r, id) in rows.iter().zip(task_ids) {
        let runs: i32 = r.try_get("runs")?;
        let priced: i32 = r.try_get("priced")?;
        tasks.push(json!({"taskId":id,"title":r.try_get::<&str,_>("title")?,"acceptedAt":iso(r,"accepted_at")?,
            "fullyPriced":runs>0&&runs==priced,"knownCostMicros":r.try_get::<f64,_>("cost")?,"runsWithoutCost":runs-priced,
            "unresolvedExposureMicros":r.try_get::<f64,_>("exposure")?,"attempts":by_task.remove(id).unwrap_or_default()}));
    }
    Ok(json!({"projectId":project,"truncated":rows.len()>MAX_TASKS,"tasks":tasks}))
}

pub(super) async fn read(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(tenant): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    delivery(&app, &headers, &tenant, raw.as_deref().unwrap_or(""))
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn delivery(
    app: &App,
    headers: &HeaderMap,
    tenant: &str,
    raw: &str,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, Some(tenant), "run.read").await?;
    let (period, project) = usage::reporting_period(raw, true)?;
    if let Some(p) = &project {
        sqlx::query("SELECT 1 FROM projects WHERE id=$1::text::uuid")
            .bind(p)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .ok_or(Problem::Missing)?;
    }
    let rows = sqlx::query(TASKS)
        .bind(period.start)
        .bind(period.end)
        .bind(None::<Vec<String>>)
        .fetch_all(&mut *ctx.tx)
        .await?;
    let mut groups: Vec<(Value, Totals)> = Vec::new();
    let mut total = Totals::default();
    let mut mine = Vec::new();
    for r in &rows {
        let id: &str = r.try_get("project")?;
        if groups.last().is_none_or(|(g, _)| g["projectId"] != id) {
            groups.push((json!({"companyId":r.try_get::<&str,_>("company")?,"companyName":r.try_get::<&str,_>("company_name")?,
                "projectId":id,"projectName":r.try_get::<&str,_>("project_name")?}),Totals::default()));
        }
        let entry = &mut groups.last_mut().ok_or(Problem::Internal)?.1;
        let (runs, priced, cost, exposure) = (
            r.try_get("runs")?,
            r.try_get("priced")?,
            r.try_get("cost")?,
            r.try_get("exposure")?,
        );
        entry.add(runs, priced, cost, exposure);
        total.add(runs, priced, cost, exposure);
        if project.as_deref() == Some(id) {
            mine.push(r);
        }
    }
    let items = groups
        .into_iter()
        .map(|(mut head, acc)| {
            head.as_object_mut()
                .unwrap()
                .extend(acc.figures().as_object().unwrap().clone());
            head
        })
        .collect::<Vec<_>>();
    let detail = match project {
        Some(p) => drill(&mut ctx.tx, &period, &p, &mine).await?,
        None => Value::Null,
    };
    ctx.tx.commit().await?;
    let mut body = period.header();
    body["items"] = json!(items);
    body["totals"] = total.figures();
    body["drillDown"] = detail;
    body["generatedAt"] = json!(Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true));
    Ok(Entity(body).into_response())
}
