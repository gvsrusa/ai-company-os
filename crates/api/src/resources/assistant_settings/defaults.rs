use super::resolve::{Facts, resolve};
use super::settings::strings;
use super::*;
use crate::http::Entity;
use crate::resources::{query, runtime_config};
use axum::extract::RawQuery;
use axum::response::IntoResponse;

pub(super) const PERMISSIONS: [&str; 2] = ["ask", "autoReadOnly"];
pub(super) const REASONING: [&str; 3] = ["low", "medium", "high"];

fn route_ok(s: &str) -> bool {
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

/// One `fixed`/`lastUsed` choice (strict): `fixed` carries a valid value, `lastUsed` none.
fn choice(obj: &Map<String, Value>, key: &str, errors: &mut Vec<Value>) -> Value {
    let Some(c) = obj.get(key).and_then(Value::as_object) else {
        errors.push(issue(
            key,
            &format!(
                "Invalid input: expected object, received {}",
                type_name(obj.get(key))
            ),
        ));
        return Value::Null;
    };
    let mut extra = Vec::new();
    input::check_keys(c, &["mode", "value"], &mut extra);
    if !extra.is_empty() {
        errors.push(issue(key, "unrecognized keys"));
    }
    match (c.get("mode").and_then(Value::as_str), c.get("value")) {
        (Some("lastUsed"), None) => json!({"mode":"lastUsed"}),
        (Some("fixed"), Some(Value::String(v)))
            if match key {
                "model" => route_ok(v),
                "permission" => PERMISSIONS.contains(&v.as_str()),
                _ => REASONING.contains(&v.as_str()),
            } =>
        {
            json!({"mode":"fixed","value":v})
        }
        (Some("fixed"), _) => {
            errors.push(issue(
                &format!("{key}.value"),
                "a fixed choice needs a valid value",
            ));
            Value::Null
        }
        (Some("lastUsed"), Some(_)) => {
            errors.push(issue(
                &format!("{key}.value"),
                "a last-used choice has no value",
            ));
            Value::Null
        }
        _ => {
            errors.push(issue(
                &format!("{key}.mode"),
                "Invalid option: expected one of \"fixed\"|\"lastUsed\"",
            ));
            Value::Null
        }
    }
}

/// `PickerDefaultsUpdate` (strict).
fn put_body(obj: &Map<String, Value>) -> Result<Value, Problem> {
    let mut errors = Vec::new();
    let agent = uuid_field(obj, "agentId", false, &mut errors);
    let project = uuid_field(obj, "projectId", true, &mut errors);
    if !obj.contains_key("projectId") {
        errors.push(issue(
            "projectId",
            "Invalid input: expected string, received undefined",
        ));
    }
    let revision = input::integer_at_least(
        obj.get("revision"),
        "revision",
        0,
        "Too small: expected number to be >=0",
        &mut errors,
    );
    let model = choice(obj, "model", &mut errors);
    let permission = choice(obj, "permission", &mut errors);
    let reasoning = choice(obj, "reasoning", &mut errors);
    input::check_keys(
        obj,
        &[
            "agentId",
            "projectId",
            "revision",
            "model",
            "permission",
            "reasoning",
        ],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(
        json!({"agentId":agent,"projectId":project,"revision":revision,"model":model,
              "permission":permission,"reasoning":reasoning}),
    )
}

macro_rules! row {
    () => {
        concat!(
    "SELECT json_build_object('revision',revision,
       'model',CASE WHEN model_mode='fixed' THEN json_build_object('mode','fixed','value',model_value) ELSE json_build_object('mode','lastUsed') END,
       'permission',CASE WHEN permission_mode='fixed' THEN json_build_object('mode','fixed','value',permission_value) ELSE json_build_object('mode','lastUsed') END,
       'reasoning',CASE WHEN reasoning_mode='fixed' THEN json_build_object('mode','fixed','value',reasoning_value) ELSE json_build_object('mode','lastUsed') END,
       'lastUsed',json_build_object('model',last_model,'permission',last_permission,'reasoning',last_reasoning,
         'at',CASE WHEN last_used_at IS NULL THEN NULL ELSE ",
    iso!("last_used_at"),
    " END))::text
     FROM assistant_picker_defaults
    WHERE company_id=$1::text::uuid AND agent_id=$2::text::uuid AND user_id=$3::text::uuid
      AND project_id IS NOT DISTINCT FROM $4::text::uuid"
        )
    };
}
const ROW: &str = row!();
const ROW_LOCKED: &str = concat!(row!(), " FOR UPDATE");

/// No row: last-used model, ask before each tool use, last-used reasoning.
fn safe_defaults() -> Value {
    json!({"revision":0,"model":{"mode":"lastUsed"},"permission":{"mode":"fixed","value":"ask"},
           "reasoning":{"mode":"lastUsed"},
           "lastUsed":{"model":null,"permission":null,"reasoning":null,"at":null}})
}

async fn stored(
    tx: &mut Tx,
    company: &str,
    agent: &str,
    user: &str,
    project: Option<&str>,
    lock: bool,
) -> Result<Value, Problem> {
    let raw: Option<String> = sqlx::query_scalar(if lock { ROW_LOCKED } else { ROW })
        .bind(company)
        .bind(agent)
        .bind(user)
        .bind(project)
        .fetch_optional(&mut **tx)
        .await?;
    raw.map_or_else(|| Ok(safe_defaults()), |r| parse(&r))
}

/// The employee (in this company) and the destination project (in this company), or 404.
async fn subject(
    tx: &mut Tx,
    company: &str,
    agent: &str,
    project: Option<&str>,
) -> Result<(String, String, Vec<String>), Problem> {
    let employee: (String, String, Vec<String>) = sqlx::query_as(
        "SELECT name,status,model_routes FROM agents WHERE id=$1::text::uuid AND company_id=$2::text::uuid",
    )
    .bind(agent)
    .bind(company)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(Problem::MissingDetail(
        "The employee was not found in this company.",
    ))?;
    if let Some(project) = project {
        sqlx::query("SELECT 1 FROM projects WHERE id=$1::text::uuid AND company_id=$2::text::uuid")
            .bind(project)
            .bind(company)
            .fetch_optional(&mut **tx)
            .await?
            .ok_or(Problem::MissingDetail(
                "The project was not found in this company.",
            ))?;
    }
    Ok(employee)
}

/// The response: the stored (or safe) defaults and their resolution against current facts.
async fn resolved(
    tx: &mut Tx,
    company: &str,
    agent: &str,
    project: Option<&str>,
    employee: &(String, String, Vec<String>),
    defaults: Value,
) -> Result<Value, Problem> {
    let policy = runtime_config::policy(tx, company).await?;
    let allowed = strings(&policy["allowedModelRoutes"]);
    let mut facts = Facts {
        name: &employee.0,
        status: &employee.1,
        routes: &employee.2,
        allowed: &allowed,
        policy_version: policy["version"].as_i64().unwrap_or(0),
        // A model route has no permission mode: that belongs to a harness, not yet declared.
        permission_modes: None,
        reasoning_levels: None,
    };
    let mut resolution = resolve(&facts, &defaults);
    // Reasoning values of the resolved route, from slice 08's capability resolver (ADR-0225).
    let levels = match resolution["model"]["value"].as_str() {
        Some(route) if resolution["model"]["state"] == "ready" => {
            crate::resources::model_capabilities::reasoning_levels(tx, company, route).await?
        }
        _ => None,
    };
    if levels.is_some() {
        facts.reasoning_levels = levels.as_deref();
        resolution = resolve(&facts, &defaults);
    }
    let mut body = defaults;
    body["companyId"] = json!(company);
    body["agentId"] = json!(agent);
    body["projectId"] = json!(project);
    body["policyVersion"] = json!(facts.policy_version);
    body["employee"] = json!({"name":employee.0,"status":employee.1});
    body["resolved"] = resolution;
    Ok(body)
}

/// `GET /v1/companies/{company_id}/assistant-defaults?agentId=&projectId=`: the caller's own.
pub(super) async fn show(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    RawQuery(raw): RawQuery,
    headers: axum::http::HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "run.read").await?;
        let company = uuid_param("companyId", &company)?;
        let fields = query::fields(raw.as_deref().unwrap_or(""));
        let mut errors = Vec::new();
        let agent = query::uuid(&fields, "agentId", &mut errors).map(str::to_ascii_lowercase);
        let project = if fields.contains_key("projectId") {
            query::uuid(&fields, "projectId", &mut errors).map(str::to_ascii_lowercase)
        } else {
            None
        };
        let mut extra = Vec::new();
        input::check_keys(&fields, &["agentId", "projectId"], &mut extra);
        errors.extend(extra);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        let agent = agent.ok_or(Problem::Internal)?;
        ensure_company(&mut ctx.tx, &company).await?;
        let employee = subject(&mut ctx.tx, &company, &agent, project.as_deref()).await?;
        let defaults = stored(
            &mut ctx.tx,
            &company,
            &agent,
            &ctx.user,
            project.as_deref(),
            false,
        )
        .await?;
        let body = resolved(
            &mut ctx.tx,
            &company,
            &agent,
            project.as_deref(),
            &employee,
            defaults,
        )
        .await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(body).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// `PUT /v1/companies/{company_id}/assistant-defaults` (run.start): the caller's own choices for
/// one employee and destination, against the revision they were made from.
pub(super) async fn save(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    req: Request,
) -> Response {
    put(&app, &company, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

fn mode(c: &Value) -> &str {
    c["mode"].as_str().unwrap_or("lastUsed")
}

async fn put(app: &App, company: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "run.start").await?;
    let company = uuid_param("companyId", company)?;
    let body = put_body(input::object(&req)?)?;
    let agent = body["agentId"].as_str().ok_or(Problem::Internal)?;
    let project = body["projectId"].as_str();
    ensure_company(&mut ctx.tx, &company).await?;
    let employee = subject(&mut ctx.tx, &company, agent, project).await?;
    if employee.1 == "retired" {
        return Err(Problem::LifecycleConflict(format!(
            "{} is retired; defaults for it cannot be saved.",
            employee.0
        )));
    }
    if let Some(route) = body["model"]["value"].as_str()
        && !employee.2.iter().any(|r| r == route)
    {
        return Err(input::invalid(vec![issue(
            "model.value",
            &format!("{route} is not one of {}'s model routes", employee.0),
        )]));
    }
    let current = stored(&mut ctx.tx, &company, agent, &ctx.user, project, true).await?;
    if current["revision"].as_i64() != body["revision"].as_i64() {
        return Err(stale(format!(
            "Your defaults for {} changed in another tab (now revision {}). Nothing was saved. Review them, then save again.",
            employee.0, current["revision"]
        )));
    }
    let (m, p, r) = (&body["model"], &body["permission"], &body["reasoning"]);
    let result = if current["revision"] == 0 {
        sqlx::query(
            "INSERT INTO assistant_picker_defaults (tenant_id,company_id,user_id,agent_id,project_id,
               model_mode,model_value,permission_mode,permission_value,reasoning_mode,reasoning_value)
             VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,$6,$7,$8,$9,$10,$11)",
        )
        .bind(&ctx.tenant)
        .bind(&company)
        .bind(&ctx.user)
        .bind(agent)
        .bind(project)
        .bind(mode(m))
        .bind(m["value"].as_str())
        .bind(mode(p))
        .bind(p["value"].as_str())
        .bind(mode(r))
        .bind(r["value"].as_str())
        .execute(&mut *ctx.tx)
        .await
    } else {
        sqlx::query(
            "UPDATE assistant_picker_defaults SET model_mode=$5,model_value=$6,permission_mode=$7,
               permission_value=$8,reasoning_mode=$9,reasoning_value=$10,revision=revision+1,updated_at=now()
             WHERE company_id=$1::text::uuid AND agent_id=$2::text::uuid AND user_id=$3::text::uuid
               AND project_id IS NOT DISTINCT FROM $4::text::uuid",
        )
        .bind(&company)
        .bind(agent)
        .bind(&ctx.user)
        .bind(project)
        .bind(mode(m))
        .bind(m["value"].as_str())
        .bind(mode(p))
        .bind(p["value"].as_str())
        .bind(mode(r))
        .bind(r["value"].as_str())
        .execute(&mut *ctx.tx)
        .await
    };
    result.map_err(|e| {
        if e.as_database_error()
            .is_some_and(|d| d.is_unique_violation())
        {
            stale("Your defaults were saved in another tab at the same time. Nothing was saved here. Review them, then save again.".into())
        } else {
            e.into()
        }
    })?;
    let defaults = stored(&mut ctx.tx, &company, agent, &ctx.user, project, false).await?;
    // ADR-0240: a request naming a reviewed proposal must write exactly its change.
    crate::resources::assistant_proposals::applied_defaults(
        &mut ctx.tx,
        req.headers(),
        &ctx.user,
        &company,
        agent,
        project,
        &current,
        &body,
        &defaults,
    )
    .await?;
    let body = resolved(&mut ctx.tx, &company, agent, project, &employee, defaults).await?;
    ctx.tx.commit().await?;
    Ok(Entity(body).into_response())
}

/// ADR-0222 §6: record the values an authorized use actually sent. Call it only inside the
/// transaction of a use that succeeded (for example, the plan draft that was accepted), with the
/// user, tenant and company of that transaction's scope. Never bumps the person's revision.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn record_use(
    tx: &mut Tx,
    tenant: &str,
    company: &str,
    user: &str,
    agent: &str,
    project: Option<&str>,
    model: Option<&str>,
    permission: Option<&str>,
    reasoning: Option<&str>,
) -> Result<(), Problem> {
    sqlx::query(
        "INSERT INTO assistant_picker_defaults (tenant_id,company_id,user_id,agent_id,project_id,
           last_model,last_permission,last_reasoning,last_used_at)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,$6,$7,$8,now())
         ON CONFLICT ON CONSTRAINT assistant_picker_defaults_scope DO UPDATE SET
           last_model=coalesce(EXCLUDED.last_model,assistant_picker_defaults.last_model),
           last_permission=coalesce(EXCLUDED.last_permission,assistant_picker_defaults.last_permission),
           last_reasoning=coalesce(EXCLUDED.last_reasoning,assistant_picker_defaults.last_reasoning),
           last_used_at=now()",
    )
    .bind(tenant)
    .bind(company)
    .bind(user)
    .bind(agent)
    .bind(project)
    .bind(model)
    .bind(permission)
    .bind(reasoning)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ok() -> Value {
        json!({"agentId":"00000000-0000-4000-8000-000000000001","projectId":null,"revision":0,
               "model":{"mode":"fixed","value":"ollama:qwen3:4b"},
               "permission":{"mode":"fixed","value":"ask"},"reasoning":{"mode":"lastUsed"}})
    }

    #[test]
    fn choices_are_strict() {
        assert!(put_body(ok().as_object().unwrap()).is_ok());
        for (field, value) in [
            ("model", json!({"mode":"fixed"})),
            ("model", json!({"mode":"fixed","value":"Not A Route"})),
            (
                "model",
                json!({"mode":"lastUsed","value":"ollama:qwen3:4b"}),
            ),
            ("permission", json!({"mode":"fixed","value":"yolo"})),
            ("reasoning", json!({"mode":"fixed","value":"max"})),
            ("reasoning", json!({"mode":"sometimes"})),
            ("reasoning", json!({"mode":"lastUsed","extra":1})),
            ("revision", json!(-1)),
            ("projectId", json!("nope")),
            ("surplus", json!(true)),
        ] {
            let mut bad = ok();
            bad[field] = value;
            assert!(put_body(bad.as_object().unwrap()).is_err(), "{field}");
        }
        let mut missing = ok();
        missing.as_object_mut().unwrap().remove("projectId");
        assert!(put_body(missing.as_object().unwrap()).is_err());
    }

    #[test]
    fn routes_match_the_route_pattern() {
        assert!(route_ok("ollama:qwen3:4b"));
        assert!(route_ok("openai:gpt-4.1/x"));
        assert!(!route_ok("OpenAI:gpt"));
        assert!(!route_ok("ollama:"));
        assert!(!route_ok("nocolon"));
    }
}
