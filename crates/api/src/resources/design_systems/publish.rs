use super::{
    App, Change, Entity, Extension, Path, PostKey, Problem, Request, RequestId, Response, State,
    StatusCode, Value, input, integration_input, issue, json, parse_json, scope, uuid_param,
};
use crate::tenants::type_name;
use axum::response::IntoResponse;
use serde_json::Map;
use std::collections::HashSet;

fn semver(version: &str) -> bool {
    let pieces: Vec<_> = version.split('.').collect();
    pieces.len() == 3
        && pieces.iter().all(|s| {
            (1..=6).contains(&s.len())
                && s.bytes().all(|c| c.is_ascii_digit())
                && (s.len() == 1 || !s.starts_with('0'))
        })
}

fn components(value: Option<&Value>, errors: &mut Vec<Value>) -> Value {
    let Some(value) = value else { return json!([]) };
    let Some(items) = value.as_array() else {
        errors.push(issue(
            "components",
            &format!(
                "Invalid input: expected array, received {}",
                type_name(Some(value))
            ),
        ));
        return Value::Null;
    };
    let mut names = HashSet::new();
    let mut duplicate = false;
    let mut aborted = false;
    for (i, v) in items.iter().enumerate() {
        let prefix = format!("components.{i}");
        let Some(obj) = v.as_object() else {
            errors.push(issue(
                &prefix,
                &format!(
                    "Invalid input: expected object, received {}",
                    type_name(Some(v))
                ),
            ));
            aborted = true;
            continue;
        };
        for field in ["name", "html", "css"] {
            let path = format!("{prefix}.{field}");
            let Some(s) = integration_input::string(&path, obj.get(field), errors) else {
                aborted = true;
                continue;
            };
            if field == "name" {
                if !(1..=80).contains(&s.len())
                    || !s.as_bytes()[0].is_ascii_alphabetic()
                    || !s
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || b" _-".contains(&c))
                {
                    errors.push(issue(
                        &path,
                        "Invalid string: must match pattern /^[A-Za-z][A-Za-z0-9 _-]{0,79}$/",
                    ));
                }
                duplicate |= !names.insert(s);
            } else if field == "html" && s.is_empty() {
                errors.push(issue(
                    &path,
                    "Too small: expected string to have >=1 characters",
                ));
            } else if s.chars().count() > 20_000 {
                errors.push(issue(
                    &path,
                    "Too big: expected string to have <=20000 characters",
                ));
            }
        }
        let mut extras = Vec::new();
        input::check_keys(obj, &["name", "html", "css"], &mut extras);
        for mut e in extras {
            aborted = true;
            e["path"] = json!(prefix);
            errors.push(e);
        }
    }
    if items.len() > 50 {
        errors.push(issue(
            "components",
            "Too big: expected array to have <=50 items",
        ));
    }
    if !aborted && duplicate {
        errors.push(issue("components", "component names must be unique"));
    }
    value.clone()
}

fn fields(req: &Request) -> Result<Value, Problem> {
    let obj = input::object(req)?;
    let mut errors = Vec::new();
    let version = integration_input::string("version", obj.get("version"), &mut errors);
    if version.is_some_and(|s| !semver(s)) {
        errors.push(issue("version", "must be MAJOR.MINOR.PATCH"));
    }
    let tokens = match obj.get("tokens").and_then(Value::as_object) {
        Some(tree) => {
            // Zod records omit __proto__ at their own boundary.
            let tree = Value::Object(
                tree.iter()
                    .filter(|(key, _)| key.as_str() != "__proto__")
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect::<Map<_, _>>(),
            );
            for (path, message) in aicos_api_core::design_tokens::flatten(&tree).errors {
                errors.push(issue("tokens", &format!("{path}: {message}")));
            }
            tree
        }
        None => {
            errors.push(issue(
                "tokens",
                &format!(
                    "Invalid input: expected record, received {}",
                    type_name(obj.get("tokens"))
                ),
            ));
            Value::Null
        }
    };
    let items = components(obj.get("components"), &mut errors);
    input::check_keys(obj, &["version", "tokens", "components"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(json!({"version":version,"tokens":tokens,"components":items}))
}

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

async fn publish(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "design.write").await?;
    let system = uuid_param("designSystemId", key)?;
    let data = fields(&req)?;
    let idem = PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        req.uri().path(),
        &data,
    )?;
    if let Some((status, body)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return Ok((status, Entity(body)).into_response());
    }
    let company: String =
        sqlx::query_scalar("SELECT company_id::text FROM design_systems WHERE id=$1::text::uuid")
            .bind(&system)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .ok_or(Problem::Missing)?;
    let version = data["version"].as_str().ok_or(Problem::Internal)?;
    let content = json!({"tokens":data["tokens"],"components":data["components"]});
    let canonical = aicos_js_json::stringify::canonical(&content);
    let digest = format!(
        "sha256:{}",
        hex::encode(ring::digest::digest(
            &ring::digest::SHA256,
            canonical.as_bytes()
        ))
    );
    let version_id:String=sqlx::query_scalar("INSERT INTO design_system_versions
        (tenant_id,company_id,design_system_id,semver,tokens,components,digest,published_by)
        VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5::text::jsonb,$6::text::jsonb,$7,$8::text::uuid)
        RETURNING id::text")
        .bind(&ctx.tenant).bind(company).bind(&system).bind(version)
        .bind(aicos_js_json::stringify::ordinary(&data["tokens"])).bind(data["components"].to_string())
        .bind(&digest).bind(&ctx.user).fetch_one(&mut *ctx.tx).await.map_err(|e|{
            if e.as_database_error().is_some_and(|d|d.is_unique_violation()){
                Problem::LifecycleConflict(format!("Version {version} of this design system is already published. Versions are immutable; publish a new one."))
            }else{e.into()}
        })?;
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &system,
        kind: "design_system",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "design_system_version.published",
        "DesignSystemVersionPublished",
        json!({"versionId":version_id,"version":version,"digest":digest}),
        json!({"id":version_id,"designSystemId":system,"version":version,"digest":digest}),
    )
    .await?;
    let row: String = sqlx::query_scalar(concat!(
        include_str!("versions.sql"),
        " AND v.id=$2::text::uuid"
    ))
    .bind(&system)
    .bind(version_id)
    .fetch_one(&mut *ctx.tx)
    .await?;
    let body = parse_json(row)?;
    idem.store(&mut ctx.tx, &body).await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(body)).into_response())
}
