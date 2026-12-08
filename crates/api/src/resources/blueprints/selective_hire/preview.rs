use super::*;
use crate::{
    http::{Entity, RequestId},
    resources::{ensure_company, input, query, scope, uuid_param},
    tenants::issue,
};
use axum::{
    extract::{Extension, Path, RawQuery, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
};
use regex::Regex;
use serde_json::Map;
use std::sync::LazyLock;

/// `BLUEPRINT_KEY_PATTERN` (packages/domain/src/blueprints.ts).
pub(super) static KEY: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-z_]+:[A-Za-z0-9._:/-]{1,280}$").unwrap());

/// `roleKey` as `BlueprintKey` validates it.
pub(super) fn role_key<'a>(
    v: Option<&'a Value>,
    path: &str,
    errors: &mut Vec<Value>,
) -> Option<&'a str> {
    match v {
        Some(Value::String(s)) if KEY.is_match(s) => Some(s),
        Some(Value::String(_)) => {
            errors.push(issue(
                path,
                "Invalid string: must match pattern /^[a-z_]+:[A-Za-z0-9._:/-]{1,280}$/",
            ));
            None
        }
        other => {
            errors.push(issue(
                path,
                &format!(
                    "Invalid input: expected string, received {}",
                    crate::tenants::type_name(other)
                ),
            ));
            None
        }
    }
}

fn params(raw: &str) -> Result<(String, String), Problem> {
    let fields: Map<String, Value> = query::fields(raw);
    let mut errors = Vec::new();
    let version = query::uuid(&fields, "versionId", &mut errors).map(str::to_owned);
    let key = match fields.get("roleKey") {
        Some(Value::Null) => {
            errors.push(issue(
                "roleKey",
                "Invalid input: expected string, received array",
            ));
            None
        }
        v => role_key(v, "roleKey", &mut errors).map(str::to_owned),
    };
    input::check_keys(&fields, &["versionId", "roleKey"], &mut errors);
    match (version, key) {
        (Some(v), Some(k)) if errors.is_empty() => Ok((v, k)),
        _ => Err(input::invalid(errors)),
    }
}

pub(super) async fn handler(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "company.read").await?;
        sqlx::query("SET TRANSACTION READ ONLY")
            .execute(&mut *ctx.tx)
            .await?;
        let company = uuid_param("companyId", &company)?;
        let (version, key) = params(raw.as_deref().unwrap_or_default())?;
        ensure_company(&mut ctx.tx, &company).await?;
        let src = source(&mut ctx.tx, &version, &key).await?;
        let a = assess(&mut ctx.tx, &company, &version, &src, false).await?;
        let disposition = a.disposition();
        let can_hire = aicos_authz::can(&ctx.role, "blueprint.manage")
            && aicos_authz::can(&ctx.role, "agent.manage");
        let basis = if disposition == "ready" {
            Binding {
                tenant: &ctx.tenant,
                user: &ctx.user,
                company: &company,
                version: &version,
                key: &key,
            }
            .sign(&app, &a.basis(&version, &key, &src.digest))
        } else {
            Value::Null
        };
        let role = src.role();
        let body = json!({
            "companyId": company,
            "blueprintId": src.blueprint_id,
            "blueprintName": src.blueprint_name,
            "versionId": version,
            "versionNumber": src.number,
            "sourceDigest": src.digest,
            "role": role,
            "instructionsDigest": aicos_workspace::revision(role.instructions.as_bytes()),
            "dependencies": a.dependencies.iter().map(Dependency::body).collect::<Vec<_>>(),
            "tools": split(&role.allowed_tools, &a.policy["allowedTools"]),
            "routes": split(&role.model_routes, &a.policy["allowedModelRoutes"]),
            "policy": {"version": a.policy_version, "isDefault": a.policy["isDefault"], "routing": a.policy["routing"]},
            "routeAllowed": route_allowed(&role.model_routes, &a.policy),
            "disposition": disposition,
            "existingAgentId": a.existing,
            "conflicts": a.conflicts.iter().map(|c| json!({"code": c.code, "agentId": c.agent, "detail": c.detail})).collect::<Vec<_>>(),
            "canHire": can_hire,
            "qualification": "not_qualified",
            "basis": basis,
        });
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(body).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_query_is_strict() {
        let v = "00000000-0000-4000-8000-000000000000";
        assert_eq!(
            params(&format!("versionId={v}&roleKey=agent:reviewer"))
                .ok()
                .unwrap(),
            (v.into(), "agent:reviewer".into())
        );
        for raw in [
            "roleKey=agent:x".to_string(),
            format!("versionId={v}"),
            format!("versionId={v}&roleKey=Agent"),
            format!("versionId={v}&roleKey=agent:x&roleKey=agent:y"),
            format!("versionId={v}&roleKey=agent:x&companyId={v}"),
            "versionId=nope&roleKey=agent:x".into(),
        ] {
            assert!(params(&raw).is_err(), "{raw}");
        }
    }
}
