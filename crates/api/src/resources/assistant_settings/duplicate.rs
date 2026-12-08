use super::*;
use crate::http::Entity;
use crate::idempotency::PostKey;
use crate::resources::change::Change;
use axum::response::IntoResponse;
use sqlx::Row;

const AGENT: &str = concat!(
    include_str!("../runtime_config/agents.sql"),
    " WHERE id=$1::text::uuid"
);

/// `AssistantDuplicate` (strict): the reviewed source revision, a fresh slug and a name.
fn params(obj: &Map<String, Value>) -> Result<Value, Problem> {
    let mut errors = Vec::new();
    let source = input::positive_integer(obj.get("sourceRevision"), "sourceRevision", &mut errors);
    let settings = input::integer_at_least(
        obj.get("sourceSettingsRevision"),
        "sourceSettingsRevision",
        0,
        "Too small: expected number to be >=0",
        &mut errors,
    );
    let slug = match obj.get("slug").and_then(Value::as_str) {
        Some(s) => {
            input::check_slug(s, &mut errors);
            Some(s.to_owned())
        }
        None => {
            errors.push(issue(
                "slug",
                &format!(
                    "Invalid input: expected string, received {}",
                    type_name(obj.get("slug"))
                ),
            ));
            None
        }
    };
    let name = input::text(obj.get("name"), "name", 1, 200, &mut errors).map(str::to_owned);
    input::check_keys(
        obj,
        &["sourceRevision", "sourceSettingsRevision", "slug", "name"],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(json!({"sourceRevision":source,"sourceSettingsRevision":settings,"slug":slug,"name":name}))
}

fn idempotency_key(headers: &axum::http::HeaderMap) -> Result<(), Problem> {
    let key = headers
        .get("idempotency-key")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if (8..=128).contains(&key.len())
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
    {
        Ok(())
    } else {
        Err(Problem::InvalidInput(
            "Idempotency-Key is required: 8-128 characters of [A-Za-z0-9._:-].",
            json!([{"path":"Idempotency-Key","message":"required"}]),
        ))
    }
}

/// `POST /v1/agents/{agent_id}/duplicates` (agent.manage, Idempotency-Key required). Copies the
/// reviewed identity, instructions, routes and presentation into a new, paused employee with no
/// tools, pool, design role, relationships or any grant, and records its lineage edge.
pub(super) async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(agent): Path<String>,
    req: Request,
) -> Response {
    duplicate(&app, &id, &agent, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

struct Source {
    company: String,
    name: String,
    role_title: String,
    instructions: String,
    instructions_digest: String,
    model_routes: Vec<String>,
    status: String,
    version: i32,
    blueprint_version_id: Option<String>,
    blueprint_key: Option<String>,
}

async fn duplicate(
    app: &App,
    id: &RequestId,
    agent: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "agent.manage").await?;
    let source_id = uuid_param("agentId", agent)?;
    idempotency_key(req.headers())?;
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
    let company: String =
        sqlx::query_scalar("SELECT company_id::text FROM agents WHERE id=$1::text::uuid")
            .bind(&source_id)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .ok_or(Problem::Missing)?;
    lock_order(&mut ctx.tx, &company).await?;
    let row = sqlx::query(
        "SELECT company_id::text AS company,name,role_title,instructions,instructions_digest,model_routes,
                status,version,blueprint_version_id::text AS blueprint_version_id,blueprint_key
           FROM agents WHERE id=$1::text::uuid FOR UPDATE",
    )
    .bind(&source_id)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    let src = Source {
        company: row.try_get("company")?,
        name: row.try_get("name")?,
        role_title: row.try_get("role_title")?,
        instructions: row.try_get("instructions")?,
        instructions_digest: row.try_get("instructions_digest")?,
        model_routes: row.try_get("model_routes")?,
        status: row.try_get("status")?,
        version: row.try_get("version")?,
        blueprint_version_id: row.try_get("blueprint_version_id")?,
        blueprint_key: row.try_get("blueprint_key")?,
    };
    let settings: Option<(i32, String, Option<String>, Vec<String>)> = sqlx::query_as(
        "SELECT revision,avatar,emoji,suggestions FROM assistant_settings
          WHERE company_id=$1::text::uuid AND agent_id=$2::text::uuid FOR UPDATE",
    )
    .bind(&src.company)
    .bind(&source_id)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    if src.status == "retired" {
        return Err(Problem::LifecycleConflict(format!(
            "{} is retired; a retired employee cannot be duplicated.",
            src.name
        )));
    }
    let settings_revision = settings.as_ref().map_or(0, |s| s.0);
    if Some(i64::from(src.version)) != body["sourceRevision"].as_i64()
        || Some(i64::from(settings_revision)) != body["sourceSettingsRevision"].as_i64()
    {
        return Err(stale(format!(
            "{} changed since you reviewed it (now employee version {}, settings revision {settings_revision}). Nothing was duplicated. Review the current version, then duplicate again.",
            src.name, src.version
        )));
    }
    let slug = body["slug"].as_str().ok_or(Problem::Internal)?;
    let name = body["name"].as_str().ok_or(Problem::Internal)?;
    let new_id: String = sqlx::query_scalar(
        "INSERT INTO agents (tenant_id,company_id,slug,name,role_title,instructions,instructions_digest,
                             allowed_tools,model_routes,status,design_role,created_by)
         VALUES ($1::text::uuid,$2::text::uuid,$3,$4,$5,$6,$7,'{}',$8,'paused','none',$9::text::uuid)
         RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(&company)
    .bind(slug)
    .bind(name)
    .bind(&src.role_title)
    .bind(&src.instructions)
    .bind(&src.instructions_digest)
    .bind(&src.model_routes)
    .bind(&ctx.user)
    .fetch_one(&mut *ctx.tx)
    .await
    .map_err(|e| {
        if e.as_database_error()
            .is_some_and(|d| d.is_unique_violation())
        {
            Problem::CodedConflict(
                "conflict",
                format!("An employee with the slug \"{slug}\" already exists in this company. Nothing was duplicated. Choose another slug."),
                Some(json!([{"path":"slug","message":"already taken in this company"}])),
            )
        } else {
            e.into()
        }
    })?;
    let (avatar, emoji, suggestions) = settings
        .map(|s| (s.1, s.2, s.3))
        .unwrap_or_else(|| ("initials".into(), None, vec![]));
    sqlx::query(
        "INSERT INTO assistant_settings (tenant_id,company_id,agent_id,avatar,emoji,suggestions,position,updated_by)
         SELECT $1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6,
                coalesce((SELECT max(position)+1 FROM assistant_settings WHERE company_id=$2::text::uuid),0),
                $7::text::uuid",
    )
    .bind(&ctx.tenant)
    .bind(&company)
    .bind(&new_id)
    .bind(&avatar)
    .bind(&emoji)
    .bind(&suggestions)
    .bind(&ctx.user)
    .execute(&mut *ctx.tx)
    .await?;
    sqlx::query(
        "INSERT INTO assistant_lineage (tenant_id,company_id,agent_id,source_agent_id,source_agent_version,
            source_settings_revision,source_instructions_digest,source_blueprint_version_id,source_blueprint_key,duplicated_by)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6,$7,$8::text::uuid,$9,$10::text::uuid)",
    )
    .bind(&ctx.tenant)
    .bind(&company)
    .bind(&new_id)
    .bind(&source_id)
    .bind(src.version)
    .bind(settings_revision)
    .bind(&src.instructions_digest)
    .bind(&src.blueprint_version_id)
    .bind(&src.blueprint_key)
    .bind(&ctx.user)
    .execute(&mut *ctx.tx)
    .await?;
    let order = bump_order(&mut ctx.tx, &ctx.tenant, &company, &ctx.user).await?;
    let raw: String = sqlx::query_scalar(AGENT)
        .bind(&new_id)
        .fetch_one(&mut *ctx.tx)
        .await?;
    let agent_dto = parse(&raw)?;
    let settings_dto = one(&mut ctx.tx, &company, &new_id).await?;
    let change = Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &new_id,
        kind: "agent",
        version: 1,
    };
    change
        .record(
            &mut ctx.tx,
            "agent.created",
            "AgentCreated",
            json!({"slug":slug,"allowedTools":[],"modelRoutes":src.model_routes,"companyId":company,
                   "duplicateOf":source_id}),
            json!({"agentId":new_id,"companyId":company}),
        )
        .await?;
    change
        .record(
            &mut ctx.tx,
            "assistant.duplicated",
            "AssistantDuplicated",
            json!({"companyId":company,"sourceAgentId":source_id,"sourceAgentVersion":src.version,
                   "sourceSettingsRevision":settings_revision,
                   "sourceInstructionsDigest":src.instructions_digest,"orderRevision":order}),
            json!({"agentId":new_id,"companyId":company,"sourceAgentId":source_id}),
        )
        .await?;
    let response = json!({"agent":agent_dto,"settings":settings_dto,"orderRevision":order});
    idem.store_status(&mut ctx.tx, StatusCode::CREATED, &response)
        .await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(response)).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_body_names_a_reviewed_revision_and_a_fresh_slug() {
        let ok = json!({"sourceRevision":3,"sourceSettingsRevision":0,"slug":"ada-copy","name":"Ada (copy)"});
        assert!(params(ok.as_object().unwrap()).is_ok());
        for (field, value) in [
            ("sourceRevision", json!(0)),
            ("sourceRevision", json!("3")),
            ("sourceSettingsRevision", json!(-1)),
            ("slug", json!("Ada Copy")),
            ("slug", json!(null)),
            ("name", json!("")),
            ("allowedTools", json!(["run_tests"])),
        ] {
            let mut bad = ok.clone();
            bad[field] = value;
            assert!(params(bad.as_object().unwrap()).is_err(), "{field}");
        }
    }

    #[test]
    fn the_idempotency_key_is_required() {
        let mut h = axum::http::HeaderMap::new();
        assert!(idempotency_key(&h).is_err());
        h.insert("idempotency-key", "short".parse().unwrap());
        assert!(idempotency_key(&h).is_err());
        h.insert("idempotency-key", "dup-0001-abcdef".parse().unwrap());
        assert!(idempotency_key(&h).is_ok());
    }
}
