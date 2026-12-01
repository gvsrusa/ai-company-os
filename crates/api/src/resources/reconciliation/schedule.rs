use super::*;
use crate::resources::service_scope;
use std::{
    sync::Mutex,
    time::{Duration, Instant},
};

pub(super) struct Lease<'a> {
    pub key: &'a str,
    token: &'a str,
    renewed: Mutex<Instant>,
}
impl Lease<'_> {
    pub fn due(&self) -> bool {
        self.renewed.lock().unwrap().elapsed() >= Duration::from_secs(60)
    }
    pub async fn renew(&self, tx: &mut Tx) -> Result<(), Problem> {
        let rows=sqlx::query("UPDATE reconciliation_schedules SET claimed_until=now()+interval '600 seconds' WHERE id=$1::text::uuid AND claim_token=$2::text::uuid")
            .bind(self.key).bind(self.token).execute(&mut **tx).await?.rows_affected();
        if rows != 1 {
            return Err(Problem::ResourceConflict(
                "Reconciliation schedule lease lost.",
            ));
        }
        *self.renewed.lock().unwrap() = Instant::now();
        Ok(())
    }
}

pub(crate) async fn pass(app: &App) -> Result<usize, Problem> {
    Ok(run(app).await?["claimed"]
        .as_u64()
        .ok_or(Problem::Internal)? as usize)
}

pub(crate) async fn run(app: &App) -> Result<Value, Problem> {
    let mut counts = json!({"claimed":0,"ran":0,"skipped":0,"failed":0});
    if !aicos_authz::can("service", "integration.reconcile") {
        return Ok(counts);
    }
    let claims=sqlx::query_as::<_,(String,String,String,String)>("SELECT tenant_id::text,company_id::text,schedule_id::text,claim_token::text FROM auth.claim_reconciliation_schedules(10,600)").fetch_all(&app.db).await?;
    for (tenant, company, key, token) in &claims {
        let outcome = match scheduled(app, tenant, company, key, token).await {
            Ok(status) => status,
            Err(e) => {
                eprintln!(
                    "Scheduled reconciliation {key} failed ({})",
                    e.description().1
                );
                "failed"
            }
        };
        counts[outcome] = json!(counts[outcome].as_u64().unwrap_or_default() + 1);
    }
    if sqlx::query("SELECT auth.record_heartbeat('reconciliation_scheduler')")
        .execute(&app.db)
        .await
        .is_err()
    {
        eprintln!("Could not record reconciliation scheduler heartbeat");
    }
    counts["claimed"] = json!(claims.len());
    Ok(counts)
}

async fn scheduled(
    app: &App,
    tenant: &str,
    company: &str,
    key: &str,
    token: &str,
) -> Result<&'static str, Problem> {
    let mut ctx = service_scope(app.db.begin().await?, tenant.to_owned()).await?;
    let due:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM reconciliation_schedules WHERE id=$1::text::uuid AND claim_token=$2::text::uuid AND enabled)").bind(key).bind(token).fetch_one(&mut *ctx.tx).await?;
    let id = RequestId(uuid::Uuid::new_v4().to_string());
    let start = chrono::Utc::now();
    let lease = Lease {
        key,
        token,
        renewed: Mutex::new(Instant::now()),
    };
    let result = if due {
        manual::execute(app, &id, ctx, company.to_owned(), Some(&lease)).await
    } else {
        ctx.tx.commit().await?;
        Ok(Value::Null)
    };
    let mut ctx = service_scope(app.db.begin().await?, tenant.to_owned()).await?;
    let released=sqlx::query("UPDATE reconciliation_schedules SET last_run_at=CASE WHEN $3 THEN now() ELSE last_run_at END,next_run_at=now()+make_interval(mins=>interval_minutes),claim_token=NULL,claimed_until=NULL WHERE id=$1::text::uuid AND claim_token=$2::text::uuid")
        .bind(key).bind(token).bind(due).execute(&mut *ctx.tx).await?.rows_affected();
    let outcome = if !due || released == 0 {
        "skipped"
    } else if result.is_ok() {
        "ran"
    } else {
        "failed"
    };
    if released == 1
        && let Err(e) = result
    {
        let detail = e.description().2.chars().take(300).collect::<String>();
        let failures = json!([{"kind":"run","id":null,"error":detail}]);
        let run:String=sqlx::query_scalar("INSERT INTO reconciliation_runs(tenant_id,company_id,schedule_id,trigger,actor_type,actor_id,status,counts,failures,started_at) VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,'schedule','service',$4::text::uuid,'completed_with_failures','{}',$5::text::jsonb,$6) RETURNING id::text")
            .bind(tenant).bind(company).bind(key).bind(&ctx.user).bind(failures.to_string()).bind(start).fetch_one(&mut *ctx.tx).await?;
        Change {
            tenant,
            user: &ctx.user,
            id: &id,
            key: company,
            kind: "company",
            version: 1,
        }
        .record_as(
            &mut ctx.tx,
            "service",
            "reconciliation.failed",
            "ReconciliationFailed",
            json!({"runId":run,"error":detail}),
            json!({"companyId":company,"runId":run}),
        )
        .await?;
    }
    ctx.tx.commit().await?;
    Ok(outcome)
}
