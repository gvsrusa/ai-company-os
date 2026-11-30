use super::*;

pub(super) async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
    RawQuery(raw): RawQuery,
) -> Response {
    failures(&app, &headers, &key, raw.as_deref().unwrap_or(""))
        .await
        .unwrap_or_else(|p| p.response(&id))
}
async fn failures(
    app: &App,
    headers: &HeaderMap,
    key: &str,
    raw: &str,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "knowledge.read").await?;
    let company = uuid_param("companyId", key)?;
    let filters = query::fields(raw);
    let mut errors = vec![];
    let limit = query::integer(&filters, "limit", 50, 1, Some(100), &mut errors);
    input::check_keys(&filters, &["limit"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    ensure_company(&mut ctx.tx, &company).await?;
    let doc:String=sqlx::query_scalar(concat!(
        "WITH page AS (SELECT * FROM knowledge_ingest_failures WHERE company_id=$1::text::uuid ORDER BY at DESC,id LIMIT ($2::bigint+1)),
         failures AS (SELECT * FROM page ORDER BY at DESC,id LIMIT $2)",
        include_str!("recovery.sql"),
        " SELECT json_build_object('truncated',(SELECT count(*)>$2 FROM page),'items',coalesce(json_agg(json_build_object(
            'id',id,'companyId',company_id,'subjectType',subject_type,'subjectId',subject_id,'errorCode',error_code,'error',error,'actorId',actor_id,
            'correlationId',correlation_id,'at',to_char(at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),'recovery',recovery) ORDER BY at DESC,id),'[]'))::text FROM recoveries"
    )).bind(company).bind(limit).fetch_one(&mut *ctx.tx).await?;
    ctx.tx.commit().await?;
    Ok(Entity(serde_json::from_str(&doc).map_err(|_| Problem::Internal)?).into_response())
}

async fn recovery(ctx: &mut TenantScope, id: &str) -> Result<Value, Problem> {
    let doc: String = sqlx::query_scalar(concat!(
        "WITH failures AS (SELECT * FROM knowledge_ingest_failures WHERE id=$1::text::uuid)",
        include_str!("recovery.sql"),
        " SELECT recovery::text FROM recoveries"
    ))
    .bind(id)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    serde_json::from_str(&doc).map_err(|_| Problem::Internal)
}
pub(super) async fn rebuild(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    restore(&app, &id, &headers, &key)
        .await
        .unwrap_or_else(|p| p.response(&id))
}
async fn restore(
    app: &App,
    id: &RequestId,
    headers: &HeaderMap,
    key: &str,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "knowledge.write").await?;
    let failure = uuid_param("failureId", key)?;
    let row=sqlx::query("SELECT subject_id::text,subject_type FROM knowledge_ingest_failures WHERE id=$1::text::uuid").bind(&failure).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
    if row.try_get::<&str, _>("subject_type")? != "task" {
        return Err(Problem::SummaryUnavailable(
            "Only the summary of an accepted task can be rebuilt.".into(),
            json!([issue("failureId", "not a task acceptance summary")]),
        ));
    }
    let task: &str = row.try_get("subject_id")?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
        .bind(format!("knowledge-summary:{}:{task}", ctx.tenant))
        .execute(&mut *ctx.tx)
        .await?;
    let mut status = recovery(&mut ctx, &failure).await?;
    let missing: Vec<String> =
        serde_json::from_value(status["missing"].clone()).map_err(|_| Problem::Internal)?;
    if status["state"] == "not_reconstructable" {
        let detail = format!("This summary cannot be rebuilt: {}", missing.join(" "));
        return Err(Problem::SummaryUnavailable(
            detail,
            json!(
                missing
                    .iter()
                    .map(|m| issue("records", m))
                    .collect::<Vec<_>>()
            ),
        ));
    }
    let mut outcome = "already_present";
    if status["state"] == "rebuildable" {
        let transition = status["transitionId"].as_str().ok_or(Problem::Internal)?;
        let at = status["acceptedAt"].as_str().ok_or(Problem::Internal)?;
        let data = sqlx::query(include_str!("rebuild_input.sql"))
            .bind(transition)
            .bind(at)
            .bind(&failure)
            .bind(Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
            .bind(&missing)
            .fetch_one(&mut *ctx.tx)
            .await?;
        let company: &str = data.try_get("company_id")?;
        let evidence: Vec<String> = data.try_get("evidence")?;
        let input = serde_json::from_str(data.try_get("input")?).map_err(|_| Problem::Internal)?;
        let body = aicos_api_core::summary::body(&input, aicos_api_core::summary::BODY_LIMIT);
        let title = format!("Task accepted: {}", data.try_get::<&str, _>("task_title")?);
        let title = summary_title(&title);
        let item:Option<String>=sqlx::query_scalar("INSERT INTO knowledge_items (tenant_id,company_id,scope_type,scope_id,kind,title,body,source_type,source_uri,source_revision,captured_at,origin_task_id,origin_transition_id,rebuilt_from_failure_id,author_type,author_id)
            VALUES ($1::text::uuid,$2::text::uuid,'project',$3::text::uuid,'summary',$4,$5,'task_completion',$6,$7,$8::text::timestamptz,$9::text::uuid,$10::text::uuid,$11::text::uuid,'human',$12::text::uuid)
            ON CONFLICT (tenant_id,origin_transition_id) WHERE origin_transition_id IS NOT NULL DO NOTHING RETURNING id::text")
            .bind(&ctx.tenant).bind(company).bind(data.try_get::<&str,_>("project_id")?).bind(title).bind(body).bind(format!("/v1/tasks/{task}")).bind(format!("v{}",data.try_get::<i32,_>("task_version")?)).bind(at).bind(task).bind(transition).bind(&failure).bind(&ctx.user).fetch_optional(&mut *ctx.tx).await?;
        if let Some(item) = item {
            sqlx::query("INSERT INTO knowledge_evidence(tenant_id,company_id,knowledge_item_id,evidence_id) SELECT $1::text::uuid,$2::text::uuid,$3::text::uuid,e::uuid FROM unnest($4::text[]) AS e")
                .bind(&ctx.tenant).bind(company).bind(&item).bind(&evidence).execute(&mut *ctx.tx).await?;
            audit(&mut ctx,id,&item,"knowledge.summary_rebuilt","KnowledgeItemCreated",json!({"companyId":company,"taskId":task,"transitionId":transition,"failureId":failure,"evidenceCount":evidence.len()}),
                json!({"knowledgeItemId":item,"companyId":company,"sourceType":"task_completion","taskId":task,"transitionId":transition,"rebuiltFromFailureId":failure})).await?;
            status["summaryId"] = json!(item);
            outcome = "rebuilt";
        } else {
            status = recovery(&mut ctx, &failure).await?;
            status["missing"] = json!(missing);
        }
        status["state"] = json!("rebuilt");
    }
    ctx.tx.commit().await?;
    Ok(Entity(json!({"failureId":failure,"outcome":outcome,"recovery":status})).into_response())
}
pub(super) fn summary_title(s: &str) -> String {
    if s.encode_utf16().count() <= 300 {
        return s.into();
    }
    // PostgreSQL receives Node's UTF-8 replacement character if the title ends on half a pair.
    let prefix: Vec<u16> = s.encode_utf16().take(299).collect();
    format!("{}…", String::from_utf16_lossy(&prefix))
}
