use super::*;
#[path = "intake/input.rs"]
mod validation;
mod webhook;
pub(super) use webhook::receive as webhook;

pub(super) async fn report(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    req: Request,
) -> Response {
    report_signal(&app, &id, &company, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn report_signal(
    app: &App,
    id: &RequestId,
    company: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "signal.write").await?;
    let company = uuid_param("companyId", company)?;
    let data = validation::parse(input::object(&req)?, false)?;
    let idem = PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        req.uri().path(),
        &data,
    )?;
    if let Some((status, body)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return Ok((status, Entity(body)).into_response());
    }
    let body = record(&mut ctx, id, &company, &data, None).await?;
    let status = if body["status"] == "recorded" {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    idem.store_status(&mut ctx.tx, status, &body).await?;
    ctx.tx.commit().await?;
    Ok((status, Entity(body)).into_response())
}

const RETRY: Problem = Problem::ResourceConflict("The signal could not be recorded; retry.");
#[derive(Clone, Copy)]
struct Delivery<'a> {
    source: &'a str,
    timestamp: i64,
}
struct Occurrence {
    key: String,
    recurs: bool,
}

async fn previous(
    tx: &mut Tx,
    company: &str,
    external: Option<&str>,
    kind: &str,
    delivery: Option<Delivery<'_>>,
) -> Result<Option<Occurrence>, Problem> {
    let Some(external) = external else {
        return Ok(None);
    };
    let row:Option<(String,String,bool)>=sqlx::query_as("SELECT id::text,kind,status='closed' AND closed_at IS NOT NULL AND date_trunc('milliseconds',closed_at)<=clock_timestamp() AND ($4::bigint IS NULL OR to_timestamp($4::bigint)>date_trunc('milliseconds',closed_at))
        FROM signals WHERE origin=CASE WHEN $3::text IS NULL THEN 'api' ELSE 'webhook' END AND company_id=$1::text::uuid AND source_id IS NOT DISTINCT FROM $3::text::uuid AND external_id=$2 ORDER BY received_at DESC,created_at DESC LIMIT 1")
        .bind(company).bind(external).bind(delivery.map(|d|d.source)).bind(delivery.map(|d|d.timestamp)).fetch_optional(&mut **tx).await?;
    let Some((key, previous_kind, recurs)) = row else {
        return Ok(None);
    };
    if previous_kind != kind {
        let article = |s: &str| {
            if matches!(s, "alert" | "incident") {
                "an"
            } else {
                "a"
            }
        };
        return Err(Problem::LifecycleConflict(format!(
            "External id {external} already names {} {previous_kind} signal from this sender; {} {kind} needs its own id.",
            article(&previous_kind),
            article(kind)
        )));
    }
    Ok(Some(Occurrence { key, recurs }))
}

async fn duplicate(tx: &mut Tx, prior: Occurrence) -> Result<Value, Problem> {
    let signal = records::signal_dto(tx, &prior.key).await?;
    Ok(json!({"status":"duplicate","signal":signal,"taskSkipped":"duplicate"}))
}
async fn record(
    ctx: &mut TenantScope,
    id: &RequestId,
    company: &str,
    data: &Value,
    delivery: Option<Delivery<'_>>,
) -> Result<Value, Problem> {
    ensure_company(&mut ctx.tx, company).await?;
    let application = data["applicationId"].as_str();
    if let Some(application) = application {
        signal_lifecycle::ensure_application(&mut ctx.tx, company, application).await?;
    }
    let external = data["externalId"].as_str();
    let kind = data["kind"].as_str().ok_or(Problem::Internal)?;
    let prior = previous(&mut ctx.tx, company, external, kind, delivery).await?;
    let previous_id = match prior {
        Some(prior) if !prior.recurs => return duplicate(&mut ctx.tx, prior).await,
        other => other.map(|p| p.key),
    };
    let origin = if delivery.is_some() { "webhook" } else { "api" };
    let inserted:Option<String>=sqlx::query_scalar("INSERT INTO signals(tenant_id,company_id,kind,origin,external_id,severity,application_id,environment,title,details,url,reported_by,previous_signal_id,source_id)
        VALUES($1::text::uuid,$2::text::uuid,$3,$13,$4,$5,$6::text::uuid,$7,$8,$9,$10,$11::text::uuid,$12::text::uuid,$14::text::uuid) ON CONFLICT DO NOTHING RETURNING id::text")
        .bind(&ctx.tenant).bind(company).bind(kind).bind(external).bind(data["severity"].as_str()).bind(application)
        .bind(data["environment"].as_str()).bind(data["title"].as_str()).bind(data["details"].as_str()).bind(data["url"].as_str()).bind(&ctx.user).bind(previous_id).bind(origin).bind(delivery.map(|d|d.source))
        .fetch_optional(&mut *ctx.tx).await.map_err(|e|if e.as_database_error().is_some_and(|d|d.code().as_deref()==Some("23514")){RETRY}else{e.into()})?;
    let Some(key) = inserted else {
        let winner = previous(&mut ctx.tx, company, external, kind, delivery)
            .await?
            .ok_or(RETRY)?;
        return duplicate(&mut ctx.tx, winner).await;
    };
    let signal = records::signal_dto(&mut ctx.tx, &key).await?;
    let metadata = json!({"companyId":company,"kind":kind,"severity":signal["severity"],"origin":origin,"applicationId":signal["applicationId"],"externalId":external,"previousSignalId":signal["previousSignalId"]});
    audit(
        ctx,
        id,
        "signal",
        &key,
        1,
        ("signal.recorded", "SignalRecorded"),
        metadata,
    )
    .await?;
    let (signal, skipped) = signal_lifecycle::link_task(ctx, id, signal).await?;
    Ok(json!({"status":"recorded","signal":signal,"taskSkipped":skipped}))
}
