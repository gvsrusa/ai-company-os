use super::*;
use crate::{
    idempotency::PostKey,
    resources::{change::Change, service_tokens::caller::ingest_scope},
};
use axum::{extract::Request, http::StatusCode};

pub(super) async fn handle(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    create(&app, &id, &key, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}
async fn create(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let (mut ctx, service) =
        ingest_scope(app, req.headers(), "catalog.write", "builds.write").await?;
    let key = uuid_param("applicationId", key)?;
    let body = super::build_input::parse(&req)?;
    if let Some(c) = &service {
        if c.application != key {
            return Err(Problem::ForbiddenDetail(
                "A build token records builds of its own application only.",
            ));
        }
        if body["source"] != "api" {
            return Err(Problem::InvalidInput(
                "An application reports builds as source api.",
                json!([issue("source", "must be api for a build token")]),
            ));
        }
    }
    let mut idem = PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        req.uri().path(),
        &body,
    )?;
    if let Some(c) = &service {
        idem = idem.for_service(&c.application);
    }
    if let Some((status, dto)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return Ok((status, Entity(dto)).into_response());
    }
    let company: String =
        sqlx::query_scalar("SELECT company_id::text FROM applications WHERE id=$1::text::uuid")
            .bind(&key)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .ok_or(Problem::Missing)?;
    let repository = body["repositoryId"].as_str().ok_or(Problem::Internal)?;
    let app_of_repo: String =
        sqlx::query_scalar("SELECT application_id::text FROM repositories WHERE id=$1::text::uuid")
            .bind(repository)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .ok_or(Problem::Missing)?;
    if app_of_repo != key {
        return Err(if service.is_some() {
            Problem::Missing
        } else {
            Problem::ResourceConflict(
                "The repository belongs to another application; record the build on that application.",
            )
        });
    }
    let time = |key: &str| {
        body[key]
            .as_str()
            .and_then(aicos_stop_reports::report_timestamp_millis)
            .and_then(chrono::DateTime::from_timestamp_millis)
            .ok_or(Problem::Internal)
    };
    let build:String=sqlx::query_scalar("INSERT INTO builds (tenant_id,company_id,application_id,repository_id,revision,source,external_id,name,status,url,started_at,finished_at,recorded_by)
        VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6,$7,$8,$9,$10,$11,$12,$13::text::uuid) RETURNING id::text")
        .bind(&ctx.tenant).bind(&company).bind(&key).bind(repository).bind(body["revision"].as_str()).bind(body["source"].as_str())
        .bind(body["externalId"].as_str()).bind(body["name"].as_str()).bind(body["status"].as_str()).bind(body["url"].as_str()).bind(time("startedAt")?).bind(time("finishedAt")?).bind(&ctx.user)
        .fetch_one(&mut *ctx.tx).await.map_err(|e|if e.as_database_error().is_some_and(|d|d.is_unique_violation()){Problem::ResourceConflict("A build with this external id is already recorded for the repository.")}else{e.into()})?;
    let artifacts = body["artifacts"].as_array().ok_or(Problem::Internal)?;
    for a in artifacts {
        let artifact:String=sqlx::query_scalar("INSERT INTO artifacts_built (tenant_id,company_id,build_id,name,digest,kind,uri,created_by)
            VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6,$7,$8::text::uuid) RETURNING id::text")
            .bind(&ctx.tenant).bind(&company).bind(&build).bind(a["name"].as_str()).bind(a["digest"].as_str()).bind(a["kind"].as_str()).bind(a["uri"].as_str()).bind(&ctx.user)
            .fetch_one(&mut *ctx.tx).await?;
        sqlx::query("INSERT INTO asset_relations (tenant_id,company_id,from_type,from_id,relation,to_type,to_id,origin,created_by) VALUES
            ($1::text::uuid,$2::text::uuid,'application',$3::text::uuid,'produces','artifact',$4::text::uuid,'catalog',$6::text::uuid),
            ($1::text::uuid,$2::text::uuid,'artifact',$4::text::uuid,'built_from','repository',$5::text::uuid,'catalog',$6::text::uuid)")
            .bind(&ctx.tenant).bind(&company).bind(&key).bind(artifact).bind(repository).bind(&ctx.user).execute(&mut *ctx.tx).await?;
    }
    let doc: String = sqlx::query_scalar(include_str!("builds.sql"))
        .bind(&build)
        .bind(true)
        .fetch_one(&mut *ctx.tx)
        .await?;
    let mut dto: Value = serde_json::from_str(&doc).map_err(|_| Problem::Internal)?;
    // The create response follows submitted artifact order. Subsequent reads order artifacts by name.
    let ordered = dto["artifacts"].as_array_mut().ok_or(Problem::Internal)?;
    ordered.sort_by_key(|a| {
        artifacts
            .iter()
            .position(|input| input["name"] == a["name"])
    });
    let metadata = json!({"applicationId":dto["applicationId"],"repositoryId":dto["repositoryId"],"revision":dto["revision"],"source":dto["source"],
        "status":dto["status"],"artifacts":artifacts.iter().map(|a|json!({"name":a["name"],"digest":a["digest"]})).collect::<Vec<_>>()});
    audit(
        &mut ctx.tx,
        &Change {
            tenant: &ctx.tenant,
            user: &ctx.user,
            id,
            key: &build,
            kind: "build",
            version: 1,
        },
        service.as_ref(),
        "build.recorded",
        "BuildRecorded",
        metadata,
    )
    .await?;
    idem.store(&mut ctx.tx, &dto).await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(dto)).into_response())
}
