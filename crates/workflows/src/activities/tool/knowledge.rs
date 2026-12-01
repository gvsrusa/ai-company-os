use super::super::Tx;
use super::{Output, ToolError, ToolResult};
use aicos_api_core::envelope::WorkEnvelope;
use chrono::Utc;
use serde_json::{Value, json};
fn option<'a>(a: &'a Value, k: &str, allowed: &[&str]) -> ToolResult<Option<&'a str>> {
    if a[k].is_null() || a[k] == "" {
        return Ok(None);
    }
    a[k].as_str()
        .filter(|s| allowed.contains(s))
        .map(Some)
        .ok_or_else(|| ToolError::input(format!("{k} must be one of {}", allowed.join(", "))))
}
fn item(v: &Value) -> Value {
    let text = v["excerpt"].as_str().unwrap_or("");
    let mut body = text
        .chars()
        .scan(0, |n, c| {
            *n += c.len_utf16();
            (*n <= 2000).then_some(c)
        })
        .collect::<String>();
    if body.len() < text.len() {
        body.push('…')
    }
    // PostgreSQL jsonb orders nested keys differently from the original search projection.
    // Reconstruct both replies in the same order so a retried activity returns identical bytes.
    let provenance = &v["provenance"];
    let freshness = &v["freshness"];
    json!({"id":v["id"],"kind":v["kind"],"title":v["title"],"body":body,
        "scope":{"type":v["scopeType"],"id":v["scopeId"]},"classification":v["classification"],
        "provenance":{"sourceType":provenance["sourceType"],"sourceUri":provenance["sourceUri"],
            "sourceRevision":provenance["sourceRevision"],"capturedAt":provenance["capturedAt"]},
        "freshness":{"status":freshness["status"],"ageDays":freshness["ageDays"],
            "validUntil":freshness["validUntil"],"isExpired":freshness["isExpired"]}})
}
pub(super) async fn run(
    tx: &mut Tx,
    scope: &WorkEnvelope,
    company: &str,
    seq: i32,
    args: &Value,
) -> ToolResult<Output> {
    let old:Option<Value>=sqlx::query_scalar("SELECT CASE WHEN type='TOOL_SUCCEEDED' THEN payload ELSE '{}'::jsonb END FROM run_events WHERE tenant_id=$1::text::uuid AND run_id=$2::text::uuid AND seq=$3").bind(&scope.tenant_id).bind(&scope.run_id).bind(seq).fetch_optional(&mut **tx).await?;
    if let Some(truncated) = old
        .as_ref()
        .and_then(|m| m.pointer("/knowledgeReceipts/truncated"))
        .and_then(Value::as_bool)
    {
        let rows:Vec<Value>=sqlx::query_scalar("SELECT jsonb_build_object('id',k.id,'kind',k.kind,'title',k.title,'excerpt',k.body,'scopeType',k.scope_type,'scopeId',k.scope_id,'classification',k.classification,'provenance',jsonb_build_object('sourceType',k.source_type,'sourceUri',k.source_uri,'sourceRevision',k.source_revision,'capturedAt',to_char(k.captured_at at time zone 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')),'freshness',jsonb_build_object('status',r.item_status,'ageDays',r.age_days,'validUntil',to_char(k.valid_until at time zone 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),'isExpired',r.expired)) FROM knowledge_receipts r JOIN knowledge_items k ON k.id=r.knowledge_item_id AND k.tenant_id=r.tenant_id WHERE r.tenant_id=$1::text::uuid AND r.run_id=$2::text::uuid AND r.event_seq=$3 ORDER BY r.position").bind(&scope.tenant_id).bind(&scope.run_id).bind(seq).fetch_all(&mut **tx).await?;
        return Ok(Output::new(
            json!({"coverage":"recorded_knowledge_only","truncated":truncated,"items":rows.iter().map(item).collect::<Vec<_>>()}),
        ));
    }
    let q = args["query"].as_str().unwrap_or("").trim();
    if !(2..=200).contains(&q.encode_utf16().count()) {
        return Err(ToolError::input("query must be 2-200 characters"));
    }
    let kind = option(args, "kind", &["fact", "decision", "summary", "inference"])?;
    let scope_type = option(
        args,
        "scopeType",
        &["company", "project", "agent", "application"],
    )?;
    let raw: Vec<String> = sqlx::query_scalar(include_str!(
        "../../../../api/src/resources/knowledge/search.sql"
    ))
    .bind(company)
    .bind(false)
    .bind(Utc::now().timestamp_millis())
    .bind(q)
    .bind(scope_type)
    .bind(None::<&str>)
    .bind(kind)
    .bind(None::<&str>)
    .bind(11i64)
    .fetch_all(&mut **tx)
    .await?;
    let truncated = raw.len() > 10;
    let rows: Vec<Value> = raw
        .iter()
        .take(10)
        .map(|r| serde_json::from_str(r))
        .collect::<std::result::Result<_, _>>()
        .map_err(|e| ToolError::fatal(e.to_string()))?;
    let mut result = Output::event(
        json!({"coverage":"recorded_knowledge_only","truncated":truncated,"items":rows.iter().map(item).collect::<Vec<_>>()}),
        json!({"knowledgeReceipts":{"truncated":truncated}}),
    );
    if old.is_none() {
        result.receipts = rows
    }
    Ok(result)
}
pub(super) async fn receipts(
    tx: &mut Tx,
    scope: &WorkEnvelope,
    company: &str,
    seq: i32,
    rows: &[Value],
) -> ToolResult<()> {
    for (i, v) in rows.iter().enumerate() {
        let f = &v["freshness"];
        sqlx::query("INSERT INTO knowledge_receipts(tenant_id,company_id,run_id,event_seq,position,knowledge_item_id,item_status,age_days,expired) VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6::text::uuid,$7,$8,$9) ON CONFLICT DO NOTHING")
        .bind(&scope.tenant_id).bind(company).bind(&scope.run_id).bind(seq).bind((i+1) as i32).bind(v["id"].as_str()).bind(f["status"].as_str()).bind(f["ageDays"].as_i64().unwrap_or(0) as i32).bind(f["isExpired"].as_bool().unwrap_or(false)).execute(&mut **tx).await?;
    }
    Ok(())
}
