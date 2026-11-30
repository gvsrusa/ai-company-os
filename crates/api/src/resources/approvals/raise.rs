use super::*;
use crate::{
    idempotency::PostKey,
    resources::{TenantScope, integration_input, merge_mode, releases},
};
use regex::Regex;
use serde_json::Map;
use sqlx::Row;
use std::sync::LazyLock;
mod integrations;
mod portfolio;
pub(super) use portfolio::change_hash;

fn fields(req: &Request) -> Result<Value, Problem> {
    static ACTION: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[a-z][a-z_]{0,30}\.[a-z][a-z_]{0,30}$").unwrap());
    let obj = input::object(req)?;
    let mut errors = vec![];
    let action = integration_input::string("action", obj.get("action"), &mut errors);
    if action.is_some_and(|s| !ACTION.is_match(s)) {
        errors.push(issue(
            "action",
            "must look like noun.verb, e.g. pull_request.merge",
        ));
    }
    let target = obj.get("target").and_then(Value::as_object);
    if target.is_none() {
        errors.push(issue(
            "target",
            &format!(
                "Invalid input: expected record, received {}",
                type_name(obj.get("target"))
            ),
        ));
    }
    let reason = input::text(obj.get("reason"), "reason", 1, 2000, &mut errors);
    let mut evidence = vec![];
    match obj.get("evidenceIds") {
        None => {}
        Some(Value::Array(ids)) => {
            if ids.len() > 20 {
                errors.push(issue(
                    "evidenceIds",
                    "Too big: expected array to have <=20 items",
                ));
            }
            for (n, id) in ids.iter().enumerate() {
                if let Some(id) =
                    integration_input::uuid(&format!("evidenceIds.{n}"), Some(id), &mut errors)
                {
                    evidence.push(id);
                }
            }
        }
        v => errors.push(issue(
            "evidenceIds",
            &format!("Invalid input: expected array, received {}", type_name(v)),
        )),
    }
    input::check_keys(
        obj,
        &["action", "target", "reason", "evidenceIds"],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(json!({"action":action,"target":target,"reason":reason,"evidenceIds":evidence}))
}
fn target_errors(mut errors: Vec<Value>) -> Result<(), Problem> {
    if errors.is_empty() {
        return Ok(());
    }
    for e in &mut errors {
        let path = e["path"].as_str().ok_or(Problem::Internal)?;
        e["path"] = json!(if path == "(body)" {
            "target".into()
        } else {
            format!("target.{path}")
        });
    }
    Err(input::invalid(errors))
}
pub(super) async fn handle(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    submit(&app, &id, &key, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}
async fn resolve(
    ctx: &mut TenantScope,
    company: &str,
    action: &str,
    raw: &Map<String, Value>,
) -> Result<Value, Problem> {
    let key = match action {
        "pull_request.merge" => "pullRequestId",
        "deployment.promote" => "deploymentId",
        "architecture.reuse" => "reuseProposalId",
        "contract.retire_exception" => "interfaceVersionId",
        "change.implement" => "changeRecordId",
        "mcp.call" | "http.write" | "data.export" => {
            return integrations::target(ctx, company, action, raw).await;
        }
        _ => return Err(Problem::Internal),
    };
    let mut errors = vec![];
    let id = integration_input::uuid(key, raw.get(key), &mut errors);
    let mut head = None;
    if action == "pull_request.merge" {
        if raw.contains_key("headSha") {
            head = integration_input::string("headSha", raw.get("headSha"), &mut errors);
            if head.is_some_and(|s| {
                s.len() != 40
                    || !s
                        .bytes()
                        .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            }) {
                errors.push(issue("headSha", "must be a 40-character commit SHA"));
            }
        }
        input::check_keys(raw, &[key, "headSha"], &mut errors);
    } else {
        input::check_keys(raw, &[key], &mut errors);
    }
    target_errors(errors)?;
    let id = id.ok_or(Problem::Internal)?;
    match action {
        "pull_request.merge" => merge_mode::merge_target(&mut ctx.tx, company, id, head).await,
        "deployment.promote" => releases::promotion_target(&mut ctx.tx, company, id).await,
        _ => portfolio::target(ctx, company, action, id).await,
    }
}
async fn submit(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "approval.request").await?;
    let company = uuid_param("companyId", key)?;
    let data = fields(&req)?;
    let idem = PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        req.uri().path(),
        &data,
    )?;
    if let Some((status, dto)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return write::response(status, dto);
    }
    let action = data["action"].as_str().ok_or(Problem::Internal)?;
    if !ACTIONS.contains(&action) {
        return Err(Problem::ValidationDetail(
            format!(
                "Action {} is not a gated action this platform can execute.",
                action.chars().take(64).collect::<String>()
            ),
            json!([issue(
                "action",
                &format!("must be one of {}", ACTIONS.join(", "))
            )]),
        ));
    }
    ensure_company(&mut ctx.tx, &company).await?;
    let target = resolve(
        &mut ctx,
        &company,
        action,
        data["target"].as_object().ok_or(Problem::Internal)?,
    )
    .await?;
    let mut evidence = vec![];
    for id in data["evidenceIds"].as_array().ok_or(Problem::Internal)? {
        let id = id.as_str().ok_or(Problem::Internal)?.to_string();
        if !evidence.contains(&id) {
            evidence.push(id);
        }
    }
    if !evidence.is_empty() {
        let count:i64=sqlx::query_scalar("SELECT count(*) FROM evidence_records WHERE company_id=$1::text::uuid AND id=ANY($2::text[]::uuid[])").bind(&company).bind(&evidence).fetch_one(&mut *ctx.tx).await?;
        if count as usize != evidence.len() {
            return Err(Problem::Missing);
        }
    }
    let request = create::with_evidence(
        &mut ctx,
        id,
        &company,
        action,
        &target,
        data["reason"].as_str().ok_or(Problem::Internal)?,
        &evidence,
    )
    .await?;
    let dto = load(&mut ctx, None, Some(&request), None, Some(1), false)
        .await?
        .pop()
        .ok_or(Problem::Internal)?;
    idem.store(&mut ctx.tx, &dto).await?;
    ctx.tx.commit().await?;
    write::response(axum::http::StatusCode::CREATED, dto)
}
