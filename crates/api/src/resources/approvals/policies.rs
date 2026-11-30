use super::*;
use regex::Regex;
use serde_json::Map;
use std::{collections::HashSet, sync::LazyLock};

pub(super) async fn views(
    tx: &mut Tx,
    company: &str,
    actions: &[&str],
) -> Result<Vec<Value>, Problem> {
    let rows: Vec<(String, Vec<String>)> = sqlx::query_as(include_str!("policies.sql"))
        .bind(company)
        .bind(actions)
        .fetch_all(&mut **tx)
        .await?;
    rows.into_iter()
        .map(|(raw, environments)| {
            let mut view: Value = serde_json::from_str(&raw).map_err(|_| Problem::Internal)?;
            if view["action"] == "deployment.promote" {
                view["gatedEnvironments"] = json!(environments);
            }
            Ok(view)
        })
        .collect()
}

pub(super) async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "approval.read").await?;
        let key = uuid_param("companyId", &key)?;
        ensure_company(&mut ctx.tx, &key).await?;
        let items = views(&mut ctx.tx, &key, ACTIONS).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(json!({"items":items})).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

fn required_int(obj: &Map<String, Value>, name: &str, max: i32, errors: &mut Vec<Value>) -> i32 {
    if !obj.contains_key(name) {
        errors.push(issue(
            name,
            "Invalid input: expected number, received undefined",
        ));
    }
    input::bounded_integer(obj, name, 0, 1, max, errors)
}

fn environments(value: Option<&Value>, errors: &mut Vec<Value>) -> Option<Vec<String>> {
    let value = value?;
    let name = "gatedEnvironments";
    let Some(items) = value.as_array() else {
        errors.push(issue(
            name,
            &format!(
                "Invalid input: expected array, received {}",
                type_name(Some(value))
            ),
        ));
        return None;
    };
    if items.len() > 3 {
        errors.push(issue(name, "Too big: expected array to have <=3 items"));
        return None;
    }
    let mut valid = true;
    let mut result = Vec::new();
    for (i, v) in items.iter().enumerate() {
        match v.as_str() {
            Some(s @ ("development" | "staging" | "production")) => result.push(s.to_owned()),
            _ => {
                valid = false;
                errors.push(issue(
                    &format!("{name}.{i}"),
                    r#"Invalid option: expected one of "development"|"staging"|"production""#,
                ));
            }
        }
    }
    if items.is_empty() {
        errors.push(issue(name, "Too small: expected array to have >=1 items"));
    }
    if valid {
        if !result.iter().any(|s| s == "production") {
            errors.push(issue(name, "must include production"));
        }
        if result.iter().collect::<HashSet<_>>().len() != result.len() {
            errors.push(issue(name, "must not repeat an environment"));
        }
    }
    Some(result)
}

pub(super) async fn put(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((key, action)): Path<(String, String)>,
    req: Request,
) -> Response {
    update(&app, &id, &key, &action, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn update(
    app: &App,
    id: &RequestId,
    key: &str,
    action: &str,
    req: Request,
) -> Result<Response, Problem> {
    static ACTION_NAME: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[a-z][a-z_]{0,30}\.[a-z][a-z_]{0,30}$").unwrap());
    let mut ctx = scope(app, req.headers(), None, "policy.manage").await?;
    let key = uuid_param("companyId", key)?;
    if !ACTION_NAME.is_match(action) {
        return Err(input::invalid(vec![issue(
            "(body)",
            "must look like noun.verb, e.g. pull_request.merge",
        )]));
    }
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let approvals = required_int(obj, "requiredApprovals", 3, &mut errors);
    let role = obj.get("approverRole").and_then(Value::as_str);
    if !matches!(role, Some("owner" | "admin" | "member")) {
        errors.push(issue(
            "approverRole",
            r#"Invalid option: expected one of "owner"|"admin"|"member""#,
        ));
    }
    let hours = required_int(obj, "expiresAfterHours", 720, &mut errors);
    let env = environments(obj.get("gatedEnvironments"), &mut errors);
    let sole = obj.get("allowSoleApprover").and_then(Value::as_bool);
    if obj.contains_key("allowSoleApprover") && sole.is_none() {
        errors.push(issue(
            "allowSoleApprover",
            &format!(
                "Invalid input: expected boolean, received {}",
                type_name(obj.get("allowSoleApprover"))
            ),
        ));
    }
    input::check_keys(
        obj,
        &[
            "requiredApprovals",
            "approverRole",
            "expiresAfterHours",
            "gatedEnvironments",
            "allowSoleApprover",
        ],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let expected = write::expected_or_zero(req.headers())?;
    if !ACTIONS.contains(&action) {
        return Err(Problem::ValidationDetail(
            format!("Action {action} is not a gated action this platform can execute."),
            json!([issue(
                "action",
                &format!("must be one of {}", ACTIONS.join(", "))
            )]),
        ));
    }
    if env.is_some() && action != "deployment.promote" {
        return Err(Problem::ValidationDetail(
            "Only deployment.promote gates environments.".into(),
            json!([issue("gatedEnvironments", "only for deployment.promote")]),
        ));
    }
    ensure_company(&mut ctx.tx, &key).await?;
    let updated = if expected == 0 {
        sqlx::query("INSERT INTO approval_policies(tenant_id,company_id,action,required_approvals,approver_role,expires_after_hours,gated_environments,allow_sole_approver,updated_by,updated_at)
            VALUES ($1::text::uuid,$2::text::uuid,$3,$4,$5,$6,$7,$8,$9::text::uuid,date_trunc('milliseconds',clock_timestamp()))
            ON CONFLICT (tenant_id,company_id,action) DO NOTHING")
            .bind(&ctx.tenant).bind(&key).bind(action).bind(approvals).bind(role).bind(hours).bind(env).bind(sole.unwrap_or(false)).bind(&ctx.user)
            .execute(&mut *ctx.tx).await?
    } else {
        sqlx::query("UPDATE approval_policies SET required_approvals=$3,approver_role=$4,expires_after_hours=$5,gated_environments=$6,
            allow_sole_approver=$7,updated_by=$8::text::uuid,updated_at=date_trunc('milliseconds',clock_timestamp())
            WHERE company_id=$1::text::uuid AND action=$2 AND version::bigint=$9")
            .bind(&key).bind(action).bind(approvals).bind(role).bind(hours).bind(env).bind(sole.unwrap_or(false)).bind(&ctx.user).bind(expected)
            .execute(&mut *ctx.tx).await?
    };
    if updated.rows_affected() != 1 {
        return Err(Problem::PreconditionFailed(
            "If-Match does not match the current version.",
            None,
        ));
    }
    let view = views(&mut ctx.tx, &key, &[action])
        .await?
        .pop()
        .ok_or(Problem::Internal)?;
    let mut metadata = Value::Object(obj.clone());
    metadata["action"] = json!(action);
    metadata["from"] = json!(expected);
    metadata["to"] = view["version"].clone();
    let mut payload = metadata.clone();
    payload["id"] = json!(key);
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &key,
        kind: "company",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "approval_policy.updated",
        "ApprovalPolicyUpdated",
        metadata,
        payload,
    )
    .await?;
    ctx.tx.commit().await?;
    Ok(write::versioned(view))
}
