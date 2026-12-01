//! Quarantine of a knowledge item version, its visible impact, and read-only reflection
//! proposals that reach shared knowledge only when a person promotes them (ADR-0199).
use super::*;
use crate::resources::task_coordinator::{Member, members, person};

const STALE: Problem = Problem::PreconditionFailed(
    "The knowledge item changed since you loaded it. Reload and retry.",
    None,
);
const STALE_PROPOSAL: Problem = Problem::PreconditionFailed(
    "The proposal changed since you loaded it. Reload and retry.",
    None,
);

/// The same tenant-wide lock the effect fence takes shared: a quarantine commits before or after
/// every concurrently authorized effect and promotion, never between its check and its commit.
async fn quarantine_lock(tx: &mut Tx, tenant: &str, exclusive: bool) -> Result<(), Problem> {
    let sql = if exclusive {
        "SELECT pg_advisory_xact_lock(hashtextextended('knowledge_quarantine:'||$1,0))"
    } else {
        "SELECT pg_advisory_xact_lock_shared(hashtextextended('knowledge_quarantine:'||$1,0))"
    };
    sqlx::query(sql).bind(tenant).execute(&mut **tx).await?;
    Ok(())
}

fn people(v: &mut Value, keys: &[(&str, &str)], members: &[Member], reader: &str) {
    for (from, to) in keys {
        let id = v[*from].as_str().map(str::to_owned);
        if let Some(map) = v.as_object_mut() {
            map.remove(*from);
            map.insert(
                (*to).to_owned(),
                id.map_or(Value::Null, |id| person(members, reader, &id)),
            );
        }
    }
}

/// What a quarantine of this version touches, under the reader's current visibility: derived
/// versions and exposed runs the reader cannot read are neither listed nor counted.
async fn impact(ctx: &mut TenantScope, key: &str) -> Result<Value, Problem> {
    let sql: &'static str = r#"WITH RECURSIVE down(id, depth) AS (
            SELECT k.id, 0 FROM knowledge_items k WHERE k.id=$1::text::uuid
            UNION
            SELECT d.derived_item_id, u.depth+1 FROM down u JOIN knowledge_derivations d ON d.source_item_id=u.id WHERE u.depth<64
        ), tree AS (SELECT t.id, min(t.depth) AS depth FROM down t JOIN knowledge_items k ON k.id=t.id GROUP BY t.id),
        exposed AS (
            SELECT r.run_id, array_agg(DISTINCT r.knowledge_item_id::text) AS items, max(r.received_at) AS last_at
              FROM knowledge_receipts r JOIN tree t ON t.id=r.knowledge_item_id GROUP BY r.run_id
        ), runs AS (
            SELECT e.*, a.state, a.task_id, a.agent_name_snapshot, a.failure_reason, t.title AS task_title
              FROM exposed e JOIN agent_runs a ON a.id=e.run_id LEFT JOIN tasks t ON t.id=a.task_id
             ORDER BY e.last_at DESC, e.run_id DESC LIMIT 100
        )
        SELECT json_build_object(
            'knowledgeId',k.id,'companyId',k.company_id,'title',k.title,'kind',k.kind,'version',k.version,
            'withheld',knowledge_withheld(k.tenant_id,k.id),
            'quarantine',(SELECT json_build_object('id',q.id,'reason',q.reason,'quarantinedBy',q.quarantined_by,
                'quarantinedAt',to_char(q.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) FROM knowledge_quarantines q WHERE q.knowledge_item_id=k.id),
            'sources',coalesce((SELECT json_agg(json_build_object('id',s.id,'title',s.title,'kind',s.kind,'status',s.status,
                'withheld',knowledge_withheld(s.tenant_id,s.id)) ORDER BY s.created_at,s.id)
                FROM knowledge_derivations d JOIN knowledge_items s ON s.id=d.source_item_id WHERE d.derived_item_id=k.id),'[]'),
            'derived',coalesce((SELECT json_agg(json_build_object('id',x.id,'title',x.title,'kind',x.kind,'classification',x.classification,
                'status',x.status,'depth',t.depth) ORDER BY t.depth,x.created_at,x.id)
                FROM tree t JOIN knowledge_items x ON x.id=t.id WHERE t.depth>0),'[]'),
            'exposedRuns',coalesce((SELECT json_agg(json_build_object('runId',r.run_id,'taskId',r.task_id,'taskTitle',r.task_title,
                'agentName',r.agent_name_snapshot,'state',r.state,
                'stoppedByQuarantine',coalesce(r.failure_reason LIKE '%knowledge_quarantined%',false),
                'receivedItemIds',to_json(r.items),'lastReceivedAt',to_char(r.last_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
                ORDER BY r.last_at DESC,r.run_id DESC) FROM runs r),'[]'),
            'exposedRunTotal',(SELECT count(*) FROM exposed)
        )::text FROM knowledge_items k WHERE k.id=$1::text::uuid"#;
    let doc: String = sqlx::query_scalar(sql)
        .bind(key)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
    let mut v: Value = serde_json::from_str(&doc).map_err(|_| Problem::Internal)?;
    let members = members(&mut ctx.tx).await?;
    if v["quarantine"].is_object() {
        people(
            &mut v["quarantine"],
            &[("quarantinedBy", "quarantinedBy")],
            &members,
            &ctx.user,
        );
    }
    v["quarantinePermitted"] = json!(aicos_authz::can(&ctx.role, "knowledge.quarantine"));
    Ok(v)
}

pub(super) async fn view(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "knowledge.read").await?;
        let key = uuid_param("knowledgeId", &key)?;
        let body = impact(&mut ctx, &key).await?;
        ctx.tx.commit().await?;
        Ok(write::versioned(body))
    }
    .await;
    result.unwrap_or_else(|p: Problem| p.response(&id))
}

