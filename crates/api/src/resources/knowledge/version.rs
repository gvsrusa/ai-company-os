use super::*;

const STALE: Problem = Problem::PreconditionFailed(
    "The knowledge item changed since you loaded it. Reload and retry.",
    None,
);

enum Correction {
    Edit(Value),
    Invalidate(String),
}

pub(super) async fn update(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    correct(&app, &id, &key, req, false)
        .await
        .unwrap_or_else(|p| p.response(&id))
}
pub(super) async fn invalidate(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    correct(&app, &id, &key, req, true)
        .await
        .unwrap_or_else(|p| p.response(&id))
}

async fn correct(
    app: &App,
    id: &RequestId,
    key: &str,
    req: Request,
    invalidate: bool,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "knowledge.write").await?;
    let key = uuid_param("knowledgeId", key)?;
    let expected = write::expected(req.headers())?;
    let change = if invalidate {
        let obj = input::object(&req)?;
        let mut errors = vec![];
        let reason = input::text(obj.get("reason"), "reason", 1, 1000, &mut errors);
        input::check_keys(obj, &["reason"], &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        Correction::Invalidate(reason.ok_or(Problem::Internal)?.to_owned())
    } else {
        Correction::Edit(fields::write_fields(&req, false)?)
    };
    // An acceptance can hold this same row FOR SHARE. Sample the correction clock after locking.
    sqlx::query("SELECT 1 FROM knowledge_items WHERE id=$1::text::uuid FOR UPDATE")
        .bind(&key)
        .fetch_optional(&mut *ctx.tx)
        .await?;
    let now = Utc::now().timestamp_millis();
    let cur = item(&mut ctx, &key, now).await?;
    if cur["version"].as_i64() != Some(expected) {
        return Err(STALE);
    }
    let status = cur["freshness"]["status"]
        .as_str()
        .ok_or(Problem::Internal)?;
    if matches!(status, "invalidated" | "superseded") {
        return Err(Problem::LifecycleConflict(if invalidate {
            format!("This item is already {status}.")
        } else {
            format!("This item is {status} and can no longer change.")
        }));
    }
    let result_key = match change {
        Correction::Invalidate(reason) => {
            let version:i32=sqlx::query_scalar("UPDATE knowledge_items SET status='invalidated',invalidation_reason=$2,invalidated_by=$3::text::uuid,invalidated_at=clock_timestamp() WHERE id=$1::text::uuid AND version=$4::bigint RETURNING version")
                .bind(&key).bind(&reason).bind(&ctx.user).bind(expected).fetch_optional(&mut *ctx.tx).await?.ok_or(STALE)?;
            audit(
                &mut ctx,
                id,
                &key,
                "knowledge.invalidated",
                "KnowledgeItemInvalidated",
                json!({"reason":reason,"fromVersion":expected,"toVersion":version}),
                json!({"knowledgeItemId":key,"companyId":cur["companyId"]}),
            )
            .await?;
            key
        }
        Correction::Edit(patch) => supersede(&mut ctx, id, &cur, &patch, now).await?,
    };
    let dto = item(&mut ctx, &result_key, now).await?;
    ctx.tx.commit().await?;
    Ok(write::versioned(dto))
}

async fn supersede(
    ctx: &mut TenantScope,
    id: &RequestId,
    cur: &Value,
    patch: &Value,
    now: i64,
) -> Result<String, Problem> {
    let key = cur["id"].as_str().ok_or(Problem::Internal)?;
    let company = cur["companyId"].as_str().ok_or(Problem::Internal)?;
    let expected = cur["version"].as_i64().ok_or(Problem::Internal)?;
    let mut body = cur["provenance"].clone();
    for k in [
        "scopeType",
        "scopeId",
        "kind",
        "title",
        "body",
        "classification",
    ] {
        body[k] = cur[k].clone();
    }
    body["validUntil"] = cur["freshness"]["validUntil"].clone();
    let source_changed = ["sourceType", "sourceUri", "sourceRevision"]
        .iter()
        .any(|&k| patch.get(k).is_some_and(|v| v != &body[k]));
    if source_changed {
        body["capturedAt"] = Value::Null;
    }
    let edits = patch.as_object().ok_or(Problem::Internal)?;
    for (k, v) in edits {
        body[k] = v.clone();
    }
    let next = insert(ctx, company, &body, now, Some(&cur["origin"])).await?;
    sqlx::query("INSERT INTO knowledge_evidence (tenant_id,company_id,knowledge_item_id,evidence_id) SELECT tenant_id,company_id,$2::text::uuid,evidence_id FROM knowledge_evidence WHERE knowledge_item_id=$1::text::uuid").bind(key).bind(&next).execute(&mut *ctx.tx).await?;
    let count=sqlx::query("UPDATE knowledge_items SET status='superseded',superseded_by=$2::text::uuid WHERE id=$1::text::uuid AND version=$3::bigint").bind(key).bind(&next).bind(expected).execute(&mut *ctx.tx).await?.rows_affected();
    if count != 1 {
        return Err(STALE);
    }
    audit(
        ctx,
        id,
        &next,
        "knowledge.superseded",
        "KnowledgeItemSuperseded",
        json!({"supersedes":key,"changed":edits.keys().collect::<Vec<_>>(),"fromVersion":expected}),
        json!({"knowledgeItemId":next,"supersedes":key,"companyId":company,"kind":body["kind"]}),
    )
    .await?;
    Ok(next)
}
