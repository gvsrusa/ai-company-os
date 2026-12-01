use super::*;

pub(in crate::resources) fn groups(consumers: &[Value]) -> Value {
    let mut groups = vec![];
    for env in ["development", "staging", "production"] {
        let mut apps = vec![];
        let mut edges = vec![];
        for c in consumers.iter().filter(|c| c["environment"] == env) {
            if !apps.contains(&&c["consumerApplicationId"]) {
                apps.push(&c["consumerApplicationId"]);
            }
            edges.push(&c["edgeId"]);
        }
        if !edges.is_empty() {
            groups.push(json!({"environment":env,"consumerApplicationIds":apps,"edgeIds":edges}));
        }
    }
    json!(groups)
}

fn dto(raw: &str) -> Result<Value, Problem> {
    let mut proposal: Value = serde_json::from_str(raw).map_err(|_| Problem::Internal)?;
    let consumers = proposal["knownConsumers"]
        .as_array()
        .ok_or(Problem::Internal)?;
    proposal["consumersByEnvironment"] = groups(consumers);
    if let Some(mut versions) = contract_evidence::version_rows(&proposal["versionComparisons"])? {
        let grades = ["compatible", "potentially_breaking", "unknown", "breaking"];
        let mut worst = 0;
        for v in &mut versions {
            let grade = v["compatibility"].as_str().ok_or(Problem::Internal)?;
            worst = worst.max(
                grades
                    .iter()
                    .position(|g| *g == grade)
                    .ok_or(Problem::Internal)?,
            );
            v.as_object_mut()
                .ok_or(Problem::Internal)?
                .shift_remove("interfaceId");
        }
        proposal["versionComparisons"] = json!(versions);
        proposal["worstAcrossVersions"] = json!(grades[worst]);
    }
    Ok(proposal)
}

pub(in crate::resources) async fn read(tx: &mut Tx, key: &str) -> Result<Value, Problem> {
    let raw: String = sqlx::query_scalar(concat!(
        include_str!("proposal.sql"),
        " WHERE p.id=$1::text::uuid"
    ))
    .bind(key)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(Problem::Missing)?;
    dto(&raw)
}
pub(super) async fn get_proposal(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "catalog.read").await?;
        let key = uuid_param("proposalId", &key)?;
        let body = read(&mut ctx.tx, &key).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(write::versioned(body))
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}
pub(super) async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "catalog.read").await?;
        let key = uuid_param("interfaceId", &key)?;
        sqlx::query("SELECT 1 FROM interfaces WHERE id=$1::text::uuid")
            .bind(&key)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .ok_or(Problem::Missing)?;
        let rows: Vec<String> = sqlx::query_scalar(concat!(
            include_str!("proposal.sql"),
            " WHERE p.interface_id=$1::text::uuid ORDER BY p.created_at DESC,p.id DESC LIMIT 100"
        ))
        .bind(key)
        .fetch_all(&mut *ctx.tx)
        .await?;
        let items: Vec<_> = rows.iter().map(|r| dto(r)).collect::<Result<_, _>>()?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(json!({"items":items})).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

pub(super) async fn decide(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    decision(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
async fn decision(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "reuse.decide").await?;
    let key = uuid_param("proposalId", key)?;
    let expected = write::expected(req.headers())?;
    let fields = input::object(&req)?;
    let mut errors = vec![];
    input::choice(
        "decision",
        fields.get("decision"),
        &["approved", "rejected"],
        &mut errors,
    );
    let reason = input::text(fields.get("reason"), "reason", 1, 2000, &mut errors);
    input::check_keys(fields, &["decision", "reason"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let decision = fields["decision"].as_str().ok_or(Problem::Internal)?;
    let reason = reason.ok_or(Problem::Internal)?;
    let (version,status,author):(i32,String,String)=sqlx::query_as("SELECT version,status,proposed_by::text FROM change_proposals WHERE id=$1::text::uuid FOR UPDATE")
        .bind(&key).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
    if i64::from(version) != expected {
        return Err(Problem::PreconditionFailed(
            "The proposal changed since you loaded it.",
            Some(version),
        ));
    }
    if status != "pending_review" {
        return Err(Problem::LifecycleConflict(format!(
            "The proposal is already {status}."
        )));
    }
    if author == ctx.user {
        return Err(Problem::ForbiddenDetail(
            "The person who proposed a change cannot approve it.",
        ));
    }
    sqlx::query("UPDATE change_proposals SET status=$2,decided_by=$3::text::uuid,decided_at=clock_timestamp(),decision_reason=$4 WHERE id=$1::text::uuid")
        .bind(&key).bind(decision).bind(&ctx.user).bind(reason).execute(&mut *ctx.tx).await?;
    change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &key,
        kind: "change_proposal",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        &format!("change_proposal.{decision}"),
        "ChangeDecided",
        json!({"reason":reason}),
        json!({"proposalId":key,"decision":decision}),
    )
    .await?;
    let body = read(&mut ctx.tx, &key).await?;
    ctx.tx.commit().await?;
    Ok(write::versioned(body))
}
