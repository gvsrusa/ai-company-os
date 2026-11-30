use super::*;
use chrono::{SecondsFormat, Utc};
const SUBJECTS: [&str; 4] = [
    "approval_policy",
    "execution_policy",
    "access_grants",
    "worker_pools",
];
pub(super) async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "company.read").await?;
        let key = uuid_param("companyId", &key)?;
        ensure_company(&mut ctx.tx, &key).await?;
        let rows: Vec<String> = sqlx::query_scalar(concat!(
            include_str!("attestation.sql"),
            " WHERE company_id=$1::text::uuid ORDER BY attested_at DESC LIMIT 200"
        ))
        .bind(key)
        .fetch_all(&mut *ctx.tx)
        .await?;
        let items = rows
            .iter()
            .map(|s| parse(s))
            .collect::<Result<Vec<_>, _>>()?;
        let now = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
        let status = SUBJECTS.map(|subject| {
            let mut matching = items.iter().filter(|v| v["subject"] == subject);
            let latest = matching.clone().next();
            let live = matching.any(|v| v["expiresAt"].as_str().is_some_and(|s| s > now.as_str()));
            json!({"subject":subject,"overdue":!live,"latest":latest})
        });
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(json!({"status":status,"items":items})).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

pub(super) async fn record(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    create(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
async fn create(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "policy.manage").await?;
    let key = uuid_param("companyId", key)?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let subject = obj.get("subject").and_then(Value::as_str);
    if !subject.is_some_and(|s| SUBJECTS.contains(&s)) {
        errors.push(issue("subject",r#"Invalid option: expected one of "approval_policy"|"execution_policy"|"access_grants"|"worker_pools""#));
    }
    let note = if obj.contains_key("note") {
        input::text(obj.get("note"), "note", 0, 2000, &mut errors)
    } else {
        Some("")
    };
    let days = input::bounded_integer(obj, "validDays", 90, 1, 366, &mut errors);
    input::check_keys(obj, &["subject", "note", "validDays"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let mut data = json!({"subject":subject,"note":note});
    if obj.contains_key("validDays") {
        data["validDays"] = json!(days);
    }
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
    ensure_company(&mut ctx.tx, &key).await?;
    let record:String=sqlx::query_scalar("INSERT INTO policy_attestations(tenant_id,company_id,subject,note,attested_by,expires_at)
        VALUES ($1::text::uuid,$2::text::uuid,$3,$4,$5::text::uuid,now()+make_interval(days=>$6)) RETURNING id::text")
        .bind(&ctx.tenant).bind(&key).bind(subject).bind(note).bind(&ctx.user).bind(days).fetch_one(&mut *ctx.tx).await?;
    let raw: String = sqlx::query_scalar(concat!(
        include_str!("attestation.sql"),
        " WHERE id=$1::text::uuid"
    ))
    .bind(&record)
    .fetch_one(&mut *ctx.tx)
    .await?;
    let dto = parse(&raw)?;
    audit(
        &mut ctx,
        id,
        "policy_attestation",
        &record,
        1,
        ("policy_attestation.recorded", "PolicyAttested"),
        json!({"companyId":key,"subject":subject,"expiresAt":dto["expiresAt"]}),
    )
    .await?;
    idem.store(&mut ctx.tx, &dto).await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(dto)).into_response())
}
