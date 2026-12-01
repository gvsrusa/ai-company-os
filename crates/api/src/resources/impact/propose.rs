//! Freeze the proposal, consumer migration work and the evidence used by the publication gate.
use super::*;
use crate::idempotency::PostKey;
use axum::http::StatusCode;

pub(super) async fn handler(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    propose(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn propose(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "catalog.write").await?;
    let interface = uuid_param("interfaceId", key)?;
    let body = candidate_fields(&req, true)?;
    let candidate = &body["contract"];
    let semver = body["semanticVersion"].as_str().ok_or(Problem::Internal)?;
    let protocol: String =
        sqlx::query_scalar("SELECT protocol FROM interfaces WHERE id=$1::text::uuid")
            .bind(&interface)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .ok_or(Problem::Missing)?;
    ctx.tx.commit().await?;
    let checked = validate_contract(&protocol, candidate).await?;
    require_valid(&protocol, &checked, true)?;
    let mut ctx = scope(app, req.headers(), None, "catalog.write").await?;
    let idem = PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        req.uri().path(),
        &body,
    )?;
    if let Some((status, cached)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return Ok((status, write::versioned(cached)).into_response());
    }
    let analysis = analyse(
        &mut ctx.tx,
        &interface,
        candidate,
        &mut aicos_catalog::impact::Budget::default(),
    )
    .await?;
    let indirect = analysis::indirect_consumers(&mut ctx.tx, &interface, &analysis).await?;
    let key = uuid::Uuid::new_v4().to_string();
    let digest = aicos_catalog::digest(candidate);
    let evidence = digest_evidence(&analysis, &digest)?;
    let mut consumers = analysis.consumers.clone();
    for consumer in &mut consumers {
        consumer["migrationTaskId"] = if analysis.worst == "compatible" {
            Value::Null
        } else {
            json!(migration_task(&mut ctx, &analysis, consumer, semver, &key).await?)
        };
    }
    let mut versions = analysis.versions.clone();
    for row in &mut versions {
        row["interfaceId"] = json!(interface);
    }
    let bytes = aicos_js_json::stringify::ordinary(candidate).into_bytes();
    let sha = format!(
        "sha256:{}",
        hex::encode(ring::digest::digest(&ring::digest::SHA256, &bytes))
    );
    let size = i32::try_from(bytes.len()).map_err(|_| Problem::Internal)?;
    let artifact: String = sqlx::query_scalar("INSERT INTO artifacts
        (tenant_id,company_id,kind,content_type,sha256,size_bytes,bytes)
        VALUES ($1::text::uuid,$2::text::uuid,'file_content','text/plain; charset=utf-8',$3,$4,$5) RETURNING id::text")
        .bind(&ctx.tenant).bind(&analysis.company).bind(sha).bind(size).bind(bytes).fetch_one(&mut *ctx.tx).await?;
    sqlx::query(include_str!("proposal_insert.sql"))
        .bind(&key)
        .bind(&ctx.tenant)
        .bind(&analysis.company)
        .bind(&interface)
        .bind(&analysis.application)
        .bind(&analysis.baseline_id)
        .bind(semver)
        .bind(digest)
        .bind(artifact)
        .bind(analysis.diff.compatibility)
        .bind(json!(analysis.diff.findings).to_string())
        .bind(analysis.diff.rules_version)
        .bind(json!(consumers).to_string())
        .bind(json!(indirect).to_string())
        .bind(COVERAGE_NOTE)
        .bind(json!(analysis.required_checks).to_string())
        .bind(json!(versions).to_string())
        .bind(evidence)
        .bind(&ctx.user)
        .execute(&mut *ctx.tx)
        .await?;
    let compatibility = analysis.diff.compatibility;
    change::Change {tenant:&ctx.tenant,user:&ctx.user,id,key:&key,kind:"change_proposal",version:1}
        .record(&mut ctx.tx, "change_proposal.created", "ChangeProposed",
            json!({"interfaceId":interface,"compatibility":compatibility,"worstAcrossVersions":analysis.worst,
                "knownConsumers":consumers.len(),"indirectConsumers":indirect.len(),
                "migrationTasks":consumers.iter().filter(|c| !c["migrationTaskId"].is_null()).count()}),
            json!({"proposalId":key,"interfaceId":interface,"compatibility":compatibility})).await?;
    let dto = lifecycle::proposals::read(&mut ctx.tx, &key).await?;
    idem.store(&mut ctx.tx, &dto).await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, write::versioned(dto)).into_response())
}

async fn migration_task(
    ctx: &mut TenantScope,
    a: &Analysis,
    c: &Value,
    semver: &str,
    proposal: &str,
) -> Result<String, Problem> {
    let name = c["consumerName"].as_str().ok_or(Problem::Internal)?;
    let old_version = c["semanticVersion"].as_str().ok_or(Problem::Internal)?;
    let pin = a
        .pins
        .iter()
        .find(|pin| pin["edgeId"] == c["edgeId"])
        .ok_or(Problem::Internal)?;
    let own = a
        .versions
        .iter()
        .find(|v| v["versionId"] == pin["versionId"] && v["compatibility"] != "compatible");
    let compatibility = own
        .and_then(|v| v["compatibility"].as_str())
        .unwrap_or(a.worst)
        .replacen('_', " ", 1);
    let detail = if own.is_some_and(|v| !v["reason"].is_null()) {
        "Not compared within the comparison limit.".into()
    } else {
        let lines = if let Some(v) = own {
            v["findings"]
                .as_array()
                .ok_or(Problem::Internal)?
                .iter()
                .map(|f| {
                    Ok(format!(
                        "- {}: {}",
                        f["location"].as_str().ok_or(Problem::Internal)?,
                        f["message"].as_str().ok_or(Problem::Internal)?
                    ))
                })
                .collect::<Result<Vec<_>, Problem>>()?
        } else {
            a.diff
                .findings
                .iter()
                .filter(|f| f.severity != aicos_catalog::diff::Severity::Info)
                .map(|f| format!("- {}: {}", f.location, f.message))
                .collect()
        };
        format!("Findings:\n{}", lines.join("\n"))
    };
    let interface = &a.interface_name;
    let title = format!("Migrate {name} for {interface} {semver}");
    let description = format!(
        "A {compatibility} change to {interface} is proposed ({} → {semver}; {name} is on {old_version}). {detail}",
        a.baseline_version
    );
    let criteria = json!([
        format!("{name} works against {interface} {semver}"),
        "Consumer contract tests pass against the candidate contract"
    ]);
    Ok(sqlx::query_scalar("INSERT INTO tasks
        (tenant_id,company_id,project_id,title,description,acceptance_criteria,source,source_ref,created_by)
        VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6::text::jsonb,'change_proposal',$7,$8::text::uuid) RETURNING id::text")
        .bind(&ctx.tenant).bind(&a.company).bind(c["owningProjectId"].as_str()).bind(title).bind(description)
        .bind(criteria.to_string()).bind(proposal).bind(&ctx.user).fetch_one(&mut *ctx.tx).await?)
}
