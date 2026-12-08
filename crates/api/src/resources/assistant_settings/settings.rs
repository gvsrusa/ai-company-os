use super::*;
use crate::http::Entity;
use crate::resources::{change::Change, runtime_config, write};
use axum::response::IntoResponse;
use std::collections::BTreeSet;

/// `GET /v1/agents/{agent_id}/assistant-settings`: any company reader.
pub(super) async fn show(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(agent): Path<String>,
    headers: axum::http::HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "run.read").await?;
        let agent = uuid_param("agentId", &agent)?;
        let company = company_of(&mut ctx.tx, &agent).await?;
        let body = one(&mut ctx.tx, &company, &agent).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(versioned(body))
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// `GET /v1/companies/{company_id}/assistant-settings`: the installed assistants in picker order.
pub(super) async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    headers: axum::http::HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "run.read").await?;
        let company = uuid_param("companyId", &company)?;
        ensure_company(&mut ctx.tx, &company).await?;
        let body = list_body(&mut ctx.tx, &company).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(body).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

fn versioned(body: Value) -> Response {
    (
        [(
            axum::http::header::ETAG,
            format!("\"{}\"", body["revision"]),
        )],
        Entity(body),
    )
        .into_response()
}

async fn company_of(tx: &mut Tx, agent: &str) -> Result<String, Problem> {
    sqlx::query_scalar("SELECT company_id::text FROM agents WHERE id=$1::text::uuid")
        .bind(agent)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)
}

/// `AssistantSettingsUpdate` (strict; at least one field).
fn patch_body(obj: &Map<String, Value>) -> Result<Value, Problem> {
    let mut errors = Vec::new();
    let mut out = json!({});
    if let Some(v) = obj.get("avatar") {
        input::choice("avatar", Some(v), &AVATARS, &mut errors);
        out["avatar"] = v.clone();
    }
    match obj.get("emoji") {
        None => {}
        Some(Value::Null) => out["emoji"] = Value::Null,
        Some(Value::String(s)) if valid_emoji(s) => out["emoji"] = json!(s),
        Some(_) => errors.push(issue(
            "emoji",
            "One emoji (no letters, digits or spaces), or null",
        )),
    }
    if obj.contains_key("suggestions") {
        out["suggestions"] = json!(suggestions(obj.get("suggestions"), &mut errors));
    }
    match obj.get("enabled") {
        None => {}
        Some(Value::Bool(b)) => out["enabled"] = json!(b),
        other => errors.push(issue(
            "enabled",
            &format!(
                "Invalid input: expected boolean, received {}",
                type_name(other)
            ),
        )),
    }
    input::check_keys(
        obj,
        &["avatar", "emoji", "suggestions", "enabled"],
        &mut errors,
    );
    if errors.is_empty() && obj.is_empty() {
        errors.push(issue("(body)", "at least one field is required"));
    }
    if errors.is_empty() {
        Ok(out)
    } else {
        Err(input::invalid(errors))
    }
}

