use super::{columns, connection};
use crate::{
    App,
    http::{Problem, RequestId},
    idempotency::PostKey,
    resources::{
        change::Change,
        ensure_company, input,
        integration_input::{http_url, secret_ref, string},
        scope,
        secrets::assert_references,
        uuid_param, write,
    },
    tenants::{issue, type_name},
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::StatusCode,
    response::Response,
};
use serde_json::{Map, Value, json};
use sqlx::Row;

fn config_issues(provider: &str, cfg: &Map<String, Value>, errors: &mut Vec<Value>) {
    let fields: &[&str] = match provider {
        "http" => &["baseUrl", "allowedPaths"],
        "mcp" => &["endpointUrl"],
        _ => &[],
    };
    if let Some(field) = fields.first() {
        http_url(&format!("config.{field}"), cfg.get(*field), errors);
    }
    if provider == "http" {
        let paths = cfg.get("allowedPaths");
        if let Some(list) = paths.and_then(Value::as_array) {
            for (i, p) in list.iter().enumerate() {
                let at = format!("config.allowedPaths.{i}");
                if let Some(s) = string(&at, Some(p), errors)
                    && !(s.starts_with('/')
                        && s.len() <= 200
                        && s.bytes().all(|b| {
                            b.is_ascii_alphanumeric() || b"._~!$&'()+,=:@%/*-".contains(&b)
                        }))
                {
                    errors.push(issue(
                        &at,
                        "must be an absolute path glob like /v1/orders/*",
                    ));
                }
            }
            if list.is_empty() {
                errors.push(issue(
                    "config.allowedPaths",
                    "Too small: expected array to have >=1 items",
                ));
            }
            if list.len() > 50 {
                errors.push(issue(
                    "config.allowedPaths",
                    "Too big: expected array to have <=50 items",
                ));
            }
        } else {
            errors.push(issue(
                "config.allowedPaths",
                &format!(
                    "Invalid input: expected array, received {}",
                    type_name(paths)
                ),
            ));
        }
    }
    let before = errors.len();
    input::check_keys(cfg, fields, errors);
    for e in &mut errors[before..] {
        e["path"] = json!("config");
    }
}

