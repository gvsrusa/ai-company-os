use super::{
    TenantScope,
    events::{PAGE_SIZE, event},
};
use crate::http::Problem;
use serde_json::{Value, json};
use std::collections::HashMap;

fn cited(object: &Value) -> Vec<Value> {
    let mut out = Vec::new();
    for value in object["seqs"].as_array().into_iter().flatten() {
        if value.as_f64().is_some_and(|n| n >= 0.0 && n.fract() == 0.0)
            && !out.iter().any(|n: &Value| n.as_f64() == value.as_f64())
        {
            out.push(value.clone());
            if out.len() == 50 {
                break;
            }
        }
    }
    out
}

pub(super) async fn read(ctx: &mut TenantScope, run: &str) -> Result<Value, Problem> {
    let (count,last):(i64,Option<i32>)=sqlx::query_as("SELECT count(*), max(seq) FROM run_events WHERE tenant_id=$1::text::uuid AND run_id=$2::text::uuid")
        .bind(&ctx.tenant).bind(run).fetch_one(&mut *ctx.tx).await?;
    let rows = sqlx::query(include_str!("evidence.sql"))
        .bind(&ctx.tenant)
        .bind(run)
        .fetch_all(&mut *ctx.tx)
        .await?;
    let events = rows.iter().map(event).collect::<Result<Vec<_>, _>>()?;
    let mut wanted: Vec<i32> = events
        .iter()
        .filter_map(|e| i32::try_from(e["seq"].as_i64()?).ok())
        .collect();
    let terminal = events.iter().find(|e| {
        matches!(
            e["type"].as_str(),
            Some("RUN_COMPLETED" | "RUN_FAILED" | "RUN_CANCELLED" | "BUDGET_EXHAUSTED")
        )
    });
    let repeated = terminal
        .filter(|e| e["type"] == "RUN_FAILED")
        .map(|e| &e["payload"]["repeatedRefusal"])
        .filter(|v| match v {
            Value::Null => false,
            Value::Bool(b) => *b,
            Value::String(s) => !s.is_empty(),
            Value::Number(n) => n.as_f64() != Some(0.0),
            _ => true,
        });
    let read = terminal
        .map(|e| &e["payload"]["repeatedRead"])
        .filter(|v| v.is_object() || v.is_array());
    let refused = repeated.map(cited).unwrap_or_default();
    let reads = read.map(cited).unwrap_or_default();
    wanted.extend(refused.iter().chain(&reads).filter_map(|s| {
        s.as_f64()
            .filter(|n| *n <= i32::MAX as f64)
            .map(|n| n as i32)
    }));
    let mut places = HashMap::new();
    if !wanted.is_empty() {
        let positions:Vec<(i32,i64,i32)>=sqlx::query_as(
            "WITH ranked AS MATERIALIZED (SELECT seq,row_number() OVER (ORDER BY seq) AS pos FROM run_events WHERE tenant_id=$1::text::uuid AND run_id=$2::text::uuid)
             SELECT r.seq,r.pos,coalesce(b.seq,-1) FROM ranked r LEFT JOIN ranked b ON b.pos=((r.pos-1)/$4)*$4 WHERE r.seq=ANY($3)")
            .bind(&ctx.tenant).bind(run).bind(&wanted).bind(PAGE_SIZE).fetch_all(&mut *ctx.tx).await?;
        for (seq, pos, after) in positions {
            places.insert(seq, json!({"seq":seq,"position":pos,"pageAfter":after}));
        }
    }
    let place = |seq: &Value| {
        seq.as_f64()
            .filter(|n| *n <= i32::MAX as f64)
            .and_then(|n| places.get(&(n as i32)))
    };
    let with_place = |e: &Value| json!({"event":e,"place":place(&e["seq"])});
    let citations = |seqs: &[Value]| {
        seqs.iter()
            .map(|s| json!({"seq":s,"place":place(s)}))
            .collect::<Vec<_>>()
    };
    let by_type = |kind: &str| events.iter().find(|e| e["type"] == kind).map(with_place);
    Ok(json!({
        "pageSize":PAGE_SIZE,"eventCount":count,"lastSeq":last,
        "testReports":events.iter().filter(|e|e["type"]=="SANDBOX_EXECUTED").map(with_place).collect::<Vec<_>>(),
        "conflict":by_type("PUBLICATION_CONFLICT"),"terminal":terminal.map(with_place),
        "refusal":repeated.map(|r|json!({"tool":r["tool"].as_str(),"code":r["code"].as_str(),"cited":citations(&refused)})),
        "withheld":by_type("PUBLICATION_WITHHELD"),"repeatedRead":read.map(|r|json!({"path":r["path"].as_str(),"cited":citations(&reads)}))
    }))
}
