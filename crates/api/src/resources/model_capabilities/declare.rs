//! Declare one route's capabilities as a new immutable revision (owner/admin, `policy.manage`).
//! A declaration states what the model is said to accept; it qualifies nothing by itself, and a
//! new revision makes every earlier qualification of the route no longer current.
use super::*;
use axum::http::StatusCode;

const MODALITIES: [&str; 3] = ["text", "image", "audio"];
const REASONING: [&str; 3] = ["low", "medium", "high"];

pub(super) fn route_ok(s: &str) -> bool {
    let Some((provider, model)) = s.split_once(':') else {
        return false;
    };
    !provider.is_empty()
        && provider
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        && (1..=100).contains(&model.len())
        && model
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:/-".contains(&b))
}

struct Input {
    route: String,
    expected: i32,
    modalities: Vec<String>,
    reasoning: Option<Vec<String>>,
    context: Option<i32>,
}

fn strings(
    key: &str,
    v: Option<&Value>,
    allowed: &[&str],
    max: usize,
    errors: &mut Vec<Value>,
) -> Option<Vec<String>> {
    let Some(items) = v.and_then(Value::as_array) else {
        errors.push(issue(
            key,
            &format!("Invalid input: expected array, received {}", type_name(v)),
        ));
        return None;
    };
    let mut out: Vec<String> = Vec::new();
    for item in items {
        match item.as_str() {
            Some(s) if allowed.contains(&s) => {
                if out.iter().any(|o| o == s) {
                    errors.push(issue(key, "values must be unique"));
                    return None;
                }
                out.push(s.to_owned());
            }
            _ => {
                errors.push(issue(
                    key,
                    &format!("each value must be one of {}", allowed.join(", ")),
                ));
                return None;
            }
        }
    }
    if out.len() > max {
        errors.push(issue(key, &format!("at most {max} values")));
        return None;
    }
    Some(out)
}

fn input_data(req: &Request) -> Result<Input, Problem> {
    let obj = input::object(req)?;
    let mut errors = Vec::new();
    let route = match obj.get("route").and_then(Value::as_str) {
        Some(s) if route_ok(s) => s.to_owned(),
        _ => {
            errors.push(issue(
                "route",
                "must look like provider:model, e.g. ollama:qwen3:4b",
            ));
            String::new()
        }
    };
    let expected = match obj.get("expectedRevision") {
        Some(v)
            if v.as_i64()
                .is_some_and(|n| (0..=i64::from(i32::MAX - 1)).contains(&n)) =>
        {
            v.as_i64().unwrap_or(0) as i32
        }
        other => {
            errors.push(issue(
                "expectedRevision",
                &format!(
                    "Invalid input: expected an integer >= 0 (0 when none is declared yet), received {}",
                    type_name(other)
                ),
            ));
            0
        }
    };
    let modalities = strings(
        "inputModalities",
        obj.get("inputModalities"),
        &MODALITIES,
        3,
        &mut errors,
    )
    .unwrap_or_default();
    if !modalities.is_empty() && !modalities.iter().any(|m| m == "text") {
        errors.push(issue("inputModalities", "must include text"));
    }
    let reasoning = match obj.get("reasoningLevels") {
        None | Some(Value::Null) => None,
        v => strings("reasoningLevels", v, &REASONING, 3, &mut errors),
    };
    let context = match obj.get("contextLimitTokens") {
        None | Some(Value::Null) => None,
        Some(v) if v.as_i64().is_some_and(|n| (1..=10_000_000).contains(&n)) => {
            v.as_i64().map(|n| n as i32)
        }
        other => {
            errors.push(issue(
                "contextLimitTokens",
                &format!(
                    "Invalid input: expected an integer between 1 and 10000000, or null, received {}",
                    type_name(other)
                ),
            ));
            None
        }
    };
    input::check_keys(
        obj,
        &[
            "route",
            "expectedRevision",
            "inputModalities",
            "reasoningLevels",
            "contextLimitTokens",
        ],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(Input {
        route,
        expected,
        modalities,
        reasoning,
        context,
    })
}

pub(super) async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    req: Request,
) -> Response {
    declare(&app, &id, &company, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn declare(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "policy.manage").await?;
    let company = uuid_param("companyId", key)?;
    let input = input_data(&req)?;
    ensure_company(&mut ctx.tx, &company).await?;
    // One declaration of a route at a time; the revision is compared before it is taken.
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
        .bind(format!("model-capability:{company}:{}", input.route))
        .execute(&mut *ctx.tx)
        .await?;
    let current: i32 = sqlx::query_scalar(
        "SELECT coalesce(max(revision),0) FROM model_capability_declarations WHERE company_id=$1::text::uuid AND route=$2",
    )
    .bind(&company)
    .bind(&input.route)
    .fetch_one(&mut *ctx.tx)
    .await?;
    if current != input.expected {
        return Err(Problem::PreconditionFailed(
            "The route's capability declaration changed since you loaded it. Reload and retry.",
            Some(current),
        ));
    }
    let revision = current + 1;
    sqlx::query(
        "INSERT INTO model_capability_declarations(tenant_id,company_id,route,revision,input_modalities,reasoning_levels,context_limit_tokens,declared_by)
         VALUES($1::text::uuid,$2::text::uuid,$3,$4,$5,$6,$7,$8::text::uuid)",
    )
    .bind(&ctx.tenant)
    .bind(&company)
    .bind(&input.route)
    .bind(revision)
    .bind(&input.modalities)
    .bind(&input.reasoning)
    .bind(input.context)
    .bind(&ctx.user)
    .execute(&mut *ctx.tx)
    .await?;
    let body = declarations(&mut ctx.tx, &company, Some(&input.route))
        .await?
        .remove(&input.route)
        .ok_or(Problem::Internal)?
        .body;
    change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &company,
        kind: "model_capability",
        version: revision,
    }
    .record(
        &mut ctx.tx,
        "model_capability.declared",
        "ModelCapabilityDeclared",
        json!({"companyId":company,"route":input.route,"fromRevision":current,"toRevision":revision,
            "inputModalities":input.modalities,"reasoningLevels":input.reasoning,
            "contextLimitTokens":input.context}),
        json!({"companyId":company,"route":input.route,"revision":revision}),
    )
    .await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(body)).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn route_shape() {
        assert!(route_ok("ollama:qwen3:4b"));
        assert!(route_ok("openai-compatible:acme:org/gpt-4o"));
        assert!(route_ok("gateway:x"));
        assert!(!route_ok("ollama"));
        assert!(!route_ok("Ollama:x"));
        assert!(!route_ok("ollama:has space"));
    }

    #[test]
    fn unique_known_values() {
        let mut e = Vec::new();
        assert_eq!(
            strings("k", Some(&json!(["text", "image"])), &MODALITIES, 3, &mut e),
            Some(vec!["text".into(), "image".into()])
        );
        assert!(e.is_empty());
        assert!(strings("k", Some(&json!(["text", "text"])), &MODALITIES, 3, &mut e).is_none());
        assert!(strings("k", Some(&json!(["video"])), &MODALITIES, 3, &mut e).is_none());
        assert!(strings("k", Some(&json!("text")), &MODALITIES, 3, &mut e).is_none());
        assert_eq!(e.len(), 3);
    }
}