pub(super) async fn quarantine(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    quarantine_item(&app, &id, &key, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}

async fn quarantine_item(
    app: &App,
    id: &RequestId,
    key: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "knowledge.quarantine").await?;
    let key = uuid_param("knowledgeId", key)?;
    let expected = write::expected(req.headers())?;
    let obj = input::object(&req)?;
    let mut errors = vec![];
    let reason = input::text(obj.get("reason"), "reason", 1, 1000, &mut errors);
    input::check_keys(obj, &["reason"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let reason = reason.ok_or(Problem::Internal)?.to_owned();
    quarantine_lock(&mut ctx.tx, &ctx.tenant, true).await?;
    let row: Option<(String, i32)> = sqlx::query_as(
        "SELECT company_id::text, version FROM knowledge_items WHERE id=$1::text::uuid FOR UPDATE",
    )
    .bind(&key)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    let (company, version) = row.ok_or(Problem::Missing)?;
    if i64::from(version) != expected {
        return Err(STALE);
    }
    let done: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM knowledge_quarantines WHERE knowledge_item_id=$1::text::uuid)",
    )
    .bind(&key)
    .fetch_one(&mut *ctx.tx)
    .await?;
    if done {
        return Err(Problem::CodedConflict(
            "knowledge_quarantined",
            "This version is already quarantined; nothing was recorded.".into(),
            None,
        ));
    }
    let quarantine: String = sqlx::query_scalar("INSERT INTO knowledge_quarantines (tenant_id,company_id,knowledge_item_id,reason,quarantined_by)
        VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5::text::uuid) RETURNING id::text")
        .bind(&ctx.tenant).bind(&company).bind(&key).bind(&reason).bind(&ctx.user)
        .fetch_one(&mut *ctx.tx).await?;
    audit(
        &mut ctx,
        id,
        &key,
        "knowledge.quarantined",
        "KnowledgeItemQuarantined",
        json!({"reason":reason,"version":version,"quarantineId":quarantine}),
        json!({"knowledgeItemId":key,"companyId":company,"quarantineId":quarantine}),
    )
    .await?;
    let body = impact(&mut ctx, &key).await?;
    ctx.tx.commit().await?;
    Ok(write::versioned(body))
}