/// `PATCH /v1/agents/{agent_id}/assistant-settings` (agent.manage, If-Match: settings revision,
/// `"0"` before the first save). `enabled` sets the employee active or paused in the same
/// transaction; re-enabling needs one of its routes allowed by the current policy.
pub(super) async fn update(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(agent): Path<String>,
    req: Request,
) -> Response {
    patch(&app, &id, &agent, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn patch(app: &App, id: &RequestId, agent: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "agent.manage").await?;
    let agent = uuid_param("agentId", agent)?;
    let expected = write::expected_or_zero(req.headers())?;
    let body = patch_body(input::object(&req)?)?;
    let (company, name, status, routes): (String, String, String, Vec<String>) = sqlx::query_as(
        "SELECT company_id::text,name,status,model_routes FROM agents WHERE id=$1::text::uuid FOR UPDATE",
    )
    .bind(&agent)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    let current: Option<i32> = sqlx::query_scalar(
        "SELECT revision FROM assistant_settings WHERE company_id=$1::text::uuid AND agent_id=$2::text::uuid FOR UPDATE",
    )
    .bind(&company)
    .bind(&agent)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    let revision = current.unwrap_or(0);
    if i64::from(revision) != expected {
        return Err(Problem::PreconditionFailed(
            "These assistant settings changed since you loaded them. Reload and retry.",
            Some(revision),
        ));
    }
    if status == "retired" {
        return Err(Problem::LifecycleConflict(format!(
            "{name} is retired; a retired employee's settings cannot be changed."
        )));
    }
    let mut changed = Vec::new();
    if let Some(enabled) = body["enabled"].as_bool() {
        let next = if enabled { "active" } else { "paused" };
        if next != status {
            if enabled {
                let policy = runtime_config::policy(&mut ctx.tx, &company).await?;
                let allowed = strings(&policy["allowedModelRoutes"]);
                if !routes.iter().any(|r| allowed.contains(r)) {
                    return Err(Problem::ConflictFields(
                        format!(
                            "{name} cannot be shown in pickers: none of its model routes ({}) is allowed by this company's execution policy. Allow one of them, or give {name} an allowed route, then enable it.",
                            routes.join(", ")
                        ),
                        json!([issue(
                            "enabled",
                            "no route of this employee is allowed by the policy"
                        )]),
                    ));
                }
            }
            sqlx::query("UPDATE agents SET status=$2 WHERE id=$1::text::uuid")
                .bind(&agent)
                .bind(next)
                .execute(&mut *ctx.tx)
                .await?;
            changed.push("status");
        }
    }
    let presentation = ["avatar", "emoji", "suggestions"]
        .into_iter()
        .filter(|k| body.get(*k).is_some())
        .collect::<Vec<_>>();
    changed.extend(presentation.iter().copied());
    // Write the settings row (creating it unplaced) whenever anything was asked, so the
    // revision always advances on a successful PATCH.
    let suggestions: Option<Vec<String>> = body
        .get("suggestions")
        .map(|v| strings(v).into_iter().collect());
    sqlx::query(
        "INSERT INTO assistant_settings (tenant_id,company_id,agent_id,avatar,emoji,suggestions,revision,updated_by)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,coalesce($4,'initials'),
                 CASE WHEN $5 THEN $6 ELSE NULL END,coalesce($7,'{}'::text[]),1,$8::text::uuid)
         ON CONFLICT (tenant_id,company_id,agent_id) DO UPDATE SET
           avatar=coalesce($4,assistant_settings.avatar),
           emoji=CASE WHEN $5 THEN $6 ELSE assistant_settings.emoji END,
           suggestions=coalesce($7,assistant_settings.suggestions),
           revision=assistant_settings.revision+1,updated_by=$8::text::uuid,updated_at=now()",
    )
    .bind(&ctx.tenant)
    .bind(&company)
    .bind(&agent)
    .bind(body["avatar"].as_str())
    .bind(body.get("emoji").is_some())
    .bind(body["emoji"].as_str())
    .bind(suggestions)
    .bind(&ctx.user)
    .execute(&mut *ctx.tx)
    .await?;
    let dto = one(&mut ctx.tx, &company, &agent).await?;
    // ADR-0240: a request naming a reviewed proposal must write exactly its change.
    crate::resources::assistant_proposals::applied_settings(
        &mut ctx.tx,
        req.headers(),
        &ctx.user,
        &company,
        &agent,
        revision,
        &body,
        &dto["revision"],
    )
    .await?;
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &agent,
        kind: "agent",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "assistant.settings_updated",
        "AssistantSettingsUpdated",
        json!({"companyId":company,"changed":changed,"fromRevision":revision,
               "toRevision":dto["revision"],"status":dto["status"]}),
        json!({"companyId":company,"agentId":agent,"revision":dto["revision"]}),
    )
    .await?;
    ctx.tx.commit().await?;
    Ok(versioned(dto))
}

pub(super) fn strings(v: &Value) -> Vec<String> {
    v.as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect()
}

/// `AssistantOrderUpdate` (strict).
fn order_body(obj: &Map<String, Value>) -> Result<(i64, Vec<String>), Problem> {
    let mut errors = Vec::new();
    let revision = input::integer_at_least(
        obj.get("revision"),
        "revision",
        0,
        "Too small: expected number to be >=0",
        &mut errors,
    );
    let mut ids = Vec::new();
    match obj.get("agentIds").and_then(Value::as_array) {
        Some(items) if !items.is_empty() && items.len() <= 500 => {
            for (i, item) in items.iter().enumerate() {
                match item.as_str() {
                    Some(s) if crate::resources::valid_dto_uuid(s) => {
                        ids.push(s.to_ascii_lowercase())
                    }
                    _ => errors.push(issue(&format!("agentIds.{i}"), "Invalid UUID")),
                }
            }
            if ids.iter().collect::<BTreeSet<_>>().len() != ids.len() {
                errors.push(issue("agentIds", "each employee appears once"));
            }
        }
        Some(_) => errors.push(issue("agentIds", "1 to 500 employees")),
        None => errors.push(issue(
            "agentIds",
            &format!(
                "Invalid input: expected array, received {}",
                type_name(obj.get("agentIds"))
            ),
        )),
    }
    input::check_keys(obj, &["revision", "agentIds"], &mut errors);
    if errors.is_empty() {
        Ok((revision.unwrap_or(0), ids))
    } else {
        Err(input::invalid(errors))
    }
}

