//! `GET /v1/agent-runs/{run_id}/web-retrievals[/{tool_seq}]` (`run.read`; the run's RLS decides
//! visibility, so another tenant's run is not found).
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    resources::{TenantScope, scope, uuid_param},
};
use axum::{
    extract::{Extension, Path, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::Row;
use std::collections::{BTreeMap, BTreeSet};

/// Days a retrieved snippet stays readable (DECISIONS.md §2: search snippets follow the 30-day
/// conversation retention). After that the receipt remains without the excerpt.
pub(super) const EXCERPT_DAYS: i32 = 30;
const ANSWER_MAX: usize = 4_000;
const MOST: i64 = 200;
const INSPECTION: &str = "No isolated page renderer is qualified, so pages are not opened or inspected; each source is an ordinary external link.";

const EVENTS: &str = r#"SELECT seq, type, payload::text AS payload,
    to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created,
    created_at < now() - make_interval(days => $3) AS expired
    FROM run_events
   WHERE tenant_id=$1::text::uuid AND run_id=$2::text::uuid AND payload->>'tool'='web_search'
     AND type IN ('TOOL_REQUESTED','TOOL_REJECTED','TOOL_SUCCEEDED','TOOL_FAILED')
   ORDER BY seq LIMIT $4"#;

fn clip(s: &str, n: usize) -> String {
    String::from_utf16_lossy(&s.encode_utf16().take(n).collect::<Vec<_>>())
}

fn blank(tool_seq: i64) -> Value {
    json!({"toolSeq":tool_seq,"eventSeq":tool_seq,"state":"incomplete","requestedAt":null,
        "outcome":null,"adapter":null,"connector":null,"connectorName":null,"connectionId":null,
        "query":null,"bounds":null,"destination":null,"requested":false,"status":null,
        "retrievedAt":null,"responseSha256":null,"credentialPath":null,"brokerReceiptId":null,
        "charge":"unknown","dropped":0,"error":null,"evidence":"current","citations":[]})
}

/// Copies the receipt's known fields; anything else on the event is not part of the contract.
fn merge(item: &mut Value, receipt: &Value, expired: bool) {
    for key in [
        "outcome",
        "adapter",
        "connector",
        "connectorName",
        "connectionId",
        "query",
        "destination",
        "requested",
        "status",
        "retrievedAt",
        "responseSha256",
        "credentialPath",
        "brokerReceiptId",
        "charge",
        "dropped",
    ] {
        if !receipt[key].is_null() {
            item[key] = receipt[key].clone();
        }
    }
    let b = &receipt["bounds"];
    if b.is_object() {
        item["bounds"] = json!({"maxResults":b["maxResults"],"maxBytes":b["maxBytes"],"timeoutMs":b["timeoutMs"]});
    }
    item["evidence"] = if expired { "expired" } else { "current" }.into();
    item["citations"] = receipt["citations"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|c| {
            json!({"ref":c["ref"],"rank":c["rank"],"kind":c["kind"],"title":c["title"],"url":c["url"],
                   "excerpt":if expired { Value::Null } else { c["excerpt"].clone() }})
        })
        .collect();
}

pub(super) fn assemble(rows: &[(i64, String, Value, String, bool)]) -> Vec<Value> {
    let mut items: BTreeMap<i64, Value> = BTreeMap::new();
    for (seq, kind, payload, created, expired) in rows {
        let (tool_seq, state) = match kind.as_str() {
            "TOOL_REQUESTED" => (*seq, None),
            "TOOL_REJECTED" => (seq - 1, Some("rejected")),
            "TOOL_SUCCEEDED" => (seq - 2, Some("succeeded")),
            _ => (seq - 2, Some("failed")),
        };
        let item = items.entry(tool_seq).or_insert_with(|| blank(tool_seq));
        let Some(state) = state else {
            item["requestedAt"] = created.clone().into();
            continue;
        };
        item["state"] = state.into();
        item["eventSeq"] = (*seq).into();
        match state {
            "rejected" => {
                item["outcome"] = "not_permitted".into();
                item["error"] = payload["reason"].clone();
            }
            _ => {
                if payload["webRetrieval"].is_object() {
                    merge(item, &payload["webRetrieval"], *expired);
                } else {
                    item["outcome"] = "unrecorded".into();
                }
                if state == "failed" {
                    item["error"] = payload["error"].clone();
                }
            }
        }
    }
    items.into_values().collect()
}

/// The `[n]` citation numbers an answer uses, split into ones a retrieval recorded and others.
pub(super) fn cited(text: &str, known: &BTreeSet<i64>) -> (Vec<i64>, Vec<i64>) {
    let mut used = BTreeSet::new();
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'[' {
            let digits: String = text[i + 1..]
                .chars()
                .take_while(char::is_ascii_digit)
                .take(4)
                .collect();
            if !digits.is_empty()
                && digits.len() <= 3
                && text[i + 1 + digits.len()..].starts_with(']')
            {
                used.insert(digits.parse::<i64>().unwrap_or(0));
            }
        }
        i += 1;
    }
    used.into_iter().partition(|n| known.contains(n))
}

pub(in crate::resources) async fn retrievals(ctx: &mut TenantScope, run: &str) -> Result<(Value, Vec<Value>), Problem> {
    let r = sqlx::query(
        "SELECT company_id::text AS company, state, output FROM agent_runs WHERE tenant_id=$1::text::uuid AND id=$2::text::uuid",
    )
    .bind(&ctx.tenant)
    .bind(run)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    let rows = sqlx::query(EVENTS)
        .bind(&ctx.tenant)
        .bind(run)
        .bind(EXCERPT_DAYS)
        .bind(MOST * 3)
        .fetch_all(&mut *ctx.tx)
        .await?;
    let mut parsed = Vec::with_capacity(rows.len());
    for row in &rows {
        let payload: Value =
            serde_json::from_str(row.try_get("payload")?).map_err(|_| Problem::Internal)?;
        parsed.push((
            i64::from(row.try_get::<i32, _>("seq")?),
            row.try_get::<String, _>("type")?,
            payload,
            row.try_get::<String, _>("created")?,
            row.try_get::<bool, _>("expired")?,
        ));
    }
    let items: Vec<Value> = assemble(&parsed).into_iter().take(MOST as usize).collect();
    let company: String = r.try_get("company")?;
    let state: String = r.try_get("state")?;
    let output: Option<String> = r.try_get("output")?;
    let known: BTreeSet<i64> = items
        .iter()
        .flat_map(|i| i["citations"].as_array().cloned().unwrap_or_default())
        .filter_map(|c| c["ref"].as_i64())
        .collect();
    let answer = match output.filter(|o| !o.trim().is_empty() && !items.is_empty()) {
        Some(text) => {
            let (refs, unknown) = cited(&text, &known);
            json!({"text":clip(&text, ANSWER_MAX),"truncated":text.encode_utf16().count() > ANSWER_MAX,
                   "citedRefs":refs,"unknownRefs":unknown})
        }
        None => Value::Null,
    };
    Ok((
        json!({"runId":run,"companyId":company,"runState":state,"answer":answer,
               "excerptRetentionDays":EXCERPT_DAYS,
               "inspection":{"available":false,"reason":INSPECTION}}),
        items,
    ))
}

pub(super) async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(run): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "run.read").await?;
        let run = uuid_param("runId", &run)?;
        let (mut dto, items) = retrievals(&mut ctx, &run).await?;
        ctx.tx.commit().await?;
        dto["items"] = Value::Array(items);
        Ok(Entity(dto).into_response())
    }
    .await;
    result.unwrap_or_else(|p: Problem| p.response(&id))
}