pub(super) async fn list_quarantines(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "knowledge.read").await?;
        let company = uuid_param("companyId", &key)?;
        ensure_company(&mut ctx.tx, &company).await?;
        let sql: &'static str = r#"SELECT coalesce(json_agg(json_build_object('id',q.id,'knowledgeId',k.id,'title',k.title,'kind',k.kind,
                'reason',q.reason,'quarantinedBy',q.quarantined_by,'quarantinedAt',to_char(q.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
                ORDER BY q.created_at DESC,q.id),'[]')::text
              FROM (SELECT * FROM knowledge_quarantines WHERE company_id=$1::text::uuid ORDER BY created_at DESC,id LIMIT 50) q
              JOIN knowledge_items k ON k.id=q.knowledge_item_id"#;
        let doc: String = sqlx::query_scalar(sql)
            .bind(&company)
            .fetch_one(&mut *ctx.tx)
            .await?;
        let mut items: Value = serde_json::from_str(&doc).map_err(|_| Problem::Internal)?;
        let members = members(&mut ctx.tx).await?;
        for item in items.as_array_mut().into_iter().flatten() {
            people(item, &[("quarantinedBy", "quarantinedBy")], &members, &ctx.user);
        }
        ctx.tx.commit().await?;
        Ok(Entity(json!({"companyId":company,"items":items})).into_response())
    }
    .await;
    result.unwrap_or_else(|p: Problem| p.response(&id))
}

// ------------------------------------------------------------------ reflection proposals

async fn proposal(ctx: &mut TenantScope, key: &str) -> Result<Value, Problem> {
    let sql: &'static str = r#"SELECT json_build_object('id',p.id,'companyId',p.company_id,'runId',p.run_id,'title',p.title,'body',p.body,
            'classification',p.classification,'state',p.state,'version',p.version,'createdBy',p.created_by,
            'createdAt',to_char(p.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'decidedBy',p.decided_by,
            'decidedAt',to_char(p.decided_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'decisionReason',p.decision_reason,
            'promotedItemId',p.promoted_item_id,
            'citations',coalesce((SELECT json_agg(json_build_object('knowledgeId',k.id,'title',k.title,'kind',k.kind,'status',k.status,
                'withheld',knowledge_withheld(k.tenant_id,k.id)) ORDER BY k.created_at,k.id)
                FROM knowledge_reflection_citations c JOIN knowledge_items k ON k.id=c.knowledge_item_id WHERE c.proposal_id=p.id),'[]')
        )::text FROM knowledge_reflection_proposals p WHERE p.id=$1::text::uuid"#;
    let doc: String = sqlx::query_scalar(sql)
        .bind(key)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
    let mut v: Value = serde_json::from_str(&doc).map_err(|_| Problem::Internal)?;
    let members = members(&mut ctx.tx).await?;
    people(
        &mut v,
        &[("createdBy", "createdBy"), ("decidedBy", "decidedBy")],
        &members,
        &ctx.user,
    );
    Ok(v)
}

pub(super) async fn propose(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    create_proposal(&app, &id, &key, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}

async fn create_proposal(
    app: &App,
    id: &RequestId,
    run: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "knowledge.write").await?;
    let run = uuid_param("runId", run)?;
    let obj = input::object(&req)?;
    let mut errors = vec![];
    let title = input::text(obj.get("title"), "title", 1, 300, &mut errors).map(str::to_owned);
    let body = input::text(obj.get("body"), "body", 1, 20000, &mut errors).map(str::to_owned);
    if obj.contains_key("classification") {
        input::choice(
            "classification",
            obj.get("classification"),
            &["public", "internal", "confidential", "restricted"],
            &mut errors,
        );
    }
    input::check_keys(obj, &["title", "body", "classification"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let data = Value::Object(obj.clone());
    let classification = obj
        .get("classification")
        .and_then(Value::as_str)
        .unwrap_or("internal")
        .to_owned();
    let idem = PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        req.uri().path(),
        &data,
    )?;
    if let Some((status, dto)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return Ok((status, write::versioned(dto)).into_response());
    }
    if classification == "restricted" && !restricted(&ctx) {
        return Err(Problem::ForbiddenDetail(
            "Only owners and admins can propose restricted knowledge.",
        ));
    }
    let r: Option<(String, String)> = sqlx::query_as(
        "SELECT company_id::text, state FROM agent_runs WHERE id=$1::text::uuid FOR SHARE",
    )
    .bind(&run)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    let (company, state) = r.ok_or(Problem::Missing)?;
    if matches!(state.as_str(), "queued" | "running") {
        return Err(Problem::CodedConflict(
            "reflection_unavailable",
            "A reflection can be proposed only from a finished run; nothing was recorded.".into(),
            None,
        ));
    }
    let key: String = sqlx::query_scalar("INSERT INTO knowledge_reflection_proposals (tenant_id,company_id,run_id,title,body,classification,created_by)
        VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6,$7::text::uuid) RETURNING id::text")
        .bind(&ctx.tenant).bind(&company).bind(&run).bind(&title).bind(&body).bind(&classification).bind(&ctx.user)
        .fetch_one(&mut *ctx.tx).await?;
    // Cites exactly the item versions this run received (its knowledge receipts).
    let cited = sqlx::query("INSERT INTO knowledge_reflection_citations (tenant_id,company_id,proposal_id,knowledge_item_id)
        SELECT DISTINCT r.tenant_id,r.company_id,$1::text::uuid,r.knowledge_item_id FROM knowledge_receipts r WHERE r.run_id=$2::text::uuid")
        .bind(&key).bind(&run).execute(&mut *ctx.tx).await?.rows_affected();
    change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &key,
        kind: "knowledge_reflection_proposal",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "knowledge.reflection_proposed",
        "KnowledgeReflectionProposed",
        json!({"runId":run,"citations":cited,"classification":classification}),
        json!({"proposalId":key,"companyId":company,"runId":run}),
    )
    .await?;
    let dto = proposal(&mut ctx, &key).await?;
    idem.store(&mut ctx.tx, &dto).await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, write::versioned(dto)).into_response())
}

