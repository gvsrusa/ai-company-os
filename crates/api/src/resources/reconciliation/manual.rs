use super::*;
use crate::resources::{TenantScope, repositories, secrets};
use chrono::{SecondsFormat, Utc};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
mod apply;
mod source;
mod stale;

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Drift {
    interfaces_checked: usize,
    detected: usize,
    new_findings: usize,
    still_open: usize,
    no_longer_detected: usize,
    knowledge_marked_stale: usize,
    restricted_knowledge_not_marked: i64,
    interfaces_truncated: bool,
    failed: Vec<Value>,
}
struct Detection {
    fingerprint: String,
    details: Value,
}
type Detections = HashMap<String, Detection>;
impl Detection {
    fn new(identity: Value, details: Value) -> Self {
        Self {
            fingerprint: hex::encode(ring::digest::digest(
                &ring::digest::SHA256,
                aicos_js_json::stringify::ordinary(&identity).as_bytes(),
            )),
            details,
        }
    }
}

struct Run<'a> {
    app: &'a App,
    change: Change<'a>,
    role: String,
    lease: Option<&'a schedule::Lease<'a>>,
}
impl Run<'_> {
    async fn scope(&self) -> Result<TenantScope, Problem> {
        Ok(TenantScope {
            tx: self.change.transaction(&self.app.db).await?,
            tenant: self.change.tenant.into(),
            user: self.change.user.into(),
            role: self.role.clone(),
        })
    }
    fn actor(&self) -> &'static str {
        if self.lease.is_some() {
            "service"
        } else {
            "human"
        }
    }
    async fn keep_lease(&self) -> Result<(), Problem> {
        if let Some(lease) = self.lease
            && lease.due()
        {
            let mut tx = self.change.transaction(&self.app.db).await?;
            lease.renew(&mut tx).await?;
            tx.commit().await?;
        }
        Ok(())
    }
    fn company(&self) -> &str {
        self.change.key
    }
}

