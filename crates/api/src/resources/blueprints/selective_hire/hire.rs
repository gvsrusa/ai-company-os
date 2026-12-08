use super::*;
use crate::{
    http::{Entity, RequestId},
    idempotency::PostKey,
    resources::{TenantScope, change::Change, ensure_company, input, scope, uuid_param},
    tenants::{issue, type_name},
};
use axum::{
    extract::{Extension, Path, Request, State},
    response::{IntoResponse, Response},
};
use preview::role_key;
use std::collections::BTreeSet;

const AGENT: &str = concat!(
    include_str!("../../runtime_config/agents.sql"),
    " WHERE id=$1::text::uuid"
);
const KINDS: [&str; 2] = ["department", "manager"];

fn uuid(v: Option<&Value>, path: &str, errors: &mut Vec<Value>) -> Option<String> {
    match v {
        Some(Value::String(s)) if crate::resources::valid_dto_uuid(s) => Some(s.to_owned()),
        Some(Value::String(_)) => {
            errors.push(issue(path, "Invalid UUID"));
            None
        }
        other => {
            errors.push(issue(
                path,
                &format!(
                    "Invalid input: expected string, received {}",
                    type_name(other)
                ),
            ));
            None
        }
    }
}

/// `RoleHireBasis` (strict).
fn basis(v: Option<&Value>, errors: &mut Vec<Value>) -> Value {
    let Some(o) = v.and_then(Value::as_object) else {
        errors.push(issue(
            "basis",
            &format!("Invalid input: expected object, received {}", type_name(v)),
        ));
        return Value::Null;
    };
    uuid(o.get("versionId"), "basis.versionId", errors);
    role_key(o.get("roleKey"), "basis.roleKey", errors);
    if !o
        .get("sourceDigest")
        .and_then(Value::as_str)
        .is_some_and(|s| {
            s.strip_prefix("sha256:").is_some_and(|h| {
                h.len() == 64
                    && h.bytes()
                        .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
            })
        })
    {
        errors.push(issue(
            "basis.sourceDigest",
            "Invalid string: must match pattern /^sha256:[0-9a-f]{64}$/",
        ));
    }
    input::integer_at_least(
        o.get("policyVersion"),
        "basis.policyVersion",
        0,
        "Too small: expected number to be >=0",
        errors,
    );
    for key in ["departmentId", "managerId"] {
        match o.get(key) {
            Some(Value::Null) => {}
            other => {
                uuid(other, &format!("basis.{key}"), errors);
            }
        }
    }
    if !o
        .get("token")
        .and_then(Value::as_str)
        .is_some_and(|t| (1..=4096).contains(&t.chars().count()))
    {
        errors.push(issue("basis.token", "expected the preview's token"));
    }
    let mut extra = Vec::new();
    input::check_keys(
        o,
        &[
            "versionId",
            "roleKey",
            "sourceDigest",
            "policyVersion",
            "departmentId",
            "managerId",
            "token",
        ],
        &mut extra,
    );
    if !extra.is_empty() {
        errors.push(issue("basis", "unrecognized keys"));
    }
    Value::Object(o.clone())
}

