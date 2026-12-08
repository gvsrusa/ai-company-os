mod approval;
mod basic;
mod checks;
mod evidence;
mod execute;
mod integrations;
mod knowledge;
mod message;
mod pages;
mod record;
mod request;
mod web_search;
use super::{RunActivities, Tx, pool_job::fence_error, rejected};
use aicos_api_core::envelope::WorkEnvelope;
use ring::digest::{SHA256, digest};
use serde_json::{Value, json};
use temporalio_sdk::activities::ActivityError;
#[derive(Debug)]
pub(super) enum ToolError {
    Input(String),
    Invalid(String),
    /// An input-level refusal that records structured fields on its TOOL_FAILED event.
    Outcome(String, Value),
    Activity(ActivityError),
}
impl ToolError {
    fn input(s: impl Into<String>) -> Self {
        Self::Input(s.into())
    }
    fn invalid(s: impl Into<String>) -> Self {
        Self::Invalid(s.into())
    }
    fn fatal(s: impl Into<String>) -> Self {
        Self::Activity(rejected("ToolFailed", s))
    }
}
impl From<sqlx::Error> for ToolError {
    fn from(e: sqlx::Error) -> Self {
        Self::Activity(fence_error(e))
    }
}
impl From<ActivityError> for ToolError {
    fn from(e: ActivityError) -> Self {
        Self::Activity(e)
    }
}
type ToolResult<T> = std::result::Result<T, ToolError>;
pub(super) struct Output {
    data: Value,
    extra: Value,
    receipts: Vec<Value>,
}
impl Output {
    fn new(data: Value) -> Self {
        Self::event(data, json!({}))
    }
    fn event(data: Value, extra: Value) -> Self {
        Self {
            data,
            extra,
            receipts: Vec::new(),
        }
    }
}
pub(crate) type Result<T> = std::result::Result<T, ActivityError>;
/// A bounded preview of a tool's arguments or result for its run event.
pub(super) fn preview(s: &str) -> String {
    message::preview(s)
}
pub(super) fn digest_hex(bytes: &[u8]) -> String {
    hex::encode(digest(&SHA256, bytes))
}
pub(crate) async fn authorize_effect(
    host: &RunActivities,
    scope: &WorkEnvelope,
    kind: &str,
    seq: i32,
    name: &str,
) -> Result<()> {
    let mut tx = host.transaction(scope).await?;
    let name: String = name
        .chars()
        .take(64)
        .map(|c| {
            if c.is_ascii_alphanumeric() || "_.:-".contains(c) {
                c
            } else {
                '_'
            }
        })
        .collect();
    let run = scope.run_id.as_str();
    let exists:bool=sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM run_effect_authorizations WHERE run_id=$1::text::uuid AND kind=$2 AND seq=$3)")
        .bind(run).bind(kind).bind(seq).fetch_one(&mut *tx).await?;
    if !exists {
        let company: Option<String> =
            sqlx::query_scalar("SELECT company_id::text FROM agent_runs WHERE id=$1::text::uuid")
                .bind(run)
                .fetch_optional(&mut *tx)
                .await?;
        let company =
            company.ok_or_else(|| rejected("RunNotFound", "run not found for this envelope"))?;
        sqlx::query("INSERT INTO run_effect_authorizations(tenant_id,company_id,run_id,kind,seq,name) VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6) ON CONFLICT DO NOTHING")
            .bind(&scope.tenant_id).bind(company).bind(run).bind(kind).bind(seq).bind(if name.is_empty(){"tool"}else{&name}).execute(&mut *tx).await.map_err(fence_error)?;
    }
    tx.commit().await.map_err(fence_error)?;
    Ok(())
}
pub(crate) async fn artifact(
    tx: &mut Tx,
    scope: &WorkEnvelope,
    company: &str,
    kind: &str,
    mime: &str,
    text: &str,
) -> Result<Value> {
    let bytes = text.as_bytes();
    let sha = format!("sha256:{}", digest_hex(bytes));
    let id:String=sqlx::query_scalar("INSERT INTO artifacts (tenant_id,company_id,run_id,kind,content_type,sha256,size_bytes,bytes) VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6,$7,$8) RETURNING id::text")
        .bind(&scope.tenant_id).bind(company).bind(&scope.run_id).bind(kind).bind(mime).bind(&sha).bind(bytes.len() as i64).bind(bytes).fetch_one(&mut **tx).await?;
    Ok(json!({"id":id,"sha256":sha}))
}