/// `PUT /v1/companies/{company_id}/assistant-order` (agent.manage): the complete order of the
/// company's non-retired employees against the order revision it was made from.
pub(super) async fn reorder(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    req: Request,
) -> Response {
    put_order(&app, &id, &company, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn put_order(
    app: &App,
    id: &RequestId,
    company: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "agent.manage").await?;
    let company = uuid_param("companyId", company)?;
    let (expected, ids) = order_body(input::object(&req)?)?;
    ensure_company(&mut ctx.tx, &company).await?;
    let revision = lock_order(&mut ctx.tx, &company).await?;
    if i64::from(revision) != expected {
        return Err(stale(format!(
            "The order changed since you loaded it (now revision {revision}). Nothing moved. Reload, check the order, then move again."
        )));
    }
    let present: Vec<String> = sqlx::query_scalar(
        "SELECT id::text FROM agents WHERE company_id=$1::text::uuid AND status<>'retired'",
    )
    .bind(&company)
    .fetch_all(&mut *ctx.tx)
    .await?;
    let present: BTreeSet<_> = present.into_iter().collect();
    let asked: BTreeSet<_> = ids.iter().cloned().collect();
    if present != asked {
        return Err(stale(
            "The employees of this company changed since you loaded the order. Nothing moved. Reload, check the order, then move again.".into(),
        ));
    }
    // Unplace employees outside the order (retired ones), then place every listed employee.
    sqlx::query(
        "UPDATE assistant_settings SET position=NULL,updated_by=$3::text::uuid,updated_at=now()
          WHERE company_id=$1::text::uuid AND position IS NOT NULL AND NOT (agent_id::text = ANY($2))",
    )
    .bind(&company)
    .bind(&ids)
    .bind(&ctx.user)
    .execute(&mut *ctx.tx)
    .await?;
    sqlx::query(
        "INSERT INTO assistant_settings (tenant_id,company_id,agent_id,position,updated_by)
         SELECT $1::text::uuid,$2::text::uuid,x.id::uuid,(x.n-1)::int,$4::text::uuid
           FROM unnest($3::text[]) WITH ORDINALITY AS x(id,n)
         ON CONFLICT (tenant_id,company_id,agent_id) DO UPDATE
           SET position=EXCLUDED.position,updated_by=EXCLUDED.updated_by,updated_at=now()",
    )
    .bind(&ctx.tenant)
    .bind(&company)
    .bind(&ids)
    .bind(&ctx.user)
    .execute(&mut *ctx.tx)
    .await?;
    let next = bump_order(&mut ctx.tx, &ctx.tenant, &company, &ctx.user).await?;
    let body = list_body(&mut ctx.tx, &company).await?;
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &company,
        kind: "company",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "assistant.order_changed",
        "AssistantOrderChanged",
        json!({"fromRevision":revision,"toRevision":next,"agentIds":ids}),
        json!({"companyId":company,"orderRevision":next}),
    )
    .await?;
    ctx.tx.commit().await?;
    Ok(Entity(body).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_patch_is_strict_and_not_empty() {
        let ok = patch_body(
            json!({"avatar":"spark","emoji":null,"suggestions":["Plan it"],"enabled":false})
                .as_object()
                .unwrap(),
        )
        .ok()
        .unwrap();
        assert_eq!(ok["emoji"], Value::Null);
        assert_eq!(ok["enabled"], json!(false));
        for bad in [
            json!({}),
            json!({"avatar":"photo"}),
            json!({"emoji":"A"}),
            json!({"enabled":"yes"}),
            json!({"status":"active"}),
            json!({"suggestions":["  x"]}),
        ] {
            assert!(patch_body(bad.as_object().unwrap()).is_err(), "{bad}");
        }
    }

    #[test]
    fn an_order_names_each_employee_once() {
        let a = "00000000-0000-4000-8000-000000000001";
        let b = "00000000-0000-4000-8000-000000000002";
        assert!(order_body(json!({"revision":0,"agentIds":[a,b]}).as_object().unwrap()).is_ok());
        for bad in [
            json!({"revision":-1,"agentIds":[a]}),
            json!({"revision":0,"agentIds":[]}),
            json!({"revision":0,"agentIds":[a,a]}),
            json!({"revision":0,"agentIds":["x"]}),
            json!({"agentIds":[a]}),
            json!({"revision":0,"agentIds":[a],"extra":1}),
        ] {
            assert!(order_body(bad.as_object().unwrap()).is_err(), "{bad}");
        }
    }
}
