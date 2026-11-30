use super::{TenantScope, Tx, change::Change, input, scope, uuid_param, write};
use crate::{
    App,
    http::{Problem, RequestId},
    tenants::issue,
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::HeaderMap,
    response::Response,
};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::Row;
use std::sync::LazyLock;

#[derive(Deserialize)]
struct Runner {
    runner: String,
    label: String,
    image: String,
    argv: Vec<String>,
    offline: String,
}

static RUNNERS: LazyLock<Vec<Runner>> = LazyLock::new(|| {
    let specs: serde_json::Map<String, Value> = serde_json::from_str(include_str!(
        "../../../../packages/domain/src/test-runner-specs.json"
    ))
    .expect("checked-in runner configuration");
    specs
        .into_iter()
        .map(|(key, spec)| {
            let runner: Runner =
                serde_json::from_value(spec).expect("checked-in runner definition");
            assert_eq!(key, runner.runner);
            runner
        })
        .collect()
});

const STALE: Problem =
    Problem::PreconditionFailed("If-Match does not match the current version.", None);

/// Historic or malformed snapshots fall back to the original Node test runner.
pub(super) fn snapshot(value: &Value, image: &str) -> Value {
    let stored = value["runner"]
        .as_str()
        .and_then(|name| RUNNERS.iter().find(|r| r.runner == name));
    let integer = |field: &str| value[field].as_f64().filter(|v| v.fract() == 0.0);
    let (runner, version, timeout) = match (stored, integer("version"), integer("timeoutSeconds")) {
        (Some(r), Some(v), Some(t)) if v >= 0.0 && (30.0..=150.0).contains(&t) => (
            r,
            if v < u64::MAX as f64 {
                json!(v as u64)
            } else {
                json!(v)
            },
            t as u32,
        ),
        _ => (
            RUNNERS
                .iter()
                .find(|r| r.runner == "node_test")
                .expect("default test runner"),
            json!(0),
            120,
        ),
    };
    json!({"runner":runner.runner,"version":version,"timeoutSeconds":timeout,"command":runner.argv.join(" "),"image":image})
}

pub(super) async fn view(tx: &mut Tx, repository: &str) -> Result<Value, Problem> {
    let row = sqlx::query(r#"SELECT coalesce(p.runner,'node_test') AS runner,
                 coalesce(p.timeout_seconds,120) AS timeout, coalesce(p.version,0) AS version,
                 p.updated_by::text, to_char(p.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated
              FROM repositories r LEFT JOIN repository_test_profiles p ON p.repository_id=r.id
              WHERE r.id=$1::text::uuid"#)
        .bind(repository).fetch_optional(&mut **tx).await?.ok_or(Problem::Missing)?;
    let name: &str = row.try_get("runner")?;
    let runner = RUNNERS
        .iter()
        .find(|r| r.runner == name)
        .ok_or(Problem::Internal)?;
    let options: Vec<_> = RUNNERS.iter().map(|r| json!({
        "runner":r.runner,"label":r.label,"command":r.argv.join(" "),"image":r.image,"offline":r.offline
    })).collect();
    Ok(
        json!({"repositoryId":repository,"runner":name,"command":runner.argv.join(" "),"image":runner.image,
        "timeoutSeconds":row.try_get::<i32,_>("timeout")?, "version":row.try_get::<i32,_>("version")?,
        "updatedBy":row.try_get::<Option<&str>,_>("updated_by")?, "updatedAt":row.try_get::<Option<&str>,_>("updated")?,
        "runners":options}),
    )
}

pub async fn read(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "catalog.read").await?;
        let key = uuid_param("repositoryId", &key)?;
        let profile = view(&mut ctx.tx, &key).await?;
        ctx.tx.commit().await?;
        Ok(write::versioned(profile))
    }
    .await;
    result.unwrap_or_else(|e: Problem| e.response(&id))
}

pub async fn update(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    update_profile(&app, &id, &key, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}

async fn update_profile(
    app: &App,
    id: &RequestId,
    key: &str,
    req: Request,
) -> Result<Response, Problem> {
    let TenantScope {
        mut tx,
        tenant,
        user,
        ..
    } = scope(app, req.headers(), None, "policy.manage").await?;
    let key = uuid_param("repositoryId", key)?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let runner = obj.get("runner").and_then(Value::as_str);
    if !RUNNERS.iter().any(|r| Some(r.runner.as_str()) == runner) {
        errors.push(issue(
            "runner",
            r#"Invalid option: expected one of "node_test"|"python_unittest""#,
        ));
    }
    let timeout = input::bounded_integer(obj, "timeoutSeconds", 120, 30, 150, &mut errors);
    input::check_keys(obj, &["runner", "timeoutSeconds"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let runner = runner.ok_or(Problem::Internal)?;
    let guard = write::expected_or_zero(req.headers())?;
    let before = view(&mut tx, &key).await?;
    if before["version"].as_i64() != Some(guard) {
        return Err(STALE);
    }
    let change = if guard == 0 {
        sqlx::query("INSERT INTO repository_test_profiles(tenant_id,company_id,repository_id,runner,timeout_seconds,updated_by)
             SELECT r.tenant_id,r.company_id,r.id,$2,$3,$4::text::uuid FROM repositories r WHERE r.id=$1::text::uuid
             ON CONFLICT (tenant_id,repository_id) DO NOTHING")
            .bind(&key).bind(runner).bind(timeout).bind(&user).execute(&mut *tx).await?
    } else {
        sqlx::query("UPDATE repository_test_profiles SET runner=$2,timeout_seconds=$3,updated_by=$4::text::uuid,updated_at=now()
                     WHERE repository_id=$1::text::uuid AND version::bigint=$5")
            .bind(&key).bind(runner).bind(timeout).bind(&user).bind(guard).execute(&mut *tx).await?
    };
    if change.rows_affected() != 1 {
        return Err(STALE);
    }
    let next = view(&mut tx, &key).await?;
    let version = &next["version"];
    let settings = |p: &Value| json!({"runner":p["runner"],"timeoutSeconds":p["timeoutSeconds"]});
    Change {
        tenant: &tenant,
        user: &user,
        id,
        key: &key,
        kind: "repository",
        version: 1,
    }
    .record(
        &mut tx,
        "repository.test_profile_updated",
        "RepositoryTestProfileUpdated",
        json!({"from":settings(&before),"to":settings(&next),"version":version}),
        json!({"repositoryId":key,"runner":runner,"version":version}),
    )
    .await?;
    tx.commit().await?;
    Ok(write::versioned(next))
}
