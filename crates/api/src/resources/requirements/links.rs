use super::{App, Change, Entity, Problem, RequestId, input, issue, scope, uuid_param};
use crate::{
    idempotency::PostKey,
    resources::{Tx, valid_dto_uuid},
    tenants::type_name,
};
use axum::{
    Router,
    extract::{Extension, Path, Request, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{delete, post},
};
use serde_json::{Value, json};
use sqlx::Row;

pub(super) fn router() -> Router<App> {
    Router::new()
        .route("/v1/requirements/{requirement_id}/links", post(add))
        .route(
            "/v1/requirements/{requirement_id}/links/{link_id}",
            delete(remove),
        )
}

pub(in crate::resources) const SUBJECT_ERROR: &str = r#"Invalid option: expected one of "task"|"design_brief"|"pull_request"|"evidence"|"interface_version""#;
struct Subject<'a> {
    kind: &'a str,
    id: &'a str,
    lookup: &'static str,
    missing: &'static str,
}

macro_rules! subject_lookup {
    ($table:literal) => {
        concat!(
            "SELECT 1 FROM ",
            $table,
            " WHERE id=$1::text::uuid AND company_id=$2::text::uuid"
        )
    };
}

pub(in crate::resources) fn subject_lookup(kind: &str) -> Option<(&'static str, &'static str)> {
    match kind {
        "task" => Some((subject_lookup!("tasks"), "The task was not found.")),
        "design_brief" => Some((
            subject_lookup!("design_briefs"),
            "The design brief was not found.",
        )),
        "pull_request" => Some((
            subject_lookup!("pull_requests"),
            "The pull request was not found.",
        )),
        "evidence" => Some((
            subject_lookup!("evidence_records"),
            "The evidence was not found.",
        )),
        "interface_version" => Some((
            subject_lookup!("interface_versions"),
            "The interface version was not found.",
        )),
        _ => None,
    }
}

fn subject(req: &Request) -> Result<Subject<'_>, Problem> {
    let obj = input::object(req)?;
    let kind = obj.get("subjectType").and_then(Value::as_str);
    let target = kind.and_then(subject_lookup);
    let mut errors = Vec::new();
    if target.is_none() {
        errors.push(issue("subjectType", SUBJECT_ERROR));
    }
    let raw = obj.get("subjectId");
    let id = raw.and_then(Value::as_str);
    match id {
        Some(s) if !valid_dto_uuid(s) => errors.push(issue("subjectId", "Invalid UUID")),
        None => errors.push(issue(
            "subjectId",
            &format!(
                "Invalid input: expected string, received {}",
                type_name(raw)
            ),
        )),
        _ => {}
    }
    input::check_keys(obj, &["subjectType", "subjectId"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let (lookup, missing) = target.ok_or(Problem::Internal)?;
    Ok(Subject {
        kind: kind.ok_or(Problem::Internal)?,
        id: id.ok_or(Problem::Internal)?,
        lookup,
        missing,
    })
}

async fn open(tx: &mut Tx, key: &str) -> Result<String, Problem> {
    let row = sqlx::query(
        "SELECT company_id::text,key,status FROM requirements WHERE id=$1::text::uuid FOR SHARE",
    )
    .bind(key)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(Problem::Missing)?;
    if row.try_get::<&str, _>("status")? == "superseded" {
        return Err(Problem::LifecycleConflict(format!(
            "{} is superseded; its trace is closed.",
            row.try_get::<&str, _>("key")?
        )));
    }
    Ok(row.try_get("company_id")?)
}

async fn add(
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
    let mut ctx = scope(app, req.headers(), None, "requirement.write").await?;
    let key = uuid_param("requirementId", key)?;
    let target = subject(&req)?;
    let data = json!({"subjectType":target.kind,"subjectId":target.id});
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
    let company = open(&mut ctx.tx, &key).await?;
    sqlx::query(target.lookup)
        .bind(target.id)
        .bind(&company)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::MissingDetail(target.missing))?;
    let row=sqlx::query(r#"INSERT INTO requirement_links(tenant_id,company_id,requirement_id,subject_type,subject_id,created_by)
        VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5::text::uuid,$6::text::uuid)
        RETURNING id::text,subject_id::text,to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created"#)
        .bind(&ctx.tenant).bind(&company).bind(&key).bind(target.kind).bind(target.id).bind(&ctx.user)
        .fetch_one(&mut *ctx.tx).await.map_err(|e|match e.as_database_error() {
            Some(db) if db.is_unique_violation()=>Problem::ResourceConflict("This link already exists."),
            Some(db) if db.is_foreign_key_violation()=>Problem::Missing,
            _=>e.into(),
        })?;
    let link: &str = row.try_get("id")?;
    let target_id: &str = row.try_get("subject_id")?;
    let body = json!({"id":link,"requirementId":key,"subjectType":target.kind,"subjectId":target_id,
        "createdBy":ctx.user,"createdAt":row.try_get::<&str,_>("created")?});
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &key,
        kind: "requirement",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "requirement.link_added",
        "RequirementLinked",
        json!({"linkId":link,"subjectType":target.kind,"subjectId":target_id}),
        json!({"requirementId":key,"linkId":link,"subjectType":target.kind}),
    )
    .await?;
    idem.store(&mut ctx.tx, &body).await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(body)).into_response())
}

async fn remove(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((key, link)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    unlink(&app, &id, &headers, &key, &link)
        .await
        .map(IntoResponse::into_response)
        .unwrap_or_else(|e| e.response(&id))
}

async fn unlink(
    app: &App,
    id: &RequestId,
    headers: &HeaderMap,
    key: &str,
    link: &str,
) -> Result<StatusCode, Problem> {
    let mut ctx = scope(app, headers, None, "requirement.write").await?;
    let key = uuid_param("requirementId", key)?;
    let link = uuid_param("linkId", link)?;
    open(&mut ctx.tx, &key).await?;
    let row=sqlx::query("DELETE FROM requirement_links WHERE id=$1::text::uuid AND requirement_id=$2::text::uuid RETURNING subject_type,subject_id::text")
        .bind(&link).bind(&key).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
    Change{tenant:&ctx.tenant,user:&ctx.user,id,key:&key,kind:"requirement",version:1}
        .record(&mut ctx.tx,"requirement.link_removed","RequirementUnlinked",
        json!({"linkId":link,"subjectType":row.try_get::<&str,_>("subject_type")?,"subjectId":row.try_get::<&str,_>("subject_id")?}),
        json!({"requirementId":key,"linkId":link})).await?;
    ctx.tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}