pub(super) async fn list_proposals(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
    RawQuery(raw): RawQuery,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "knowledge.read").await?;
        let company = uuid_param("companyId", &key)?;
        let fields = query::fields(raw.as_deref().unwrap_or(""));
        let mut errors = vec![];
        if fields.contains_key("state") {
            input::choice(
                "state",
                fields.get("state"),
                &["proposed", "promoted", "rejected"],
                &mut errors,
            );
        }
        input::check_keys(&fields, &["state"], &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        ensure_company(&mut ctx.tx, &company).await?;
        let ids: Vec<String> = sqlx::query_scalar(
            "SELECT id::text FROM knowledge_reflection_proposals WHERE company_id=$1::text::uuid
               AND ($2::text IS NULL OR state=$2) ORDER BY created_at DESC,id LIMIT 50",
        )
        .bind(&company)
        .bind(fields.get("state").and_then(Value::as_str))
        .fetch_all(&mut *ctx.tx)
        .await?;
        let mut items = Vec::with_capacity(ids.len());
        for key in &ids {
            items.push(proposal(&mut ctx, key).await?);
        }
        ctx.tx.commit().await?;
        Ok(Entity(json!({"companyId":company,"items":items})).into_response())
    }
    .await;
    result.unwrap_or_else(|p: Problem| p.response(&id))
}

