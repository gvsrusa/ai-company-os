use super::*;
use aicos_catalog::diff::Severity;

pub(super) async fn handler(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    run(&app, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
async fn run(app: &App, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "catalog.read").await?;
    let key = uuid_param("interfaceId", key)?;
    let body = candidate_fields(&req, false)?;
    let protocol: String =
        sqlx::query_scalar("SELECT protocol FROM interfaces WHERE id=$1::text::uuid")
            .bind(&key)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .ok_or(Problem::Missing)?;
    ctx.tx.commit().await?;
    let candidate = &body["contract"];
    let checked = validate_contract(&protocol, candidate).await?;
    require_valid(&protocol, &checked, true)?;
    let mut ctx = scope(app, req.headers(), None, "catalog.read").await?;
    sqlx::query("SET TRANSACTION READ ONLY")
        .execute(&mut *ctx.tx)
        .await?;
    let report = simulation(
        &mut ctx.tx,
        &key,
        candidate,
        body["semanticVersion"].as_str(),
        &mut Budget::default(),
    )
    .await?;
    ctx.tx.commit().await?;
    Ok::<_, Problem>(Entity(report).into_response())
}

pub(super) async fn simulation(
    tx: &mut Tx,
    interface: &str,
    candidate: &Value,
    semantic_version: Option<&str>,
    budget: &mut Budget,
) -> Result<Value, Problem> {
    let a = analyse(tx, interface, candidate, budget).await?;
    let indirect = analysis::indirect_consumers(tx, interface, &a).await?;
    let mut grants = vec![];
    let rows=sqlx::query("SELECT id::text,consumer_application_id::text,environment,status,operations,to_char(expires_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS expires FROM access_grants WHERE interface_id=$1::text::uuid AND status IN ('requested','approved') AND (expires_at IS NULL OR expires_at>now()) ORDER BY created_at,id")
        .bind(interface).fetch_all(&mut **tx).await?;
    for row in rows {
        let ops: Vec<String> = row.try_get("operations")?;
        let affected: Vec<_> = ops
            .iter()
            .filter(|op| {
                a.diff.findings.iter().any(|f| {
                    f.severity != Severity::Info
                        && f.location
                            .strip_prefix(op.as_str())
                            .is_some_and(|suffix| suffix.is_empty() || suffix.starts_with(' '))
                })
            })
            .collect();
        if !affected.is_empty() {
            grants.push(json!({"grantId":row.try_get::<&str,_>("id")?,"consumerApplicationId":row.try_get::<&str,_>("consumer_application_id")?,"environment":row.try_get::<&str,_>("environment")?,"status":row.try_get::<&str,_>("status")?,"operations":ops,"affectedOperations":affected,"expiresAt":row.try_get::<Option<String>,_>("expires")?}));
        }
    }
    let requests=sqlx::query_scalar::<_,String>("SELECT json_build_object('requestId',c.id,'title',c.title,'state',c.state,'consumerApplicationId',c.consumer_application_id,'reason',CASE WHEN c.state='consumer_integration' THEN 'delivered_on_interface' ELSE 'open_request' END)::text
        FROM capability_requests c LEFT JOIN interface_versions v ON v.id=c.delivered_version_id
        WHERE (c.provider_application_id=$1::text::uuid AND c.state IN('submitted','triage','needs_clarification','accepted','provider_in_progress','provider_review')) OR (v.interface_id=$2::text::uuid AND c.state='consumer_integration')
        ORDER BY c.created_at,c.id").bind(&a.application).bind(interface).fetch_all(&mut **tx).await?
        .iter().map(|raw|serde_json::from_str::<Value>(raw).map_err(|_|Problem::Internal)).collect::<Result<Vec<_>,_>>()?;
    Ok(
        json!({"interfaceId":interface,"applicationId":a.application,"protocol":a.protocol,"baselineVersionId":a.baseline_id,"baselineSemanticVersion":a.baseline_version,
        "candidateSemanticVersion":semantic_version,"candidateDigest":aicos_catalog::digest(candidate),"compatibility":a.diff.compatibility,"findings":a.diff.findings,
        "rulesVersion":a.diff.rules_version,"knownConsumers":a.consumers,"consumersByEnvironment":lifecycle::proposals::groups(&a.consumers),"indirectConsumers":indirect,
        "affectedGrants":grants,"affectedCapabilityRequests":requests,"coverageNote":COVERAGE_NOTE,"requiredChecks":a.required_checks,
        "requiresApprovedProposal":matches!(a.worst,"breaking"|"unknown"),"versionComparisons":a.versions,"worstAcrossVersions":a.worst}),
    )
}
