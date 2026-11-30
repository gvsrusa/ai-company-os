use super::super::Tx;
use crate::http::Problem;
use serde_json::{Value, json};
use sqlx::{Row, postgres::PgRow};
use std::collections::HashMap;

const MAX_JOBS: usize = 50;

fn worker_stop(row: &PgRow) -> Result<Option<Value>, Problem> {
    let Some(reason) = row.try_get::<Option<&str>, _>("reason")? else {
        return Ok(None);
    };
    let raw: &str = row.try_get("mutations")?;
    let parsed: Value = serde_json::from_str(raw).map_err(|_| Problem::Internal)?;
    let mutations: Vec<_> = parsed
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|m| {
            let method = m["method"].as_str()?;
            let ack = m["acknowledged"].as_bool()?;
            matches!(
                method,
                "treeWithChanges" | "commitToNewBranch" | "openPullRequest" | "mergePullRequest"
            )
            .then(|| json!({"method":method,"acknowledged":ack}))
        })
        .collect();
    Ok(Some(json!({
        "reason":reason,
        "confirmedUntil":row.try_get::<Option<&str>,_>("confirmed_until")?,
        "mutations":mutations,
        "workerVersion":row.try_get::<Option<&str>,_>("worker_version")?,
        "receivedAt":row.try_get::<&str,_>("received_at")?,
        "leaseHeldAtReceipt":row.try_get::<bool,_>("lease_held_at_receipt")?
    })))
}

fn attempt(row: &PgRow) -> Result<Value, Problem> {
    let lease: &str = row.try_get("lease")?;
    let reported = worker_stop(row)?;
    let stop = if reported.is_some() {
        "reported"
    } else if lease == "ran_out" {
        "unconfirmed"
    } else {
        "not_applicable"
    };
    Ok(json!({
        "attempt":row.try_get::<i32,_>("attempt")?,
        "leasedAt":row.try_get::<&str,_>("leased_at")?,
        "grantedUntil":row.try_get::<&str,_>("granted_until")?,
        "renewalsGranted":row.try_get::<i32,_>("renewals")?,
        "lastRenewedAt":row.try_get::<Option<&str>,_>("last_renewed_at")?,
        "lease":lease,"endedAt":row.try_get::<Option<&str>,_>("ended_at")?,"stop":stop,"workerStop":reported
    }))
}

fn publication(row: &PgRow) -> Result<(i32, Value), Problem> {
    let seq: i32 = row.try_get("seq")?;
    let opened = row.try_get::<&str, _>("type")? == "PR_OPENED";
    let payload: Value =
        serde_json::from_str(row.try_get("payload")?).map_err(|_| Problem::Internal)?;
    let string = |field: &str| payload[field].as_str().filter(|s| !s.is_empty());
    let number = payload["number"]
        .as_f64()
        .filter(|n| n.is_finite() && *n > 0.0 && n.fract() == 0.0)
        .and_then(|_| payload.get("number"));
    Ok((
        seq,
        json!({
            "outcome": if opened {"pull_request"} else {"conflict"},
            "place":{"seq":seq,"position":row.try_get::<i32,_>("position")?,"pageAfter":row.try_get::<i32,_>("page_after")?},
            "number":number,"url":if opened {string("url")} else {None},
            "branch":string("branch"),"headSha":string("headSha"),
            "verified":opened && payload["treeSha"].is_string(),"recovered":payload["recovered"]==true,
            "conflictKind":if opened {None} else {string("kind")}
        }),
    ))
}

pub(super) async fn timeline(tx: &mut Tx, tenant: &str, run: &str) -> Result<Value, Problem> {
    let jobs: Vec<(String,i32,String,String,i32)> = sqlx::query_as(
        "SELECT id::text,seq,kind,status,attempts FROM pool_jobs WHERE tenant_id=$1::text::uuid AND run_id=$2::text::uuid ORDER BY seq,created_at,id"
    ).bind(tenant).bind(run).fetch_all(&mut **tx).await?;
    let job_count = jobs.len();
    let mut timelines: HashMap<String, Vec<Value>> = HashMap::new();
    if !jobs.is_empty() {
        for row in sqlx::query(include_str!("lease_attempts.sql"))
            .bind(tenant)
            .bind(run)
            .fetch_all(&mut **tx)
            .await?
        {
            timelines
                .entry(row.try_get("job_id")?)
                .or_default()
                .push(attempt(&row)?);
        }
    }
    let publish_sequences: Vec<_> = jobs
        .iter()
        .filter(|j| j.2 == "publish")
        .map(|j| j.1)
        .collect();
    let mut publications = None;
    let mut shown = Vec::new();
    let mut truncated = false;
    for (id, seq, kind, status, count) in jobs {
        let timeline = timelines.remove(&id).unwrap_or_default();
        let lost = status == "expired" || timeline.iter().any(|a| a["lease"] == "ran_out");
        if !lost && count <= 1 && timeline.iter().all(|a| a["workerStop"].is_null()) {
            continue;
        }
        if shown.len() == MAX_JOBS {
            truncated = true;
            break;
        }
        let mut verified = None;
        let mut effect = None;
        if kind == "publish" {
            if publications.is_none() {
                let rows = sqlx::query(include_str!("publications.sql"))
                    .bind(tenant)
                    .bind(run)
                    .fetch_all(&mut **tx)
                    .await?;
                publications = Some(
                    rows.iter()
                        .map(publication)
                        .collect::<Result<Vec<_>, _>>()?,
                );
            }
            let next = publish_sequences.iter().copied().find(|s| *s > seq);
            verified = publications
                .as_ref()
                .and_then(|events| {
                    events
                        .iter()
                        .find(|(s, _)| *s >= seq && next.is_none_or(|n| *s < n))
                })
                .map(|(_, v)| v);
            effect = match verified {
                Some(p) if p["outcome"] == "conflict" => Some("conflict"),
                Some(p) if p["verified"] == true => Some("verified"),
                Some(_) => Some("unverified"),
                None if lost => Some("unverified"),
                _ => None,
            };
        }
        let complete = (1..=count).all(|n| timeline.iter().any(|a| a["attempt"] == n));
        shown.push(json!({
            "jobId":id,"seq":seq,"kind":kind,"status":status,"attempts":count,
            "historyComplete":complete,"timeline":timeline,"publication":verified,"externalEffect":effect
        }));
    }
    Ok(json!({"jobs":shown,"jobCount":job_count,"truncated":truncated}))
}
