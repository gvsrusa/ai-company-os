use super::*;
use crate::tenants::issue;
use std::collections::HashMap;

pub(super) const OPEN: &[&str] = &[
    "submitted",
    "triage",
    "needs_clarification",
    "accepted",
    "provider_in_progress",
    "provider_review",
];
const FORWARD: &[&str] = &[
    "submitted",
    "needs_clarification",
    "triage",
    "accepted",
    "provider_in_progress",
    "provider_review",
];

pub(super) async fn handler(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    consolidate(&app, &id, &key, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}
fn parse(req: &Request) -> Result<(String, String), Problem> {
    let obj = input::object(req)?;
    let mut errors = vec![];
    let primary = integration_input::string("intoRequestId", obj.get("intoRequestId"), &mut errors);
    if primary.is_some_and(|s| !valid_dto_uuid(s)) {
        errors.push(issue("intoRequestId", "Invalid UUID"));
    }
    let reason = input::text(obj.get("reason"), "reason", 1, 2000, &mut errors);
    input::check_keys(obj, &["intoRequestId", "reason"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok((
        primary.ok_or(Problem::Internal)?.to_ascii_lowercase(),
        reason.ok_or(Problem::Internal)?.to_owned(),
    ))
}

pub(super) async fn link_blocked(
    ctx: &mut TenantScope,
    company: &str,
    request: &str,
    title: &str,
    provider_task: &str,
) -> Result<(), Problem> {
    sqlx::query("INSERT INTO task_dependencies(tenant_id,company_id,task_id,depends_on_task_id,reason)
        SELECT $1::text::uuid,$2::text::uuid,blocked_task_id,$3::text::uuid,$4 FROM capability_request_links WHERE request_id=$5::text::uuid
        ORDER BY blocked_task_id ON CONFLICT DO NOTHING")
        .bind(&ctx.tenant).bind(company).bind(provider_task).bind(format!("capability request \"{title}\"")).bind(request).execute(&mut *ctx.tx).await?;
    Ok(())
}

pub(super) struct Primary<'a> {
    pub(super) state: &'a str,
    pub(super) title: &'a str,
    pub(super) reason: &'a str,
    pub(super) task: Option<&'a str>,
    pub(super) alternative: Option<&'a str>,
}
/// Advance a child to the primary's current provider stage. Each intermediate decision belongs to the child.
pub(super) async fn catch_up(
    ctx: &mut TenantScope,
    id: &RequestId,
    child: &PgRow,
    primary: Primary<'_>,
    mut version: i32,
) -> Result<(), Problem> {
    let target = FORWARD.iter().position(|s| *s == primary.state);
    let mut state = child.try_get::<&str, _>("state")?;
    let reason = String::from_utf16_lossy(
        &format!(
            "{} (via consolidated request \"{}\")",
            primary.reason, primary.title
        )
        .encode_utf16()
        .take(2000)
        .collect::<Vec<_>>(),
    );
    let key = child.try_get::<&str, _>("id")?;
    let company = child.try_get::<&str, _>("company_id")?;
    while let Some(rank) = FORWARD.iter().position(|s| *s == state) {
        let (to, kind) = match (state, primary.state) {
            ("provider_review", "provider_in_progress") => {
                ("provider_in_progress", "provider_rework")
            }
            ("triage", "rejected") => (
                "rejected",
                if primary.alternative.is_some() {
                    "alternative_proposed"
                } else {
                    "rejected"
                },
            ),
            ("submitted" | "needs_clarification", "rejected") => ("triage", "triage"),
            _ if target.is_none_or(|t| rank >= t) => break,
            ("submitted" | "needs_clarification", _) => ("triage", "triage"),
            ("triage", _) => ("accepted", "accepted"),
            ("accepted", _) => ("provider_in_progress", "provider_started"),
            ("provider_in_progress", _) => ("provider_review", "provider_review"),
            _ => break,
        };
        let mut provider_task = None;
        if to == "accepted" {
            let Some(task) = primary.task else {
                break;
            };
            link_blocked(ctx, company, key, child.try_get("title")?, task).await?;
            provider_task = Some(task);
        }
        version = Decision {
            delivered: None,
            company,
            request: key,
            evidence: None,
            provider_task,
            alternative: primary.alternative.filter(|_| to == "rejected"),
            action: None,
        }
        .apply(
            ctx,
            id,
            version,
            StateChange {
                from: state,
                to,
                kind,
                reason: &reason,
            },
        )
        .await?;
        state = to;
    }
    Ok(())
}

async fn consolidate(
    app: &App,
    id: &RequestId,
    key: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "reuse.decide").await?;
    let key = uuid_param("requestId", key)?;
    let expected = write::expected(req.headers())?;
    let (primary, reason) = parse(&req)?;
    let rows=sqlx::query("SELECT id::text,company_id::text,version,requested_by::text,provider_application_id::text,consolidated_into_id::text,
        state,title,target_environment,provider_task_id::text FROM capability_requests
        WHERE id IN ($1::text::uuid,$2::text::uuid) ORDER BY id FOR UPDATE")
        .bind(&key).bind(&primary).fetch_all(&mut *ctx.tx).await?;
    let by_id: HashMap<&str, &PgRow> = rows
        .iter()
        .map(|r| Ok::<_, sqlx::Error>((r.try_get("id")?, r)))
        .collect::<Result<_, _>>()?;
    let a = *by_id.get(key.as_str()).ok_or(Problem::Missing)?;
    let b = *by_id.get(primary.as_str()).ok_or(Problem::Missing)?;
    let company = a.try_get::<&str, _>("company_id")?;
    if company != b.try_get::<&str, _>("company_id")? {
        return Err(Problem::Missing);
    }
    let version: i32 = a.try_get("version")?;
    if expected != i64::from(version) {
        return Err(Problem::PreconditionFailed(
            "The request changed since you loaded it.",
            Some(version),
        ));
    }
    if a.try_get::<&str, _>("requested_by")? == ctx.user
        || b.try_get::<&str, _>("requested_by")? == ctx.user
    {
        return Err(Problem::ForbiddenDetail(
            "A requester of either request cannot consolidate them (CAP-010).",
        ));
    }
    if key == primary {
        return Err(Problem::ResourceConflict(
            "A request cannot be consolidated into itself.",
        ));
    }
    if a.try_get::<&str, _>("provider_application_id")?
        != b.try_get::<&str, _>("provider_application_id")?
    {
        return Err(Problem::ResourceConflict(
            "Only requests to the same provider application can be consolidated.",
        ));
    }
    if a.try_get::<Option<&str>, _>("consolidated_into_id")?
        .is_some()
    {
        return Err(Problem::ResourceConflict(
            "This request is already consolidated.",
        ));
    }
    if b.try_get::<Option<&str>, _>("consolidated_into_id")?
        .is_some()
    {
        return Err(Problem::ResourceConflict(
            "That request is itself consolidated; consolidate into its primary instead.",
        ));
    }
    if sqlx::query_scalar::<_,bool>("SELECT EXISTS(SELECT 1 FROM capability_requests WHERE consolidated_into_id=$1::text::uuid)")
        .bind(&key).fetch_one(&mut *ctx.tx).await? {
        return Err(Problem::ResourceConflict("Other requests are consolidated into this one; it stays their primary."));
    }
    let child_state: &str = a.try_get("state")?;
    if !matches!(child_state, "submitted" | "triage" | "needs_clarification") {
        return Err(Problem::LifecycleConflict(format!(
            "Only a request the provider has not accepted yet can be consolidated (this one is {}).",
            child_state.replace('_', " ")
        )));
    }
    let primary_state: &str = b.try_get("state")?;
    if !OPEN.contains(&primary_state) {
        return Err(Problem::LifecycleConflict(format!(
            "The primary request is {}; consolidate into a request the provider is still working on.",
            primary_state.replace('_', " ")
        )));
    }
    let child_env: &str = a.try_get("target_environment")?;
    let primary_env: &str = b.try_get("target_environment")?;
    if child_env != primary_env {
        return Err(Problem::LifecycleConflict(format!(
            "This request needs {child_env} and the primary needs {primary_env}; one delivery cannot serve both."
        )));
    }
    let next:i32=sqlx::query_scalar("UPDATE capability_requests SET consolidated_into_id=$2::text::uuid WHERE id=$1::text::uuid AND version=$3 RETURNING version")
        .bind(&key).bind(&primary).bind(version).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::PreconditionFailed("The request changed concurrently. Reload and retry.",None))?;
    for (subject, related, state) in [
        (&key, &primary, child_state),
        (&primary, &key, primary_state),
    ] {
        sqlx::query("INSERT INTO capability_decisions(tenant_id,company_id,request_id,kind,actor_id,reason,from_state,to_state,related_request_id)
            VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,'consolidated',$4::text::uuid,$5,$6,$6,$7::text::uuid)")
            .bind(&ctx.tenant).bind(company).bind(subject).bind(&ctx.user).bind(&reason).bind(state).bind(related).execute(&mut *ctx.tx).await?;
    }
    change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &key,
        kind: "capability_request",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "capability_request.consolidated",
        "CapabilityConsolidated",
        json!({"intoRequestId":primary,"reason":reason}),
        json!({"requestId":key,"intoRequestId":primary}),
    )
    .await?;
    catch_up(
        &mut ctx,
        id,
        a,
        Primary {
            title: b.try_get("title")?,
            state: primary_state,
            reason: &reason,
            task: b.try_get("provider_task_id")?,
            alternative: None,
        },
        next,
    )
    .await?;
    let dto = request(&mut ctx.tx, &key).await?;
    ctx.tx.commit().await?;
    Ok(write::versioned(dto))
}
