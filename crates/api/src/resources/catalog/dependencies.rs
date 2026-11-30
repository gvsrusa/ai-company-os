use super::{one, queries};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    idempotency::PostKey,
    resources::{
        TenantScope, Tx,
        change::Change,
        input::{check_keys, invalid, object},
        scope, uuid_param, valid_dto_uuid,
    },
    tenants::{issue, type_name},
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::Row;

fn parse(req: &Request) -> Result<Value, Problem> {
    let obj = object(req)?;
    let mut errors = vec![];
    let version = obj.get("interfaceVersionId").and_then(Value::as_str);
    match version {
        Some(v) if !valid_dto_uuid(v) => errors.push(issue("interfaceVersionId", "Invalid UUID")),
        None => errors.push(issue(
            "interfaceVersionId",
            &format!(
                "Invalid input: expected string, received {}",
                type_name(obj.get("interfaceVersionId"))
            ),
        )),
        _ => (),
    }
    let env = obj.get("environment").and_then(Value::as_str);
    if !matches!(env, Some("development" | "staging" | "production")) {
        errors.push(issue(
            "environment",
            r#"Invalid option: expected one of "development"|"staging"|"production""#,
        ));
    }
    check_keys(obj, &["interfaceVersionId", "environment"], &mut errors);
    if errors.is_empty() {
        Ok(json!({"interfaceVersionId":version,"environment":env}))
    } else {
        Err(invalid(errors))
    }
}