pub(super) async fn decide(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    decide_proposal(&app, &id, &key, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}

async fn decide_proposal(
    app: &App,
    id: &RequestId,
    key: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "knowledge.write").await?;
    let key = uuid_param("proposalId", key)?;
    let expected = write::expected(req.headers())?;
    let obj = input::object(&req)?;
    let mut errors = vec![];
    input::choice(
        "decision",
        obj.get("decision"),
        &["promote", "reject"],
        &mut errors,
    );
    let reason = if obj.get("reason").is_some_and(|v| !v.is_null()) {
        input::text(obj.get("reason"), "reason", 1, 1000, &mut errors).map(str::to_owned)
    } else {
        None
    };
    input::check_keys(obj, &["decision", "reason"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let promote = obj.get("decision").and_then(Value::as_str) == Some("promote");
    let row: Option<(String, String, String, i32)> = sqlx::query_as(
        "SELECT company_id::text, run_id::text, state, version FROM knowledge_reflection_proposals WHERE id=$1::text::uuid FOR UPDATE",
    )
    .bind(&key)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    let (company, run, state, version) = row.ok_or(Problem::Missing)?;
    if i64::from(version) != expected {
        return Err(STALE_PROPOSAL);
    }
    if state != "proposed" {
        return Err(Problem::CodedConflict(
            "reflection_decided",
            format!("This proposal was already {state}; nothing was recorded."),
            None,
        ));
    }
    let item = if promote {
        // Serialized with quarantines; then re-check every cited version and its ancestry.
        quarantine_lock(&mut ctx.tx, &ctx.tenant, false).await?;
        let withheld: bool = sqlx::query_scalar("SELECT coalesce(bool_or(knowledge_withheld(tenant_id,knowledge_item_id)),false) FROM knowledge_reflection_citations WHERE proposal_id=$1::text::uuid")
            .bind(&key).fetch_one(&mut *ctx.tx).await?;
        if withheld {
            return Err(Problem::CodedConflict(
                "knowledge_quarantined",
                "A version this proposal cites is quarantined or derived from quarantined knowledge; nothing was promoted.".into(),
                None,
            ));
        }
        let item: String = sqlx::query_scalar("INSERT INTO knowledge_items (tenant_id,company_id,scope_type,scope_id,kind,title,body,source_type,source_uri,classification,author_type,author_id)
            SELECT p.tenant_id,p.company_id,'company',p.company_id,'summary',p.title,p.body,'run_output','/v1/agent-runs/'||p.run_id::text,p.classification,'human',$2::text::uuid
              FROM knowledge_reflection_proposals p WHERE p.id=$1::text::uuid RETURNING id::text")
            .bind(&key).bind(&ctx.user).fetch_one(&mut *ctx.tx).await?;
        sqlx::query("INSERT INTO knowledge_derivations (tenant_id,company_id,derived_item_id,source_item_id,via)
            SELECT tenant_id,company_id,$2::text::uuid,knowledge_item_id,'reflection' FROM knowledge_reflection_citations WHERE proposal_id=$1::text::uuid")
            .bind(&key).bind(&item).execute(&mut *ctx.tx).await?;
        audit(
            &mut ctx,
            id,
            &item,
            "knowledge.created",
            "KnowledgeItemCreated",
            json!({"companyId":company,"kind":"summary","sourceType":"run_output","reflectionProposalId":key}),
            json!({"knowledgeItemId":item,"companyId":company,"kind":"summary"}),
        )
        .await?;
        Some(item)
    } else {
        None
    };
    let next: i32 = sqlx::query_scalar("UPDATE knowledge_reflection_proposals SET state=$2,decided_by=$3::text::uuid,decided_at=clock_timestamp(),decision_reason=$4,promoted_item_id=$5::text::uuid
        WHERE id=$1::text::uuid AND version=$6 RETURNING version")
        .bind(&key).bind(if promote {"promoted"} else {"rejected"}).bind(&ctx.user).bind(&reason).bind(&item).bind(version)
        .fetch_optional(&mut *ctx.tx).await?.ok_or(STALE_PROPOSAL)?;
    change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &key,
        kind: "knowledge_reflection_proposal",
        version: next,
    }
    .record(
        &mut ctx.tx,
        if promote {
            "knowledge.reflection_promoted"
        } else {
            "knowledge.reflection_rejected"
        },
        "KnowledgeReflectionDecided",
        json!({"runId":run,"decision":if promote {"promote"} else {"reject"},"reason":reason,"knowledgeItemId":item}),
        json!({"proposalId":key,"companyId":company,"knowledgeItemId":item}),
    )
    .await?;
    let dto = proposal(&mut ctx, &key).await?;
    ctx.tx.commit().await?;
    Ok(write::versioned(dto))
}
