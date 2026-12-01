//! Publish an immutable version, snapshot evidence, API-spec fact and audit event atomically.
use super::*;
use crate::{
    idempotency::PostKey,
    tenants::{issue, type_name},
};
use axum::http::StatusCode;
use std::collections::HashSet;
#[path = "publication_gate.rs"]
mod publication_gate;

pub(super) async fn handler(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    publish(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

struct Input {
    body: Value,
    environments: Vec<String>,
    scopes: Vec<String>,
}
fn strings(
    fields: &serde_json::Map<String, Value>,
    field: &str,
    errors: &mut Vec<Value>,
) -> Vec<String> {
    let scopes = field == "requiredScopes";
    let value = fields.get(field);
    let Some(items) = value.and_then(Value::as_array) else {
        if !scopes || value.is_some() {
            errors.push(issue(
                field,
                &format!(
                    "Invalid input: expected array, received {}",
                    type_name(value)
                ),
            ));
        }
        return vec![];
    };
    let mut result = Vec::with_capacity(items.len());
    for (i, item) in items.iter().enumerate() {
        let path = format!("{field}.{i}");
        if scopes {
            if let Some(s) = integration_input::string(&path, Some(item), errors)
                && (!(2..=64).contains(&s.len())
                    || !s.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
                    || !s.bytes().all(|c| {
                        c.is_ascii_lowercase() || c.is_ascii_digit() || b"_.:-".contains(&c)
                    }))
            {
                errors.push(issue(
                    &path,
                    "Invalid string: must match pattern /^[a-z][a-z0-9_.:-]{1,63}$/",
                ));
            }
        } else {
            input::choice(
                &path,
                Some(item),
                &["development", "staging", "production"],
                errors,
            );
        }
        if let Some(s) = item.as_str() {
            result.push(s.to_owned());
        }
    }
    if !scopes && items.is_empty() {
        errors.push(issue(field, "Too small: expected array to have >=1 items"));
    }
    let limit = if scopes { 50 } else { 3 };
    if items.len() > limit {
        errors.push(issue(
            field,
            &format!("Too big: expected array to have <={limit} items"),
        ));
    }
    if !scopes
        && result.len() == items.len()
        && result.iter().collect::<HashSet<_>>().len() != items.len()
    {
        errors.push(issue(field, "environments must be unique"));
    }
    result
}

fn parse(req: &Request) -> Result<Input, Problem> {
    let fields = input::object(req)?;
    let mut errors = vec![];
    if let Some(version) = integration_input::string(
        "semanticVersion",
        fields.get("semanticVersion"),
        &mut errors,
    ) && !validate::VERSION.is_match(version)
    {
        errors.push(issue(
            "semanticVersion",
            "must be a semantic version like 1.2.0",
        ));
    }
    let environments = strings(fields, "environments", &mut errors);
    let scopes = strings(fields, "requiredScopes", &mut errors);
    if !fields.get("contract").is_some_and(Value::is_object) {
        errors.push(issue(
            "contract",
            &format!(
                "Invalid input: expected record, received {}",
                type_name(fields.get("contract"))
            ),
        ));
    }
    if let Some(v) = fields.get("changeProposalId") {
        integration_input::uuid("changeProposalId", Some(v), &mut errors);
    }
    input::check_keys(
        fields,
        &[
            "semanticVersion",
            "environments",
            "requiredScopes",
            "contract",
            "changeProposalId",
        ],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let mut body = Value::Object(fields.clone());
    body["requiredScopes"] = json!(scopes);
    Ok(Input {
        body,
        environments,
        scopes,
    })
}

async fn publish(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "catalog.write").await?;
    let interface = uuid_param("interfaceId", key)?;
    let input = parse(&req)?;
    let body = &input.body;
    let contract = &body["contract"];
    let semver = body["semanticVersion"].as_str().ok_or(Problem::Internal)?;
    let idem = PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        req.uri().path(),
        body,
    )?;
    if let Some((status, cached)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return Ok((status, Entity(cached)).into_response());
    }
    let (company,application,protocol): (String,String,String) = sqlx::query_as(
        "SELECT company_id::text, application_id::text, protocol FROM interfaces WHERE id=$1::text::uuid")
        .bind(&interface).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
    let checked = validate_contract(&protocol, contract).await?;
    require_valid(&protocol, &checked, false)?;
    let digest = aicos_catalog::digest(contract);
    publication_gate::lock(&mut ctx.tx, &interface).await?;
    let existing: Option<String> = sqlx::query_scalar("SELECT semantic_version FROM interface_versions WHERE interface_id=$1::text::uuid AND contract_digest=$2")
        .bind(&interface).bind(&digest).fetch_optional(&mut *ctx.tx).await?;
    if let Some(existing) = existing {
        return Err(Problem::LifecycleConflict(format!(
            "This exact contract is already published as version {existing}."
        )));
    }
    let proposal = publication_gate::gate(
        &mut ctx.tx,
        &interface,
        contract,
        &digest,
        body["changeProposalId"].as_str(),
    )
    .await?;
    let version: String = sqlx::query_scalar("INSERT INTO interface_versions (tenant_id,company_id,application_id,interface_id,
            semantic_version,contract_digest,contract,operations,environments,required_scopes,published_by,published_at)
        VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6,$7::text::jsonb,$8::text::jsonb,$9,$10,$11::text::uuid,clock_timestamp())
        RETURNING id::text").bind(&ctx.tenant).bind(&company).bind(&application).bind(&interface)
        .bind(semver).bind(&digest).bind(contract.to_string()).bind(checked["operations"].to_string()).bind(&input.environments)
        .bind(&input.scopes).bind(&ctx.user).fetch_one(&mut *ctx.tx).await.map_err(|e|{
            if e.as_database_error().is_some_and(|err|err.is_unique_violation()) {
                Problem::LifecycleConflict(format!("Version {semver} is already published for this interface."))
            } else {e.into()}
        })?;
    let summary = json!({"protocol":protocol,"specVersion":checked["specVersion"],"title":checked["title"],
        "operationCount":checked["operations"].as_array().ok_or(Problem::Internal)?.len()});
    let evidence: String = sqlx::query_scalar("INSERT INTO evidence_records (tenant_id,company_id,subject_type,subject_id,
        evidence_type,origin,content_sha256,summary,verifier_id)
        VALUES ($1::text::uuid,$2::text::uuid,'interface_version',$3::text::uuid,'contract_snapshot','api:publish',$4,$5::text::jsonb,$6::text::uuid) RETURNING id::text")
        .bind(&ctx.tenant).bind(&company).bind(&version).bind(&digest).bind(summary.to_string()).bind(&ctx.user).fetch_one(&mut *ctx.tx).await?;
    if let Some(proposal) = proposal {
        sqlx::query("UPDATE change_proposals SET status='published',published_version_id=$1::text::uuid WHERE id=$2::text::uuid AND interface_id=$3::text::uuid AND status='approved'")
            .bind(&version).bind(proposal).bind(&interface).execute(&mut *ctx.tx).await?;
    }
    capabilities::invalidate_for_publication(&mut ctx, id, &interface, &version).await?;
    let dto = catalog::version_dto(&mut ctx.tx, &version).await?;
    knowledge::ingest::published(&mut ctx, id, &company, &interface, &dto, &evidence).await?;
    change::Change{tenant:&ctx.tenant,user:&ctx.user,id,key:&version,kind:"interface_version",version:1}
        .record(&mut ctx.tx,"interface_version.published","InterfaceVersionPublished",
            json!({"interfaceId":interface,"semanticVersion":semver,"digest":digest}),
            json!({"interfaceVersionId":version,"interfaceId":interface,"applicationId":application,"semanticVersion":semver,"contractDigest":digest})).await?;
    idem.store(&mut ctx.tx, &dto).await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(dto)).into_response())
}
