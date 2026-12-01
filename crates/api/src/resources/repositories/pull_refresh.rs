use super::{
    provider_fields::{LOGIN, reported_at},
    *,
};
pub(in crate::resources) use checks::{Checks, read as fresh_checks};
use chrono::{SecondsFormat, Utc};
use github::provider_problem;
use reqwest::{Client, Url};
mod checks;
mod knowledge;

pub(in crate::resources) struct Pull {
    pub base: Option<String>,
    pub state: &'static str,
    pub head: String,
    pub url: String,
    pub merge_commit: Option<String>,
    pub merged_at: Option<String>,
    pub merged_by: Option<String>,
}

async fn read_pull(client: &Client, url: &Url, token: &str) -> Result<Pull, Problem> {
    let p = github::request(client, url.clone(), token)
        .await
        .map_err(|e| provider_problem(e, token))?;
    parse_pull(&p)
}
pub(in crate::resources) fn parse_pull(p: &Value) -> Result<Pull, Problem> {
    let merged = p["merged_at"].as_str().is_some_and(|s| !s.is_empty());
    Ok(Pull {
        base: p["base"]["ref"].as_str().map(str::to_owned),
        state: if merged {
            "merged"
        } else if p["state"] == "open" {
            "open"
        } else {
            "closed"
        },
        head: p["head"]["sha"].as_str().ok_or(Problem::Internal)?.into(),
        url: p["html_url"].as_str().ok_or(Problem::Internal)?.into(),
        merge_commit: p["merge_commit_sha"]
            .as_str()
            .filter(|s| merged && valid_sha(s))
            .map(str::to_owned),
        merged_at: reported_at(&p["merged_at"]),
        merged_by: p["merged_by"]["login"]
            .as_str()
            .filter(|s| merged && LOGIN.is_match(s))
            .map(str::to_owned),
    })
}

pub(super) async fn refresh(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    refresh_inner(&app, &id, &headers, &key)
        .await
        .unwrap_or_else(|p| p.response(&id))
}