fn truncate(s: String, limit: usize) -> String {
    String::from_utf16_lossy(&s.encode_utf16().take(limit).collect::<Vec<_>>())
}
/// A consumer that pins a deprecated version receives a migration task in its owning project.
pub(in crate::resources) async fn migrate_consumer(
    tx: &mut Tx,
    edge: &str,
    actor: &str,
    reason: &str,
) -> Result<(), Problem> {
    let row=sqlx::query("SELECT v.id::text,v.semantic_version,v.sunset_date::text,i.name AS interface,r.semantic_version AS replacement,a.name AS consumer,e.environment
        FROM dependency_edges e JOIN applications a ON a.id=e.consumer_application_id JOIN interface_versions v ON v.id=e.interface_version_id
        JOIN interfaces i ON i.id=v.interface_id LEFT JOIN interface_versions r ON r.id=v.replacement_version_id WHERE e.id=$1::text::uuid AND v.lifecycle='deprecated'")
        .bind(edge).fetch_optional(&mut **tx).await?;
    let Some(row) = row else {
        return Ok(());
    };
    let interface: &str = row.try_get("interface")?;
    let version: &str = row.try_get("semantic_version")?;
    let consumer: &str = row.try_get("consumer")?;
    let environment: &str = row.try_get("environment")?;
    let target = row.try_get::<Option<&str>, _>("replacement")?.map_or_else(
        || format!("a supported version of {interface}"),
        |r| format!("{interface} {r}"),
    );
    let sunset = row
        .try_get::<Option<&str>, _>("sunset_date")?
        .unwrap_or("its sunset date");
    let title = truncate(format!("Migrate {consumer} off {interface} {version}"), 300);
    let description = truncate(
        format!(
            "{interface} {version} is deprecated and will be retired after {sunset}. Move {consumer} ({environment}) to {target}.\n\nReason: {reason}"
        ),
        10000,
    );
    let criteria = json!([
        format!("{consumer} no longer calls {interface} {version} in {environment}"),
        format!("Consumer contract tests pass against {target}")
    ]);
    sqlx::query("WITH consumer AS (SELECT e.tenant_id,e.company_id,a.owning_project_id,e.consumer_application_id,e.interface_version_id
        FROM dependency_edges e JOIN applications a ON a.id=e.consumer_application_id WHERE e.id=$1::text::uuid),
        task AS (INSERT INTO tasks(tenant_id,company_id,project_id,title,description,acceptance_criteria,source,source_ref,created_by)
        SELECT tenant_id,company_id,owning_project_id,$2,$3,$4::text::jsonb,'change_proposal','interface_version:' || interface_version_id::text,$5::text::uuid FROM consumer RETURNING id)
        INSERT INTO consumer_migrations(tenant_id,company_id,interface_version_id,edge_id,consumer_application_id,owning_project_id,migration_task_id)
        SELECT tenant_id,company_id,interface_version_id,$1::text::uuid,consumer_application_id,owning_project_id,task.id FROM consumer CROSS JOIN task")
        .bind(edge).bind(title).bind(description).bind(criteria.to_string()).bind(actor).execute(&mut **tx).await?;
    Ok(())
}

async fn insert(
    app: &App,
    req: Request,
    id: &RequestId,
    parent: &str,
) -> Result<Response, Problem> {
    let TenantScope {
        mut tx,
        user,
        tenant,
        ..
    } = scope(app, req.headers(), None, "catalog.write").await?;
    let parent = uuid_param("applicationId", parent)?;
    let data = parse(&req)?;
    let idem = PostKey::new(req.headers(), &user, Some(&tenant), req.uri().path(), &data)?;
    if let Some((status, doc)) = idem.replay(&mut tx).await? {
        tx.commit().await?;
        return Ok((status, Entity(doc)).into_response());
    }
    let company: String =
        sqlx::query_scalar("SELECT company_id::text FROM applications WHERE id=$1::text::uuid")
            .bind(&parent)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or(Problem::Missing)?;
    let version=sqlx::query("SELECT id::text,application_id::text,company_id::text,interface_id::text,lifecycle,environments FROM interface_versions WHERE id=$1::text::uuid FOR SHARE")
        .bind(data["interfaceVersionId"].as_str()).fetch_optional(&mut *tx).await?.ok_or(Problem::Missing)?;
    let provider: &str = version.try_get("application_id")?;
    let version_id: &str = version.try_get("id")?;
    let lifecycle: &str = version.try_get("lifecycle")?;
    let env = data["environment"].as_str().ok_or(Problem::Internal)?;
    if lifecycle == "retired" {
        return Err(Problem::ResourceConflict(
            "This interface version is retired; depend on a supported version instead.",
        ));
    }
    if provider == parent {
        return Err(Problem::InvalidInput(
            "An application cannot depend on its own interface.",
            json!([issue("interfaceVersionId", "self-dependency")]),
        ));
    }
    if version.try_get::<&str, _>("company_id")? != company {
        return Err(Problem::ResourceConflict(
            "Cross-company dependencies need an inter-company authorization model (not available yet).",
        ));
    }
    let environments: Vec<String> = version.try_get("environments")?;
    if !environments.iter().any(|s| s == env) {
        let detail = match env {
            "development" => "This version is not published for development.",
            "staging" => "This version is not published for staging.",
            _ => "This version is not published for production.",
        };
        return Err(Problem::InvalidInput(
            detail,
            json!([issue(
                "environment",
                &format!("available: {}", environments.join(", "))
            )]),
        ));
    }
    let edge = uuid::Uuid::new_v4().to_string();
    let evidence:String=sqlx::query_scalar("INSERT INTO evidence_records(tenant_id,company_id,subject_type,subject_id,evidence_type,origin,summary,verifier_id)
        VALUES($1::text::uuid,$2::text::uuid,'dependency_edge',$3::text::uuid,'declaration','api:declare',$4::text::jsonb,$5::text::uuid) RETURNING id::text")
        .bind(&tenant).bind(&company).bind(&edge).bind(json!({"declaredBy":user,"interfaceVersionId":version_id,"environment":env}).to_string()).bind(&user).fetch_one(&mut *tx).await?;
    sqlx::query("INSERT INTO dependency_edges(id,tenant_id,company_id,consumer_application_id,provider_application_id,interface_version_id,environment,provenance,evidence_id,created_by)
        VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,$6::text::uuid,$7,'declared',$8::text::uuid,$9::text::uuid)")
        .bind(&edge).bind(&tenant).bind(&company).bind(&parent).bind(provider).bind(version_id).bind(env).bind(&evidence).bind(&user).execute(&mut *tx).await.map_err(|e|match e.as_database_error(){
            Some(d) if d.is_unique_violation()=>Problem::ResourceConflict("This dependency is already recorded."),
            Some(d) if d.is_foreign_key_violation()=>Problem::MissingDetail("A referenced resource was not found in this company."),_=>e.into()})?;
    if lifecycle == "deprecated" {
        migrate_consumer(
            &mut tx,
            &edge,
            &user,
            "The dependency was declared after the version was deprecated.",
        )
        .await?;
    }
    sqlx::query("INSERT INTO asset_relations(tenant_id,company_id,from_type,from_id,relation,to_type,to_id,origin,evidence_id,created_by)
        VALUES($1::text::uuid,$2::text::uuid,'application',$3::text::uuid,'consumes','interface',$4::text::uuid,'catalog',$5::text::uuid,$6::text::uuid)
        ON CONFLICT(tenant_id,from_type,from_id,relation,to_type,to_id) DO NOTHING").bind(&tenant).bind(&company).bind(&parent)
        .bind(version.try_get::<&str,_>("interface_id")?).bind(&evidence).bind(&user).execute(&mut *tx).await?;
    Change{tenant:&tenant,user:&user,id,key:&edge,kind:"dependency_edge",version:1}.record(&mut tx,"dependency.declared","DependencyDeclared",
        json!({"consumerId":parent,"providerId":provider,"interfaceVersionId":version_id,"environment":env}),json!({"edgeId":edge,"consumerApplicationId":parent,"providerApplicationId":provider,"interfaceVersionId":version_id})).await?;
    let doc = one(&mut tx, queries::EDGE, &edge).await?;
    idem.store(&mut tx, &doc).await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(doc)).into_response())
}
pub async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(parent): Path<String>,
    req: Request,
) -> Response {
    insert(&app, req, &id, &parent)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