fn failure(id: &str, detail: &str) -> Value {
    json!({"id":id,"error":String::from_utf16_lossy(&detail.encode_utf16().take(300).collect::<Vec<_>>())})
}
pub(super) async fn run(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    headers: HeaderMap,
) -> Response {
    run_manual(&app, &id, &company, &headers)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
async fn run_manual(
    app: &App,
    id: &RequestId,
    key: &str,
    headers: &HeaderMap,
) -> Result<Response, Problem> {
    let ctx = scope(app, headers, None, "integration.manage").await?;
    let company = uuid_param("companyId", key)?;
    Ok(Entity(execute(app, id, ctx, company, None).await?).into_response())
}
pub(super) async fn execute(
    app: &App,
    id: &RequestId,
    mut ctx: TenantScope,
    company: String,
    lease: Option<&schedule::Lease<'_>>,
) -> Result<Value, Problem> {
    let start = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
    ensure_company(&mut ctx.tx, &company).await?;
    let pulls:Vec<String>=sqlx::query_scalar("SELECT id::text FROM pull_requests
        WHERE company_id=$1::text::uuid AND (needs_refresh OR (state='open' AND observed_at<now()-interval '1 hour'))
        ORDER BY observed_at LIMIT 50").bind(&company).fetch_all(&mut *ctx.tx).await?;
    let repos=sqlx::query_as::<_,(String,Option<String>)>("SELECT id::text,CASE WHEN provider<>'local_git' THEN connection_id::text END FROM repositories
        WHERE company_id=$1::text::uuid AND (connection_id IS NOT NULL OR provider='local_git') AND (observed_at IS NULL OR observed_at<now()-interval '24 hours')
        ORDER BY observed_at LIMIT 50").bind(&company).fetch_all(&mut *ctx.tx).await?;
    ctx.tx.commit().await?;
    let run = Run {
        app,
        role: ctx.role,
        lease,
        change: Change {
            tenant: &ctx.tenant,
            user: &ctx.user,
            id,
            key: &company,
            kind: "company",
            version: 1,
        },
    };
    let (mut refreshed, mut verified, mut unreachable) = (0, 0, 0);
    let (mut pull_errors, mut repo_errors) = (Vec::new(), Vec::new());
    for key in &pulls {
        run.keep_lease().await?;
        match repositories::refresh_with(app, id, run.scope().await?, key.clone()).await {
            Ok(_) => refreshed += 1,
            Err(e) => pull_errors.push(failure(key, e.description().2)),
        }
    }
    for (key, conn) in &repos {
        run.keep_lease().await?;
        match repositories::verify_with(app, id, run.scope().await?, key.clone(), conn.clone())
            .await
        {
            Ok(v) if v["verificationStatus"] == "verified" => verified += 1,
            Ok(_) => unreachable += 1,
            Err(e) => repo_errors.push(failure(key, e.description().2)),
        }
    }
    let mut drift = Drift::default();
    let (specs, evaluated) = source::inspect(&run, &mut drift).await?;
    let mut tx = run.change.transaction(&app.db).await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
        .bind(format!("reconciliation-drift:{company}"))
        .execute(&mut *tx)
        .await?;
    let sources_gone=sqlx::query_scalar::<_,String>("SELECT f.subject_id::text FROM drift_findings f
          WHERE f.company_id=$1::text::uuid AND f.kind='api_spec_drift' AND f.resolved_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM interfaces i JOIN repositories r ON r.id=i.source_repository_id
                WHERE i.id=f.subject_id AND i.source_path IS NOT NULL AND r.verification_status='verified' AND r.default_branch IS NOT NULL)")
        .bind(&company).fetch_all(&mut *tx).await?.into_iter().collect::<HashSet<_>>();
    apply::findings(
        &run,
        &mut tx,
        "api_spec_drift",
        specs,
        Some(&evaluated),
        &sources_gone,
        &mut drift,
    )
    .await?;
    for (kind, sql) in stale::SOURCES {
        let rows = sqlx::query_as::<_, (String, String, String)>(sql)
            .bind(&company)
            .fetch_all(&mut *tx)
            .await?;
        let mut detections = Detections::new();
        for (id, identity, details) in rows {
            detections.insert(id, Detection::new(parse(&identity)?, parse(&details)?));
        }
        apply::findings(
            &run,
            &mut tx,
            kind,
            detections,
            None,
            &HashSet::new(),
            &mut drift,
        )
        .await?;
    }
    tx.commit().await?;
    drift.detected = drift.new_findings + drift.still_open;
    let mut failures = Vec::new();
    for (kind, errors) in [
        ("pull_request", &pull_errors),
        ("repository", &repo_errors),
        ("interface", &drift.failed),
    ] {
        for f in errors.iter().take(200 - failures.len()) {
            let mut f = f.clone();
            f["kind"] = json!(kind);
            failures.push(f);
        }
    }
    let mut out = json!({
        "pullRequests":{"checked":pulls.len(),"refreshed":refreshed,"failed":pull_errors},
        "repositories":{"checked":repos.len(),"verified":verified,"unreachable":unreachable,"failed":repo_errors},
        "drift":drift});
    let mut counts = out.clone();
    for field in ["pullRequests", "repositories", "drift"] {
        counts[field]["failed"] = json!(
            out[field]["failed"]
                .as_array()
                .ok_or(Problem::Internal)?
                .len()
        );
    }
    let mut tx = run.change.transaction(&app.db).await?;
    let status = if failures.is_empty() {
        "succeeded"
    } else {
        "completed_with_failures"
    };
    if let Some(lease) = lease {
        lease.renew(&mut tx).await?;
    }
    let trigger = if lease.is_some() {
        "schedule"
    } else {
        "manual"
    };
    let key:String=sqlx::query_scalar("INSERT INTO reconciliation_runs(tenant_id,company_id,trigger,actor_type,actor_id,status,counts,failures,started_at,schedule_id)
        VALUES($1::text::uuid,$2::text::uuid,$8,$9,$3::text::uuid,$4,$5::text::jsonb,$6::text::jsonb,$7::text::timestamptz,$10::text::uuid) RETURNING id::text")
        .bind(run.change.tenant).bind(&company).bind(run.change.user).bind(status).bind(counts.to_string()).bind(json!(failures).to_string()).bind(start).bind(trigger).bind(run.actor()).bind(lease.map(|l|l.key))
        .fetch_one(&mut *tx).await?;
    counts["runId"] = json!(key);
    counts["trigger"] = json!(trigger);
    run.change
        .record_as(
            &mut tx,
            run.actor(),
            "reconciliation.ran",
            "ReconciliationRan",
            counts,
            json!({"companyId":company,"runId":key}),
        )
        .await?;
    tx.commit().await?;
    out["runId"] = json!(key);
    Ok(out)
}