async fn refresh_inner(
    app: &App,
    id: &RequestId,
    headers: &HeaderMap,
    key: &str,
) -> Result<Response, Problem> {
    let ctx = scope(app, headers, None, "task.write").await?;
    let key = uuid_param("pullRequestId", key)?;
    Ok(Entity(refresh_with(app, id, ctx, key).await?).into_response())
}
pub(in crate::resources) async fn refresh_with(
    app: &App,
    id: &RequestId,
    mut ctx: TenantScope,
    key: String,
) -> Result<Value, Problem> {
    let row=sqlx::query("SELECT p.number,r.id::text AS repository,r.company_id::text AS company,r.owner_name,r.repo_name,c.credential_ref
        FROM pull_requests p JOIN repositories r ON r.id=p.repository_id LEFT JOIN connections c ON c.id=r.connection_id AND c.provider='github'
        WHERE p.id=$1::text::uuid").bind(&key).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
    let owner: &str = row.try_get("owner_name")?;
    let name: &str = row.try_get("repo_name")?;
    let company: &str = row.try_get("company")?;
    let repository: &str = row.try_get("repository")?;
    let reference: Option<&str> = row.try_get("credential_ref")?;
    let reference = reference
        .filter(|s| !s.is_empty())
        .ok_or(Problem::ResourceConflict(
            "The repository has no active connection.",
        ))?;
    let token = secrets::credential(app, &mut ctx, company, Some(reference), "the API")
        .await?
        .ok_or(Problem::Internal)?;
    ctx.tx.commit().await?;
    let client = app.provider_http.as_ref().ok_or_else(|| {
        Problem::NotReadyDetail("GitHub is unavailable right now. Try again shortly.".into())
    })?;
    let repo = github::repository_url(owner, name).map_err(|e| provider_problem(e, &token))?;
    let number: i32 = row.try_get("number")?;
    let pull_url = repo
        .join(&format!("pulls/{number}"))
        .map_err(|_| Problem::Internal)?;
    let started = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
    let mut live = read_pull(client, &pull_url, &token).await?;
    let mut checks = checks::read(client, &repo, &token, &live.head).await?;
    for attempt in 1..=2 {
        live = read_pull(client, &pull_url, &token).await?;
        if live.head == checks.head {
            break;
        }
        checks = if attempt == 2 {
            Checks::unavailable(&live.head)
        } else {
            checks::read(client, &repo, &token, &live.head).await?
        };
    }
    let default_head = if live.state == "merged" {
        match github::observe(Some(client), owner, name, &token).await {
            Ok(info) => info.map(|i| i.head),
            Err(Problem::Internal) => return Err(Problem::Internal),
            Err(_) => None,
        }
    } else {
        None
    };
    drop(token);
    let observed = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
    let change = change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &key,
        kind: "pull_request",
        version: 1,
    };
    let mut tx = change.transaction(&app.db).await?;
    let actor = if ctx.role == "service" {
        "service"
    } else {
        "human"
    };
    let previous: String =
        sqlx::query_scalar("SELECT state FROM pull_requests WHERE id=$1::text::uuid FOR UPDATE")
            .bind(&key)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or(Problem::Missing)?;
    let updated=sqlx::query("UPDATE pull_requests SET state=$2,head_sha=$3,merge_commit_sha=coalesce($4,merge_commit_sha),
        checks_status=$5,checks=$6::text::jsonb,checks_head_sha=$7,checks_completeness=$8,checks_total=$9::bigint::integer,
        observed_at=$10::text::timestamptz,needs_refresh=false WHERE id=$1::text::uuid AND observed_at<=$10::text::timestamptz")
        .bind(&key).bind(live.state).bind(&live.head).bind(&live.merge_commit).bind(checks.status()).bind(json!(checks.runs).to_string()).bind(&checks.head)
        .bind(checks.coverage).bind(checks.total).bind(&started).execute(&mut *tx).await?.rows_affected();
    if updated == 1 {
        if live.state != previous {
            sqlx::query("INSERT INTO pull_request_state_changes(tenant_id,company_id,pull_request_id,from_state,to_state,observed_at,provider_head_sha,provider_merge_commit_sha,provider_merged_at,provider_merged_by,via,actor_type,actor_id)
                VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6::text::timestamptz,$7,$8,$9::text::timestamptz,$10,'refresh',$12,$11::text::uuid)")
                .bind(&ctx.tenant).bind(company).bind(&key).bind(previous).bind(live.state).bind(started).bind(&live.head).bind(&live.merge_commit).bind(&live.merged_at).bind(&live.merged_by).bind(&ctx.user).bind(actor).execute(&mut *tx).await?;
        }
        if live.state == "merged" {
            knowledge::mark_stale(
                &mut tx,
                &change,
                company,
                repository,
                live.merged_at.as_deref().unwrap_or(&observed),
                default_head.as_deref(),
                actor,
            )
            .await?;
        }
        if matches!(checks.status(), "success" | "failure") {
            record_checks(&mut tx, &change, company, &live.url, &checks).await?;
        }
    }
    let raw: String = sqlx::query_scalar(concat!(
        include_str!("../tasks/pull.sql"),
        " WHERE p.id=$1::text::uuid"
    ))
    .bind(&key)
    .fetch_one(&mut *tx)
    .await?;
    let dto = tasks::pull_dto(serde_json::from_str(&raw).map_err(|_| Problem::Internal)?)?;
    tx.commit().await?;
    Ok(dto)
}
async fn record_checks(
    tx: &mut Tx,
    change: &change::Change<'_>,
    company: &str,
    url: &str,
    checks: &Checks,
) -> Result<(), Problem> {
    let status = checks.status();
    let observed = json!({"status":status,"headSha":checks.head,"completeness":checks.coverage,"observedRuns":checks.runs.len(),"reportedTotal":checks.total,"runs":checks.runs});
    let summary = aicos_js_json::stringify::ordinary(&observed);
    let digest = aicos_workspace::revision(summary.as_bytes());
    let ev: Option<String>=sqlx::query_scalar("INSERT INTO evidence_records (tenant_id,company_id,subject_type,subject_id,evidence_type,origin,artifact_uri,content_sha256,summary,verifier_id)
        SELECT $1::text::uuid,$2::text::uuid,'pull_request',$3::text::uuid,'ci_check','github:check-runs',$4,$5,$6::text::jsonb,$7::text::uuid
        WHERE NOT EXISTS(SELECT 1 FROM evidence_records WHERE subject_id=$3::text::uuid AND evidence_type='ci_check' AND content_sha256=$5) RETURNING id::text")
        .bind(change.tenant).bind(company).bind(change.key).bind(url).bind(&digest).bind(&summary).bind(change.user).fetch_optional(&mut **tx).await?;
    if let Some(ev) = ev {
        let ids: Vec<_> = checks
            .runs
            .iter()
            .filter_map(|r| r["id"].as_str())
            .collect();
        sqlx::query("INSERT INTO ci_check_observations (tenant_id,company_id,evidence_id,pull_request_id,head_sha,status,completeness,observed_runs,reported_total,check_run_ids,content_sha256)
            VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6,$7,$8,$9::bigint::integer,$10,$11)")
            .bind(change.tenant).bind(company).bind(ev).bind(change.key).bind(&checks.head).bind(status).bind(checks.coverage).bind(checks.runs.len() as i32).bind(checks.total).bind(ids).bind(digest).execute(&mut **tx).await?;
    }
    Ok(())
}