fn parse(req: &Request) -> Result<Value, Problem> {
    let obj = input::object(req)?;
    let mut errors = vec![];
    let provider = obj.get("provider").map_or(Some("github"), Value::as_str);
    let valid_provider = matches!(provider, Some("github" | "http" | "mcp" | "postgres"));
    if !valid_provider {
        errors.push(issue(
            "provider",
            r#"Invalid option: expected one of "github"|"http"|"mcp"|"postgres""#,
        ));
    }
    let display = input::text(obj.get("displayName"), "displayName", 1, 200, &mut errors);
    let alias = obj
        .get("alias")
        .and_then(|v| string("alias", Some(v), &mut errors));
    if let Some(s) = alias
        && !((2..=31).contains(&s.len())
            && s.as_bytes()[0].is_ascii_lowercase()
            && s.bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-'))
    {
        errors.push(issue(
            "alias",
            "must be 2-31 chars: lowercase letters, digits, hyphen; starting with a letter",
        ));
    }
    let credential = obj
        .get("credentialRef")
        .and_then(|v| secret_ref("credentialRef", Some(v), &mut errors));
    let webhook = obj
        .get("webhookSecretRef")
        .filter(|v| !v.is_null())
        .and_then(|v| secret_ref("webhookSecretRef", Some(v), &mut errors));
    let empty = Map::new();
    let config = obj.get("config").map_or(Some(&empty), Value::as_object);
    if config.is_none() {
        errors.push(issue(
            "config",
            &format!(
                "Invalid input: expected record, received {}",
                type_name(obj.get("config"))
            ),
        ));
    }
    let private = obj
        .get("allowPrivateNetwork")
        .map_or(Some(false), Value::as_bool);
    if private.is_none() {
        errors.push(issue(
            "allowPrivateNetwork",
            &format!(
                "Invalid input: expected boolean, received {}",
                type_name(obj.get("allowPrivateNetwork"))
            ),
        ));
    }
    input::check_keys(
        obj,
        &[
            "provider",
            "displayName",
            "alias",
            "credentialRef",
            "webhookSecretRef",
            "config",
            "allowPrivateNetwork",
        ],
        &mut errors,
    );
    // Zod runs the provider-specific refinements only when the base fields have their required types.
    let typed = valid_provider
        && display.is_some()
        && config.is_some()
        && private.is_some()
        && obj.get("alias").is_none_or(Value::is_string)
        && obj.get("credentialRef").is_none_or(Value::is_string)
        && obj
            .get("webhookSecretRef")
            .is_none_or(|v| v.is_string() || v.is_null());
    if typed {
        let kind = provider.ok_or(Problem::Internal)?;
        config_issues(kind, config.ok_or(Problem::Internal)?, &mut errors);
        if kind != "github" && alias.is_none_or(str::is_empty) {
            errors.push(issue("alias", &format!("required for {kind}")));
        }
        if matches!(kind, "github" | "postgres") && credential.is_none_or(str::is_empty) {
            errors.push(issue("credentialRef", &format!("required for {kind}")));
        }
        if kind != "github" && webhook.is_some_and(|s| !s.is_empty()) {
            errors.push(issue("webhookSecretRef", "only for github"));
        }
        if kind == "github" && private == Some(true) {
            errors.push(issue("allowPrivateNetwork", "not for github"));
        }
    }
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let mut result = json!({"provider":provider,"displayName":display,"webhookSecretRef":webhook,"config":config,"allowPrivateNetwork":private});
    if let Some(alias) = alias {
        result["alias"] = json!(alias);
    }
    if let Some(credential) = credential {
        result["credentialRef"] = json!(credential);
    }
    Ok(result)
}

pub(super) async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    insert(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
async fn insert(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "integration.manage").await?;
    let company = uuid_param("companyId", key)?;
    let data = parse(&req)?;
    let idem = PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        req.uri().path(),
        &data,
    )?;
    if let Some((status, body)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return write::response(status, body);
    }
    ensure_company(&mut ctx.tx, &company).await?;
    let credential = data["credentialRef"].as_str();
    let webhook = data["webhookSecretRef"].as_str();
    assert_references(
        app,
        &mut ctx.tx,
        &ctx.tenant,
        &company,
        &[("credentialRef", credential), ("webhookSecretRef", webhook)],
    )
    .await?;
    let private = data["allowPrivateNetwork"]
        .as_bool()
        .ok_or(Problem::Internal)?;
    if private {
        if ctx.role != "owner" {
            return Err(Problem::ForbiddenDetail(
                "Only an owner can allow a connection to reach private networks.",
            ));
        }
        if !app.loopback_integrations {
            return Err(Problem::ResourceConflict(
                "Private and loopback integration targets are disabled on this deployment (ALLOW_LOOPBACK_INTEGRATION_TARGETS).",
            ));
        }
    }
    let provider = data["provider"].as_str().ok_or(Problem::Internal)?;
    let config = &data["config"];
    let target = match provider {
        "http" => config["baseUrl"].as_str(),
        "mcp" => config["endpointUrl"].as_str(),
        _ => None,
    };
    if target.is_some_and(|t| !t.starts_with("https://")) && !private {
        return Err(Problem::InvalidInput(
            "Use https, or allow a private network target.",
            json!([issue(
                "config",
                "must be https unless allowPrivateNetwork is set"
            )]),
        ));
    }
    let alias = data["alias"].as_str();
    let row=sqlx::query(concat!("INSERT INTO connections(tenant_id,company_id,provider,display_name,alias,credential_ref,webhook_secret_ref,config,allow_private_network,created_by)
      VALUES($1::text::uuid,$2::text::uuid,$3,$4,$5,$6,$7,$8::text::jsonb,$9,$10::text::uuid) RETURNING ",columns!()))
      .bind(&ctx.tenant).bind(&company).bind(provider).bind(data["displayName"].as_str()).bind(alias).bind(credential).bind(webhook).bind(config.to_string()).bind(private).bind(&ctx.user)
      .fetch_one(&mut *ctx.tx).await.map_err(|e|if e.as_database_error().is_some_and(|db|db.is_unique_violation()){
        Problem::LifecycleConflict(format!("This company already has a connection named {}.",alias.unwrap_or("undefined")))
      }else{e.into()})?;
    let key = row.try_get::<&str, _>("id")?;
    let metadata = json!({"provider":provider,"alias":alias,"credentialRef":credential,"allowPrivateNetwork":private});
    let mut payload = metadata.clone();
    payload["id"] = json!(key);
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key,
        kind: "connection",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "connection.created",
        "ConnectionCreated",
        metadata,
        payload,
    )
    .await?;
    let body = connection(&row)?;
    idem.store(&mut ctx.tx, &body).await?;
    ctx.tx.commit().await?;
    write::response(StatusCode::CREATED, body)
}
