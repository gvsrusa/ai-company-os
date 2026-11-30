use super::{decode, queries};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    idempotency::PostKey,
    resources::{
        change::Change,
        input::{check_keys, check_slug, invalid, object, text},
        scope, uuid_param, valid_dto_uuid,
    },
    tenants::{issue, type_name},
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use regex::Regex;
use serde_json::{Value, json};
use sqlx::Row;
use std::sync::LazyLock;

#[derive(Clone, Copy, PartialEq)]
pub enum Entry {
    Repository,
    Interface,
    Asset,
}
static GITHUB: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^https://github\.com/([A-Za-z0-9][A-Za-z0-9-]{0,38})/([A-Za-z0-9._-]{1,100}?)(?:\.git)?/?$").unwrap()
});
static LOCAL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^file:///[A-Za-z0-9._~/-]+$").unwrap());
static CHILD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^([A-Za-z0-9][A-Za-z0-9-]{0,38})/([A-Za-z0-9._-]{1,100})$").unwrap()
});
static SOURCE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^[A-Za-z0-9_@+=,~][A-Za-z0-9._@+=,~-]*(/[A-Za-z0-9_@+=,~][A-Za-z0-9._@+=,~-]*)*$")
        .unwrap()
});

fn option(v: &Value, choices: &[&str], field: &str, errors: &mut Vec<Value>) {
    if !v.as_str().is_some_and(|s| choices.contains(&s)) {
        let list = choices
            .iter()
            .map(|s| json!(s).to_string())
            .collect::<Vec<_>>()
            .join("|");
        errors.push(issue(
            field,
            &format!("Invalid option: expected one of {list}"),
        ));
    }
}
fn parse(req: &Request, entry: Entry) -> Result<Value, Problem> {
    let obj = object(req)?;
    let mut errors = vec![];
    if entry == Entry::Repository {
        let url = text(obj.get("url"), "url", 0, 500, &mut errors);
        if url.is_some_and(|s| !GITHUB.is_match(s) && !LOCAL.is_match(s)) {
            errors.push(issue(
                "url",
                "must be https://github.com/<owner>/<repository> or file:///<path>",
            ));
        }
        check_keys(obj, &["url"], &mut errors);
        return if errors.is_empty() {
            Ok(json!({"url":url}))
        } else {
            Err(invalid(errors))
        };
    }
    let slug = obj.get("slug").and_then(Value::as_str);
    if let Some(s) = slug {
        check_slug(s, &mut errors);
    } else {
        errors.push(issue(
            "slug",
            &format!(
                "Invalid input: expected string, received {}",
                type_name(obj.get("slug"))
            ),
        ));
    }
    let name = text(obj.get("name"), "name", 1, 200, &mut errors);
    let desc = if obj.contains_key("description") {
        text(obj.get("description"), "description", 0, 2000, &mut errors)
    } else {
        Some("")
    };
    let mut data = json!({"slug":slug,"name":name,"description":desc});
    if entry == Entry::Asset {
        data["schemaRef"] = match obj.get("schemaRef") {
            None | Some(Value::Null) => Value::Null,
            v => json!(text(v, "schemaRef", 0, 500, &mut errors)),
        };
    }
    let class = obj
        .get("classification")
        .cloned()
        .unwrap_or(json!("internal"));
    option(
        &class,
        &["public", "internal", "confidential", "restricted"],
        "classification",
        &mut errors,
    );
    data["classification"] = class;
    if entry == Entry::Asset {
        let methods = obj
            .get("supportedAccessMethods")
            .cloned()
            .unwrap_or(json!(["api"]));
        if let Some(list) = methods.as_array() {
            for (i, m) in list.iter().enumerate() {
                option(
                    m,
                    &["api", "event", "read_replica", "export"],
                    &format!("supportedAccessMethods.{i}"),
                    &mut errors,
                );
            }
            if list.is_empty() {
                errors.push(issue(
                    "supportedAccessMethods",
                    "Too small: expected array to have >=1 items",
                ));
            }
            if list.len() > 4 {
                errors.push(issue(
                    "supportedAccessMethods",
                    "Too big: expected array to have <=4 items",
                ));
            }
        } else {
            errors.push(issue(
                "supportedAccessMethods",
                &format!(
                    "Invalid input: expected array, received {}",
                    type_name(Some(&methods))
                ),
            ));
        }
        data["supportedAccessMethods"] = methods;
        check_keys(
            obj,
            &[
                "slug",
                "name",
                "description",
                "schemaRef",
                "classification",
                "supportedAccessMethods",
            ],
            &mut errors,
        );
    } else {
        let protocol = obj.get("protocol").cloned().unwrap_or(json!("openapi"));
        option(
            &protocol,
            &["openapi", "asyncapi", "json_schema_event"],
            "protocol",
            &mut errors,
        );
        data["protocol"] = protocol;
        check_keys(
            obj,
            &["slug", "name", "description", "classification", "protocol"],
            &mut errors,
        );
    }
    if errors.is_empty() {
        Ok(data)
    } else {
        Err(invalid(errors))
    }
}
struct Repository {
    provider: &'static str,
    owner: String,
    name: String,
    uri: String,
}
fn repository(url: &str, root: Option<&str>) -> Result<Repository, Problem> {
    if let Some(c) = GITHUB.captures(url) {
        return Ok(Repository {
            provider: "github",
            owner: c[1].to_owned(),
            name: c[2].to_owned(),
            uri: format!("https://github.com/{}/{}", &c[1], &c[2]),
        });
    }
    let root = root
        .ok_or_else(|| {
            Problem::InvalidInput(
                "Local git repositories are disabled on this deployment.",
                json!([issue("url", "file:// repositories are not allowed here")]),
            )
        })?
        .trim_end_matches('/');
    let invalid = || {
        Problem::InvalidInput(
            "Local repositories must be file://<LOCAL_GIT_ROOT>/<owner>/<name>.",
            json!([issue("url", "not a repository under the local git root")]),
        )
    };
    let url = url::Url::parse(url).map_err(|_| invalid())?;
    if root.is_empty() {
        return Err(invalid());
    }
    let rest = url
        .path()
        .strip_prefix(root)
        .and_then(|s| s.strip_prefix('/'))
        .ok_or_else(invalid)?
        .trim_end_matches('/');
    let rest = rest.strip_suffix(".git").unwrap_or(rest);
    let c = CHILD.captures(rest).ok_or_else(invalid)?;
    if &c[2] == "." || c[2].contains("..") {
        return Err(invalid());
    }
    Ok(Repository {
        provider: "local_git",
        owner: c[1].to_owned(),
        name: c[2].to_owned(),
        uri: format!("file://{root}/{rest}"),
    })
}
async fn insert(
    app: &App,
    entry: Entry,
    req: Request,
    id: &RequestId,
    parent: &str,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "catalog.write").await?;
    let parent = uuid_param("applicationId", parent)?;
    let data = parse(&req, entry)?;
    let idem = PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        req.uri().path(),
        &data,
    )?;
    let tx = &mut ctx.tx;
    if let Some((status, body)) = idem.replay(tx).await? {
        ctx.tx.commit().await?;
        return Ok((status, Entity(body)).into_response());
    }
    let company: String =
        sqlx::query_scalar("SELECT company_id::text FROM applications WHERE id=$1::text::uuid")
            .bind(&parent)
            .fetch_optional(&mut **tx)
            .await?
            .ok_or(Problem::Missing)?;
    let result = match entry {
        Entry::Repository => {
            let r = repository(
                data["url"].as_str().ok_or(Problem::Internal)?,
                app.local_git_root.as_deref(),
            )?;
            sqlx::query_scalar(queries::REGISTER)
                .bind(&ctx.tenant)
                .bind(&company)
                .bind(&parent)
                .bind(r.provider)
                .bind(r.owner)
                .bind(r.name)
                .bind(r.uri)
                .bind(&ctx.user)
                .fetch_one(&mut **tx)
                .await
        }
        Entry::Interface | Entry::Asset => {
            let q = if entry == Entry::Asset {
                queries::CREATE_ASSET
            } else {
                queries::CREATE_INTERFACE
            };
            sqlx::query_scalar(q)
                .bind(&ctx.tenant)
                .bind(&company)
                .bind(&parent)
                .bind(data.to_string())
                .fetch_one(&mut **tx)
                .await
        }
    };
    let raw: String = result.map_err(|e: sqlx::Error| match e.as_database_error() {
        Some(d) if d.is_unique_violation() => match entry {
            Entry::Repository => {
                Problem::ResourceConflict("This repository is already registered in the tenant.")
            }
            Entry::Interface => Problem::SlugTaken(
                "An interface with this URL name already exists for the application.",
            ),
            Entry::Asset => Problem::SlugTaken(
                "A data asset with this URL name already exists for the application.",
            ),
        },
        Some(d) if d.is_foreign_key_violation() => {
            Problem::MissingDetail("A referenced resource was not found in this company.")
        }
        _ => e.into(),
    })?;
    let doc = decode(&raw)?;
    let key = doc["id"].as_str().ok_or(Problem::Internal)?;
    let (kind, edge, action, event, meta, payload) = match entry {
        Entry::Repository => (
            "repository",
            "contains",
            "repository.registered",
            "RepositoryRegistered",
            json!({"sourceUri":doc["sourceUri"],"applicationId":parent}),
            json!({"repositoryId":key,"applicationId":parent}),
        ),
        Entry::Interface => (
            "interface",
            "produces",
            "interface.created",
            "InterfaceCreated",
            json!({"slug":doc["slug"],"applicationId":parent,"protocol":doc["protocol"]}),
            json!({"interfaceId":key,"applicationId":parent,"protocol":doc["protocol"]}),
        ),
        Entry::Asset => (
            "data_asset",
            "produces",
            "data_asset.created",
            "DataAssetCreated",
            json!({"slug":doc["slug"],"applicationId":parent,"classification":doc["classification"]}),
            json!({"dataAssetId":key,"applicationId":parent}),
        ),
    };
    sqlx::query("INSERT INTO asset_relations(tenant_id,company_id,from_type,from_id,relation,to_type,to_id,origin,created_by)
        VALUES($1::text::uuid,$2::text::uuid,'application',$3::text::uuid,$4,$5,$6::text::uuid,'catalog',$7::text::uuid)
        ON CONFLICT(tenant_id,from_type,from_id,relation,to_type,to_id) DO NOTHING")
        .bind(&ctx.tenant).bind(&company).bind(&parent).bind(edge).bind(kind).bind(key).bind(&ctx.user).execute(&mut **tx).await?;
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key,
        kind,
        version: 1,
    }
    .record(tx, action, event, meta, payload)
    .await?;
    idem.store(tx, &doc).await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(doc)).into_response())
}