pub(super) async fn one(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((run, seq)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "run.read").await?;
        let run = uuid_param("runId", &run)?;
        let seq: i64 = seq
            .parse()
            .ok()
            .filter(|n| (1..=2_147_483_647).contains(n) && !seq.starts_with('0'))
            .ok_or_else(|| {
                Problem::ValidationDetail(
                    "toolSeq must be a positive whole number".into(),
                    json!([{"path":"toolSeq","message":"must be a positive whole number"}]),
                )
            })?;
        let (mut dto, items) = retrievals(&mut ctx, &run).await?;
        ctx.tx.commit().await?;
        let item = items
            .into_iter()
            .find(|i| i["toolSeq"] == seq)
            .ok_or(Problem::Missing)?;
        let refs: BTreeSet<i64> = item["citations"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|c| c["ref"].as_i64())
            .collect();
        if let Some(a) = dto["answer"].as_object_mut() {
            let used: Vec<i64> = a["citedRefs"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_i64)
                .filter(|n| refs.contains(n))
                .collect();
            a.insert("citedRefs".into(), json!(used));
        }
        dto["retrieval"] = item;
        Ok(Entity(dto).into_response())
    }
    .await;
    result.unwrap_or_else(|p: Problem| p.response(&id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pairs_events_by_tool_sequence() {
        let receipt = json!({"webRetrieval":{"outcome":"ok","query":"q","connector":"web",
            "bounds":{"maxResults":3,"maxBytes":1,"timeoutMs":2,"extra":true},"secret":"x",
            "citations":[{"ref":1,"rank":1,"kind":"search_snippet","title":"T","url":"https://a/","excerpt":"E"}]}});
        let rows = vec![
            (4, "TOOL_REQUESTED".into(), json!({}), "t1".into(), false),
            (
                6,
                "TOOL_SUCCEEDED".into(),
                receipt.clone(),
                "t2".into(),
                false,
            ),
            (8, "TOOL_REQUESTED".into(), json!({}), "t3".into(), false),
            (
                9,
                "TOOL_REJECTED".into(),
                json!({"reason":"no"}),
                "t4".into(),
                false,
            ),
            (12, "TOOL_REQUESTED".into(), json!({}), "t5".into(), true),
            (14, "TOOL_SUCCEEDED".into(), receipt, "t6".into(), true),
            (20, "TOOL_REQUESTED".into(), json!({}), "t7".into(), false),
        ];
        let items = assemble(&rows);
        assert_eq!(items.len(), 4);
        assert_eq!(items[0]["state"], "succeeded");
        assert_eq!(items[0]["toolSeq"], 4);
        assert_eq!(items[0]["eventSeq"], 6);
        assert!(items[0].get("secret").is_none());
        assert!(items[0]["bounds"].get("extra").is_none());
        assert_eq!(items[0]["citations"][0]["excerpt"], "E");
        assert_eq!(items[1]["outcome"], "not_permitted");
        assert_eq!(items[2]["evidence"], "expired");
        assert_eq!(items[2]["citations"][0]["excerpt"], Value::Null);
        assert_eq!(items[3]["state"], "incomplete");
    }

    #[test]
    fn finds_the_citation_numbers_an_answer_uses() {
        let known = BTreeSet::from([1, 2]);
        assert_eq!(
            cited("A [1], b [2][2] and [7]; not [x] or [1234] or [ 3]", &known),
            (vec![1, 2], vec![7])
        );
        assert_eq!(cited("é [1]", &known), (vec![1], vec![]));
    }
}
