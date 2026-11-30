use super::*;
use crate::resources::query;
use axum::extract::RawQuery;
use axum::http::header;

const CHANGE: &str = concat!(include_str!("changes.sql"), " WHERE c.id=$1::text::uuid");
const TASK: &str = concat!(
    include_str!("changes.sql"),
    " WHERE c.task_id=$1::text::uuid ORDER BY c.created_at"
);
const LINKED: &str = concat!(
    include_str!("changes.sql"),
    " WHERE c.signal_id=$1::text::uuid ORDER BY c.created_at"
);

async fn rows(tx: &mut Tx, key: &str, sql: &'static str) -> Result<Vec<Value>, Problem> {
    let rows: Vec<String> = sqlx::query_scalar(sql)
        .bind(key)
        .fetch_all(&mut **tx)
        .await?;
    rows.iter().map(|s| parse(s)).collect()
}

pub(super) async fn change_dto(tx: &mut Tx, key: &str) -> Result<Value, Problem> {
    rows(tx, key, CHANGE).await?.pop().ok_or(Problem::Missing)
}

pub(super) async fn change(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let key = uuid_param("changeRecordId", &key)?;
        let dto = change_dto(&mut ctx.tx, &key).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(write::versioned(dto))
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}
pub(super) async fn task(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let key = uuid_param("taskId", &key)?;
        sqlx::query("SELECT 1 FROM tasks WHERE id=$1::text::uuid")
            .bind(&key)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .ok_or(Problem::Missing)?;
        let items = rows(&mut ctx.tx, &key, TASK).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(json!({"items":items})).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}
pub(super) async fn signal_dto(tx: &mut Tx, key: &str) -> Result<Value, Problem> {
    let raw: String = sqlx::query_scalar(concat!(
        include_str!("signals.sql"),
        " WHERE s.id=$1::text::uuid"
    ))
    .bind(key)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(Problem::Missing)?;
    parse(&raw)
}

pub(super) async fn signal(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let key = uuid_param("signalId", &key)?;
        let signal = signal_dto(&mut ctx.tx, &key).await?;
        let changes = rows(&mut ctx.tx, &key, LINKED).await?;
        let next: Option<String> = sqlx::query_scalar(
            "SELECT id::text FROM signals WHERE previous_signal_id=$1::text::uuid",
        )
        .bind(&key)
        .fetch_optional(&mut *ctx.tx)
        .await?;
        ctx.tx.commit().await?;
        let etag = format!("\"{}\"", signal["version"]);
        Ok::<_, Problem>(
            (
                [(header::ETAG, etag)],
                Entity(json!({"signal":signal,"changeRecords":changes,"recurredAsId":next})),
            )
                .into_response(),
        )
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

pub(super) async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    signal_list(&app, &headers, &key, raw.as_deref().unwrap_or(""))
        .await
        .unwrap_or_else(|e| e.response(&id))
}
async fn signal_list(
    app: &App,
    headers: &HeaderMap,
    key: &str,
    raw: &str,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "project.read").await?;
    let key = uuid_param("companyId", key)?;
    let fields = query::fields(raw);
    let mut errors = Vec::new();
    for (k, allowed) in [
        ("status", &["open", "closed"][..]),
        (
            "kind",
            &["incident", "alert", "vulnerability", "test_failure"][..],
        ),
        ("unassigned", &["true", "false"][..]),
    ] {
        if let Some(v) = fields.get(k)
            && !v.as_str().is_some_and(|s| allowed.contains(&s))
        {
            let options = allowed
                .iter()
                .map(|s| json!(s).to_string())
                .collect::<Vec<_>>()
                .join("|");
            errors.push(issue(
                k,
                &format!("Invalid option: expected one of {options}"),
            ));
        }
    }
    input::check_keys(&fields, &["status", "kind", "unassigned"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let threshold:String=sqlx::query_scalar("SELECT coalesce(s.severity_threshold,'high') FROM companies c LEFT JOIN operations_settings s ON s.company_id=c.id WHERE c.id=$1::text::uuid")
        .bind(&key).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
    let get = |k: &str| fields.get(k).and_then(Value::as_str);
    let raw: Vec<String> = sqlx::query_scalar(concat!(
        include_str!("signals.sql"),
        " WHERE s.company_id=$1::text::uuid AND ($2::text IS NULL OR s.status=$2)
        AND ($3::text IS NULL OR s.kind=$3) AND ($4::bool IS NULL OR (s.application_id IS NULL)=$4)
        ORDER BY s.received_at DESC LIMIT 200"
    ))
    .bind(&key)
    .bind(get("status"))
    .bind(get("kind"))
    .bind(get("unassigned").map(|s| s == "true"))
    .fetch_all(&mut *ctx.tx)
    .await?;
    let items = raw
        .iter()
        .map(|s| parse(s))
        .collect::<Result<Vec<_>, _>>()?;
    ctx.tx.commit().await?;
    Ok(Entity(json!({"items":items,"severityThreshold":threshold})).into_response())
}
