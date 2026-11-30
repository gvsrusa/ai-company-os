use super::*;
use crate::{
    resources::{integration_input, valid_dto_uuid},
    tenants::{issue, type_name},
};

fn params(req: &Request) -> Result<Value, Problem> {
    let obj = input::object(req)?;
    let mut errors = Vec::new();
    let version = integration_input::string("versionId", obj.get("versionId"), &mut errors);
    if version.is_some_and(|s| !valid_dto_uuid(s)) {
        errors.push(issue("versionId", "Invalid UUID"));
    }
    let mut body = json!({"versionId":version});
    let mut type_errors = version.is_none();
    for field in ["dryRun", "allowWeakerPolicies"] {
        if let Some(value) = obj.get(field)
            && !value.is_boolean()
        {
            errors.push(issue(
                field,
                &format!(
                    "Invalid input: expected boolean, received {}",
                    type_name(Some(value))
                ),
            ));
            type_errors = true;
        }
        body[field] = obj.get(field).cloned().unwrap_or(json!(false));
    }
    if let Some(value) = obj.get("planDigest") {
        body["planDigest"] = value.clone();
        let digest = integration_input::string("planDigest", Some(value), &mut errors);
        type_errors |= digest.is_none();
        if digest.is_some_and(|s| {
            !s.strip_prefix("sha256:").is_some_and(|h| {
                h.len() == 64
                    && h.bytes()
                        .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
            })
        }) {
            errors.push(issue(
                "planDigest",
                "Invalid string: must match pattern /^sha256:[0-9a-f]{64}$/",
            ));
        }
    }
    input::check_keys(
        obj,
        &["versionId", "dryRun", "allowWeakerPolicies", "planDigest"],
        &mut errors,
    );
    if !type_errors && body["dryRun"] == false && obj.get("planDigest").is_none() {
        errors.push(issue(
            "planDigest",
            "required to apply: preview the plan with dryRun and confirm its planDigest",
        ));
    }
    if errors.is_empty() {
        Ok(body)
    } else {
        Err(input::invalid(errors))
    }
}

pub(super) async fn handler(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    req: Request,
) -> Response {
    apply(&app, &id, &company, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn apply(
    app: &App,
    id: &RequestId,
    company: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "blueprint.manage").await?;
    let company = uuid_param("companyId", company)?;
    let body = params(&req)?;
    let version = body["versionId"].as_str().ok_or(Problem::Internal)?;
    let dry = body["dryRun"] == true;
    let allow = body["allowWeakerPolicies"] == true;
    let idem = PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        req.uri().path(),
        &body,
    )?;
    if let Some((status, body)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return Ok((status, Entity(body)).into_response());
    }
    ensure_company(&mut ctx.tx, &company).await?;
    let (digest, raw): (String, String) = sqlx::query_as(
        "SELECT digest,content::text FROM blueprint_versions WHERE id=$1::text::uuid",
    )
    .bind(version)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    let content = Content::parse(&raw)?;
    let mut plan = plan::build(
        &mut ctx.tx,
        &company,
        &ctx.tenant,
        version,
        &digest,
        &content,
        allow,
    )
    .await?;
    let mut application = None;
    if !dry {
        if body["planDigest"].as_str() != Some(&plan.digest) {
            return Err(Problem::BlueprintPlanChanged);
        }
        let conflicts: Vec<_> = plan
            .items
            .iter()
            .filter(|i| i.action == "conflict")
            .map(|i| issue(&i.key, i.detail.as_deref().unwrap_or("conflict")))
            .collect();
        if !conflicts.is_empty() {
            return Err(Problem::BlueprintConflicts(
                format!(
                    "The blueprint cannot be applied: {} conflict(s). Nothing was changed; see a dry run for the plan.",
                    conflicts.len()
                ),
                json!(conflicts),
            ));
        }
        let mut install = install::Installation {
            ctx: &mut ctx,
            id,
            company: &company,
            version,
        };
        application = Some(install.write(&mut plan, &content, &digest).await?);
    }
    let status = if !dry && plan.count("create") > 0 {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    let response = plan.body(&company, version, &digest, dry, allow, application);
    idem.store_status(&mut ctx.tx, status, &response).await?;
    ctx.tx.commit().await?;
    Ok((status, Entity(response)).into_response())
}
