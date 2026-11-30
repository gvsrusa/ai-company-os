//! Repository check policies are derived from the most recent reads of tracked pull requests.
mod approval;
mod input;
use super::{Tx, change::Change, scope, uuid_param, write};
use crate::{
    App,
    http::{Problem, RequestId},
};
use axum::{
    Router,
    extract::{Extension, Path, Request, State},
    http::HeaderMap,
    response::Response,
    routing::get,
};
use icu_collator::{Collator, CollatorBorrowed};
use icu_locale_core::Locale;
use serde_json::{Value, json};
use sqlx::Row;
use std::{collections::HashSet, env, sync::LazyLock};
const STALE: Problem =
    Problem::PreconditionFailed("If-Match does not match the current version.", None);

static COLLATOR: LazyLock<CollatorBorrowed<'static>> = LazyLock::new(|| {
    let locale = ["LC_ALL", "LC_MESSAGES", "LANG"]
        .into_iter()
        .filter_map(|key| env::var(key).ok())
        .find(|s| !s.is_empty())
        .unwrap_or_default();
    let name = locale
        .split(['.', '@'])
        .next()
        .unwrap_or_default()
        .replace('_', "-");
    let prefs = name.parse::<Locale>().map(|l| l.into()).unwrap_or_default();
    Collator::try_new(prefs, Default::default()).expect("compiled collation data")
});

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/repositories/{repository_id}/required-checks",
            get(read).put(update),
        )
        .route(
            "/v1/approval-requests/{request_id}/required-checks",
            get(approval::read),
        )
}

async fn observed(tx: &mut Tx, key: &str) -> Result<Vec<Value>, Problem> {
    let prs=sqlx::query(r#"SELECT number,checks::text,to_char(observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS seen
        FROM pull_requests WHERE repository_id=$1::text::uuid AND checks_head_sha IS NOT NULL
        ORDER BY observed_at DESC,id DESC LIMIT 100"#)
        .bind(key).fetch_all(&mut **tx).await?;
    let mut items = vec![];
    let mut seen = HashSet::new();
    'prs: for pr in prs {
        let runs: Vec<Value> =
            serde_json::from_str(pr.try_get("checks")?).map_err(|_| Problem::Internal)?;
        for run in runs {
            let Some(name) = run["name"].as_str().filter(|n| !n.is_empty()) else {
                continue;
            };
            let id = &run["app"]["id"];
            if seen.insert((name.to_owned(), id.as_str().unwrap_or_default().to_owned())) {
                items.push(json!({"name":name,"appId":id,"appSlug":run["app"]["slug"],
                    "pullRequestNumber":pr.try_get::<i32,_>("number")?,"lastSeenAt":pr.try_get::<&str,_>("seen")?}));
                if items.len() == 200 {
                    break 'prs;
                }
            }
        }
    }
    items.sort_by(|a, b| {
        let key = if a["name"] == b["name"] {
            "appSlug"
        } else {
            "name"
        };
        COLLATOR.compare(
            a[key].as_str().unwrap_or_default(),
            b[key].as_str().unwrap_or_default(),
        )
    });
    Ok(items)
}

async fn view(tx: &mut Tx, key: &str) -> Result<Value, Problem> {
    let row=sqlx::query(r#"SELECT COALESCE(p.required_checks,'[]'::jsonb)::text AS checks,COALESCE(p.version,0) AS version,
        p.updated_by::text,to_char(p.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated
        FROM repositories r LEFT JOIN repository_check_policies p ON p.repository_id=r.id WHERE r.id=$1::text::uuid"#)
        .bind(key).fetch_optional(&mut **tx).await?.ok_or(Problem::Missing)?;
    let checks: Value =
        serde_json::from_str(row.try_get("checks")?).map_err(|_| Problem::Internal)?;
    Ok(
        json!({"repositoryId":key,"requiredChecks":checks,"version":row.try_get::<i32,_>("version")?,
        "updatedBy":row.try_get::<Option<&str>,_>("updated_by")?,"updatedAt":row.try_get::<Option<&str>,_>("updated")?,"observed":observed(tx,key).await?}),
    )
}

async fn read(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    h: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &h, None, "catalog.read").await?;
        let key = uuid_param("repositoryId", &key)?;
        let body = view(&mut ctx.tx, &key).await?;
        ctx.tx.commit().await?;
        Ok(write::versioned(body))
    }
    .await;
    result.unwrap_or_else(|e: Problem| e.response(&id))
}
async fn update(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    store(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
async fn store(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "policy.manage").await?;
    let key = uuid_param("repositoryId", key)?;
    let requested = input::requested(&req)?;
    let expected = write::expected_or_zero(req.headers())?;
    let before = view(&mut ctx.tx, &key).await?;
    if before["version"] != expected {
        return Err(STALE);
    }
    let checks = input::match_observed(
        requested,
        before["observed"].as_array().ok_or(Problem::Internal)?,
    )?;
    let saved = Value::Array(checks);
    let changed = if expected == 0 {
        sqlx::query("INSERT INTO repository_check_policies (tenant_id,company_id,repository_id,required_checks,updated_by)
            SELECT tenant_id,company_id,id,$2::text::jsonb,$3::text::uuid FROM repositories WHERE id=$1::text::uuid
            ON CONFLICT(tenant_id,repository_id) DO NOTHING")
            .bind(&key).bind(saved.to_string()).bind(&ctx.user).execute(&mut *ctx.tx).await?
    } else {
        sqlx::query("UPDATE repository_check_policies SET required_checks=$2::text::jsonb,updated_by=$3::text::uuid,updated_at=now()
            WHERE repository_id=$1::text::uuid AND version::bigint=$4")
            .bind(&key).bind(saved.to_string()).bind(&ctx.user).bind(expected).execute(&mut *ctx.tx).await?
    };
    if changed.rows_affected() != 1 {
        return Err(STALE);
    }
    let next = view(&mut ctx.tx, &key).await?;
    let names = |v: &Value| {
        v.as_array()
            .into_iter()
            .flatten()
            .map(|c| json!({"name":c["name"],"appId":c["appId"]}))
            .collect::<Vec<_>>()
    };
    Change{tenant:&ctx.tenant,user:&ctx.user,id,key:&key,kind:"repository",version:1}
        .record(&mut ctx.tx,"repository.required_checks_updated","RepositoryRequiredChecksUpdated",
            json!({"from":expected,"to":next["version"],"requiredChecks":names(&saved),"previously":names(&before["requiredChecks"])}),
            json!({"repositoryId":key,"version":next["version"],"count":requested.len()})).await?;
    ctx.tx.commit().await?;
    Ok(write::versioned(next))
}
