use super::*;
use serde_json::Map;

fn numbers(obj: &Map<String, Value>, errors: &mut Vec<Value>, data: &mut Value) {
    for (name, min, max) in [
        ("maxSteps", 1, 50),
        ("maxToolCalls", 0, 100),
        ("maxTotalTokens", 1000, 2_000_000),
        ("maxDurationSeconds", 10, 7200),
    ] {
        if !obj.contains_key(name) {
            errors.push(issue(
                name,
                "Invalid input: expected number, received undefined",
            ));
        }
        data[name] = json!(input::bounded_integer(obj, name, 0, min, max, errors));
    }
    let key = "maxCostMicros";
    if let Some(v) = obj.get(key) {
        if let Some(n) = v.as_f64() {
            if n.fract() != 0.0 {
                errors.push(issue(key, "Invalid input: expected int, received number"));
            } else {
                if n.abs() > 9_007_199_254_740_991.0 {
                    errors.push(issue(
                        key,
                        if n.is_sign_negative() {
                            "Too small: expected int to be >=-9007199254740991"
                        } else {
                            "Too big: expected int to be <=9007199254740991"
                        },
                    ));
                }
                if n < 0.0 {
                    errors.push(issue(key, "Too small: expected number to be >=0"));
                }
                if n > 1_000_000_000_000.0 {
                    errors.push(issue(key, "Too big: expected number to be <=1000000000000"));
                }
                data[key] = json!(n as i64);
            }
        } else {
            errors.push(issue(
                key,
                &format!(
                    "Invalid input: expected number, received {}",
                    type_name(Some(v))
                ),
            ));
        }
    } else {
        data[key] = json!(1_000_000);
    }
}
pub(super) async fn save(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    persist(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
async fn persist(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "policy.manage").await?;
    let key = uuid_param("companyId", key)?;
    let expected = write::expected_or_zero(req.headers())?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let tools = grants::names(obj, "allowedTools", &mut errors);
    let routes = grants::names(obj, "allowedModelRoutes", &mut errors);
    let mut data = json!({"allowedTools":tools,"allowedModelRoutes":routes});
    numbers(obj, &mut errors, &mut data);
    let routing = obj.get("routing").unwrap_or(&Value::Null).as_str();
    if obj.contains_key("routing") && !matches!(routing, Some("ordered" | "observed")) {
        errors.push(issue(
            "routing",
            r#"Invalid option: expected one of "ordered"|"observed""#,
        ));
    }
    data["routing"] = json!(routing.unwrap_or("ordered"));
    if obj.get("sandboxNetwork").is_some_and(|v| v != "none") {
        errors.push(issue("sandboxNetwork", r#"Invalid input: expected "none""#));
    }
    data["sandboxNetwork"] = json!("none");
    input::check_keys(
        obj,
        &[
            "allowedTools",
            "allowedModelRoutes",
            "maxSteps",
            "maxToolCalls",
            "maxTotalTokens",
            "maxDurationSeconds",
            "maxCostMicros",
            "routing",
            "sandboxNetwork",
        ],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    ensure_company(&mut ctx.tx, &key).await?;
    grants::available(&mut ctx.tx, &key, &tools).await?;
    let current = policy(&mut ctx.tx, &key).await?;
    const CHANGED: &str = "The policy changed since you loaded it. Reload and retry.";
    let version = current["version"].as_i64().ok_or(Problem::Internal)?;
    if version != expected {
        return Err(Problem::PreconditionFailed(CHANGED, Some(version as i32)));
    }
    let saved: Option<i32> = sqlx::query_scalar(if expected == 0 {
        include_str!("policy_create.sql")
    } else {
        include_str!("policy_edit.sql")
    })
    .bind(&ctx.tenant)
    .bind(&key)
    .bind(&ctx.user)
    .bind(data.to_string())
    .bind(expected)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    let version = saved.ok_or(Problem::PreconditionFailed(CHANGED, None))?;
    data["version"] = json!(version);
    change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &key,
        kind: "company",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "execution_policy.updated",
        "ExecutionPolicyUpdated",
        data,
        json!({"companyId":key,"version":version}),
    )
    .await?;
    let dto = policy(&mut ctx.tx, &key).await?;
    ctx.tx.commit().await?;
    Ok(write::versioned(dto))
}