fn parse_source(req: &Request) -> Result<Value, Problem> {
    let obj = object(req)?;
    let mut errors = vec![];
    let mut can_refine = true;
    let mut string = |key: &str| -> Option<&str> {
        match obj.get(key) {
            Some(Value::Null) => None,
            Some(Value::String(s)) => Some(s),
            v => {
                can_refine = false;
                errors.push(issue(
                    key,
                    &format!("Invalid input: expected string, received {}", type_name(v)),
                ));
                None
            }
        }
    };
    // Keep individual field errors in contract order before evaluating the object refinements.
    let repo = string("sourceRepositoryId");
    let path = string("sourcePath");
    if repo.is_some_and(|s| !valid_dto_uuid(s)) {
        errors.insert(0, issue("sourceRepositoryId", "Invalid UUID"));
    }
    if let Some(p) = path {
        if p.is_empty() {
            errors.push(issue(
                "sourcePath",
                "Too small: expected string to have >=1 characters",
            ));
        }
        if p.encode_utf16().count() > 300 {
            errors.push(issue(
                "sourcePath",
                "Too big: expected string to have <=300 characters",
            ));
        }
        if !SOURCE.is_match(p) {
            errors.push(issue(
                "sourcePath",
                "must be a repository-relative path of safe segments",
            ));
        }
    }
    let before = errors.len();
    check_keys(obj, &["sourceRepositoryId", "sourcePath"], &mut errors);
    if can_refine && before == errors.len() {
        if repo.is_some() != path.is_some() {
            errors.push(issue(
                "sourcePath",
                "sourceRepositoryId and sourcePath are set together or cleared together",
            ));
        }
        if path.is_some_and(|p| !p.to_ascii_lowercase().ends_with(".json")) {
            errors.push(issue(
                "sourcePath",
                "must be a JSON OpenAPI document (.json); YAML sources are not supported",
            ));
        }
    }
    if errors.is_empty() {
        Ok(json!({"sourceRepositoryId":repo,"sourcePath":path}))
    } else {
        Err(invalid(errors))
    }
}
async fn set_source(app: &App, req: Request, id: &RequestId, key: &str) -> Result<Entity, Problem> {
    let mut ctx = scope(app, req.headers(), None, "catalog.write").await?;
    let key = uuid_param("interfaceId", key)?;
    let input = parse_source(&req)?;
    let tx = &mut ctx.tx;
    let cur=sqlx::query("SELECT company_id::text,source_repository_id::text,source_path FROM interfaces WHERE id=$1::text::uuid FOR UPDATE").bind(&key).fetch_optional(&mut **tx).await?.ok_or(Problem::Missing)?;
    let repo = input["sourceRepositoryId"].as_str();
    if let Some(r) = repo {
        sqlx::query(
            "SELECT 1 FROM repositories WHERE company_id=$1::text::uuid AND id=$2::text::uuid",
        )
        .bind(cur.try_get::<&str, _>("company_id")?)
        .bind(r)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::MissingDetail(
            "The repository was not found in this company.",
        ))?;
    }
    let raw: String = sqlx::query_scalar(queries::SET_SOURCE)
        .bind(&key)
        .bind(repo)
        .bind(input["sourcePath"].as_str())
        .fetch_one(&mut **tx)
        .await?;
    let from = json!({"repositoryId":cur.try_get::<Option<&str>,_>("source_repository_id")?,"path":cur.try_get::<Option<&str>,_>("source_path")?});
    let mut payload = input.clone();
    payload["interfaceId"] = json!(key);
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &key,
        kind: "interface",
        version: 1,
    }
    .record(
        tx,
        "interface.source_updated",
        "InterfaceSourceUpdated",
        json!({"from":from,"to":input}),
        payload,
    )
    .await?;
    ctx.tx.commit().await?;
    Ok(Entity(decode(&raw)?))
}
pub async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Extension(entry): Extension<Entry>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    insert(&app, entry, req, &id, &key)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
pub async fn source(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    set_source(&app, req, &id, &key)
        .await
        .map(IntoResponse::into_response)
        .unwrap_or_else(|e| e.response(&id))
}