/// `RoleHireCreate` (strict); `confirmOmitted` defaults to none.
fn params(obj: &serde_json::Map<String, Value>) -> Result<Value, Problem> {
    let mut errors = Vec::new();
    let version = uuid(obj.get("versionId"), "versionId", &mut errors);
    let key = role_key(obj.get("roleKey"), "roleKey", &mut errors).map(str::to_owned);
    let mut confirmed = BTreeSet::new();
    match obj.get("confirmOmitted") {
        None => {}
        Some(Value::Array(items)) => {
            if items.len() > 2 {
                errors.push(issue(
                    "confirmOmitted",
                    "Too big: expected array to have <=2 items",
                ));
            }
            for (i, item) in items.iter().enumerate() {
                match item.as_str() {
                    Some(s) if KINDS.contains(&s) => {
                        confirmed.insert(s.to_owned());
                    }
                    _ => errors.push(issue(
                        &format!("confirmOmitted.{i}"),
                        "Invalid option: expected one of \"department\"|\"manager\"",
                    )),
                }
            }
        }
        other => errors.push(issue(
            "confirmOmitted",
            &format!(
                "Invalid input: expected array, received {}",
                type_name(other)
            ),
        )),
    }
    let basis = basis(obj.get("basis"), &mut errors);
    input::check_keys(
        obj,
        &["versionId", "roleKey", "confirmOmitted", "basis"],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(json!({"versionId":version,"roleKey":key,"confirmOmitted":confirmed,"basis":basis}))
}

pub(super) async fn handler(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    req: Request,
) -> Response {
    hire(&app, &id, &company, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn hire(app: &App, id: &RequestId, company: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "blueprint.manage").await?;
    if !aicos_authz::can(&ctx.role, "agent.manage") {
        return Err(Problem::Forbidden);
    }
    let company = uuid_param("companyId", company)?;
    let body = params(input::object(&req)?)?;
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
    let version = body["versionId"]
        .as_str()
        .ok_or(Problem::Internal)?
        .to_ascii_lowercase();
    let key = body["roleKey"].as_str().ok_or(Problem::Internal)?;
    // The signature binds the caller, tenant, destination, version and role: checked before the
    // lock, so a forged or borrowed basis reads and writes nothing.
    let reviewed = Binding {
        tenant: &ctx.tenant,
        user: &ctx.user,
        company: &company,
        version: &version,
        key,
    }
    .verify(app, &body["basis"])?;
    if !reviewed["versionId"]
        .as_str()
        .is_some_and(|v| v.eq_ignore_ascii_case(&version))
        || reviewed["roleKey"] != body["roleKey"]
    {
        return Err(stale(
            "The preview you reviewed was for another role. Nothing was hired. Preview this role again, then hire it.".into(),
        ));
    }
    lock(&mut ctx.tx, &company).await?;
    let src = source(&mut ctx.tx, &version, key).await?;
    let a = assess(&mut ctx.tx, &company, &version, &src, true).await?;
    let (status, response) = if let Some(agent) = &a.existing {
        // The same lineage: the employee this hire (or an earlier apply) already created.
        (
            StatusCode::OK,
            existing(&mut ctx.tx, &company, agent, &version, key, &src.digest).await?,
        )
    } else {
        if !a.conflicts.is_empty() {
            let errors: Vec<_> = a
                .conflicts
                .iter()
                .map(|c| json!({"path":c.code,"message":c.detail}))
                .collect();
            return Err(Problem::CodedConflict(
                "conflict",
                format!(
                    "The role cannot be hired into this company: {} Nothing was hired.",
                    a.conflicts
                        .iter()
                        .map(|c| c.detail.as_str())
                        .collect::<Vec<_>>()
                        .join(" ")
                ),
                Some(json!(errors)),
            ));
        }
        let current = a.basis(&version, key, &src.digest);
        let changes = changed(&reviewed, &current);
        if !changes.is_empty() {
            return Err(stale(format!(
                "What you reviewed changed before the role was hired: {}. Nothing was hired. Review the new preview, then hire again.",
                changes.join("; ")
            )));
        }
        let omitted: BTreeSet<&str> = a.omitted().into_iter().collect();
        let confirmed: BTreeSet<&str> = body["confirmOmitted"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        if omitted != confirmed {
            let missing: Vec<_> = omitted.difference(&confirmed).copied().collect();
            let message = if missing.is_empty() {
                "Only omitted relationships are confirmed; this role's resolve to existing records."
                    .to_string()
            } else {
                format!(
                    "Confirm that the employee is hired without its {}.",
                    missing.join(" and ")
                )
            };
            return Err(input::invalid(vec![issue("confirmOmitted", &message)]));
        }
        let receipt = create(&mut ctx, id, &company, &version, &src, &a, &current).await?;
        (StatusCode::CREATED, receipt)
    };
    idem.store_status(&mut ctx.tx, status, &response).await?;
    ctx.tx.commit().await?;
    Ok((status, Entity(response)).into_response())
}

async fn agent(tx: &mut Tx, key: &str) -> Result<Value, Problem> {
    let raw: String = sqlx::query_scalar(AGENT)
        .bind(key)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)?;
    parse(&raw)
}

async fn existing(
    tx: &mut Tx,
    company: &str,
    agent_id: &str,
    version: &str,
    key: &str,
    digest: &str,
) -> Result<Value, Problem> {
    let receipt: Option<(String, String, String)> = sqlx::query_as(
        "SELECT id::text,hired_by::text,to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')
         FROM role_hires WHERE company_id=$1::text::uuid AND agent_id=$2::text::uuid",
    )
    .bind(company)
    .bind(agent_id)
    .fetch_optional(&mut **tx)
    .await?;
    let agent = agent(tx, agent_id).await?;
    Ok(json!({
        "receiptId": receipt.as_ref().map(|r| &r.0),
        "companyId": company,
        "agentId": agent_id,
        "versionId": version,
        "roleKey": key,
        "sourceDigest": digest,
        "disposition": "alreadyInstalled",
        "origin": if receipt.is_some() { "roleHire" } else { "blueprintApply" },
        "hiredBy": receipt.as_ref().map(|r| &r.1),
        "hiredAt": receipt.as_ref().map(|r| &r.2),
        "agent": agent,
    }))
}

fn write_error(error: sqlx::Error) -> Problem {
    if error
        .as_database_error()
        .is_some_and(|e| e.is_unique_violation())
    {
        // A custom employee took the slug outside the blueprint lock, after the assessment.
        Problem::CodedConflict(
            "conflict",
            "Another employee took this role's slug or key while it was being hired. Nothing was hired. Preview the role again.".into(),
            None,
        )
    } else {
        error.into()
    }
}

async fn create(
    ctx: &mut TenantScope,
    id: &RequestId,
    company: &str,
    version: &str,
    src: &Source,
    a: &Assessment,
    basis: &Value,
) -> Result<Value, Problem> {
    let r = src.role();
    let agent_id: String = sqlx::query_scalar("INSERT INTO agents
        (tenant_id,company_id,department_id,reports_to_agent_id,slug,name,role_title,instructions,instructions_digest,allowed_tools,model_routes,design_role,created_by,blueprint_version_id,blueprint_key)
        VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6,$7,$8,$9,$10,$11,$12,$13::text::uuid,$14::text::uuid,$15) RETURNING id::text")
        .bind(&ctx.tenant).bind(company).bind(a.id("department")).bind(a.id("manager"))
        .bind(&r.slug).bind(&r.name).bind(&r.role_title).bind(&r.instructions).bind(aicos_workspace::revision(r.instructions.as_bytes()))
        .bind(&r.allowed_tools).bind(&r.model_routes).bind(&r.design_role).bind(&ctx.user).bind(version).bind(&r.key)
        .fetch_one(&mut *ctx.tx).await.map_err(write_error)?;
    let (receipt, hired_at): (String, String) = sqlx::query_as(
        "INSERT INTO role_hires (tenant_id,company_id,agent_id,blueprint_version_id,role_key,source_digest,basis_digest,hired_by)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6,$7,$8::text::uuid)
         RETURNING id::text,to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')",
    )
    .bind(&ctx.tenant)
    .bind(company)
    .bind(&agent_id)
    .bind(version)
    .bind(&r.key)
    .bind(&src.digest)
    .bind(digest(basis))
    .bind(&ctx.user)
    .fetch_one(&mut *ctx.tx)
    .await
    .map_err(write_error)?;
    let change = Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &agent_id,
        kind: "agent",
        version: 1,
    };
    change
        .record(
            &mut ctx.tx,
            "agent.created",
            "AgentCreated",
            json!({"slug":r.slug,"allowedTools":r.allowed_tools,"modelRoutes":r.model_routes,"companyId":company,
                "blueprintVersionId":version,"roleKey":r.key,"roleHireId":receipt}),
            json!({"agentId":agent_id,"companyId":company}),
        )
        .await?;
    change
        .record(
            &mut ctx.tx,
            "role.hired",
            "RoleHired",
            json!({"companyId":company,"blueprintVersionId":version,"roleKey":r.key,"sourceDigest":src.digest,
                "roleHireId":receipt,"departmentId":a.id("department"),"managerId":a.id("manager"),"omitted":a.omitted()}),
            json!({"agentId":agent_id,"companyId":company,"roleHireId":receipt}),
        )
        .await?;
    let agent = agent(&mut ctx.tx, &agent_id).await?;
    Ok(json!({
        "receiptId": receipt,
        "companyId": company,
        "agentId": agent_id,
        "versionId": version,
        "roleKey": r.key,
        "sourceDigest": src.digest,
        "disposition": "created",
        "origin": "roleHire",
        "hiredBy": ctx.user,
        "hiredAt": hired_at,
        "agent": agent,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ok() -> Value {
        json!({"versionId":"00000000-0000-4000-8000-000000000000","roleKey":"agent:reviewer",
            "basis":{"versionId":"00000000-0000-4000-8000-000000000000","roleKey":"agent:reviewer",
                "sourceDigest":format!("sha256:{}","a".repeat(64)),"policyVersion":0,
                "departmentId":null,"managerId":null,"token":"t.s"}})
    }

    #[test]
    fn the_body_is_strict_and_defaults_confirmations() {
        let body = params(ok().as_object().unwrap()).ok().unwrap();
        assert_eq!(body["confirmOmitted"], json!([]));
        let mut with = ok();
        with["confirmOmitted"] = json!(["manager", "department"]);
        assert_eq!(
            params(with.as_object().unwrap()).ok().unwrap()["confirmOmitted"],
            json!(["department", "manager"])
        );
        for (field, value) in [
            ("confirmOmitted", json!(["budget"])),
            ("confirmOmitted", json!("department")),
            ("roleKey", json!("Reviewer")),
            ("versionId", json!("nope")),
            ("surplus", json!(true)),
        ] {
            let mut bad = ok();
            bad[field] = value;
            assert!(params(bad.as_object().unwrap()).is_err(), "{field}");
        }
        for (field, value) in [
            ("policyVersion", json!(-1)),
            ("sourceDigest", json!("sha256:x")),
            ("managerId", json!("x")),
            ("token", json!("")),
            ("extra", json!(1)),
        ] {
            let mut bad = ok();
            bad["basis"][field] = value;
            assert!(params(bad.as_object().unwrap()).is_err(), "basis.{field}");
        }
        let mut no_basis = ok();
        no_basis.as_object_mut().unwrap().remove("basis");
        assert!(params(no_basis.as_object().unwrap()).is_err());
    }
}
