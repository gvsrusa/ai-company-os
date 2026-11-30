//! The approval page compares the latest complete check read with the policy and run IDs
//! recorded when the request was raised.
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    resources::{scope, uuid_param},
};
use axum::{
    extract::{Extension, Path, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
};
use chrono::DateTime;
use ring::digest;
use serde_json::{Value, json};
use sqlx::Row;

fn key(c: &Value) -> String {
    format!(
        "{}|{}",
        c["appId"].as_str().unwrap_or_default(),
        c["name"].as_str().unwrap_or_default()
    )
}
fn policy_digest(checks: &[Value]) -> String {
    let mut sorted = checks.to_vec();
    sorted.sort_by(|a, b| key(a).encode_utf16().cmp(key(b).encode_utf16()));
    let normalized = sorted
        .iter()
        .map(|c| json!({"appId":c["appId"],"name":c["name"]}))
        .collect::<Vec<_>>();
    format!(
        "sha256:{}",
        hex::encode(digest::digest(
            &digest::SHA256,
            Value::Array(normalized).to_string().as_bytes()
        ))
    )
}

fn order(run: &Value) -> (i64, Option<u128>) {
    let at = run["startedAt"]
        .as_str()
        .or(run["completedAt"].as_str())
        .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
        .map_or(0, |d| d.timestamp_millis());
    let id = run["id"]
        .as_str()
        .filter(|s| (1..=30).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit()))
        .and_then(|s| s.parse().ok());
    (at, id)
}
fn newest<'a>(req: &Value, runs: &'a [Value]) -> (&'static str, Option<&'a Value>) {
    let mut winner: Option<&Value> = None;
    let mut producer = None;
    for run in runs.iter().filter(|r| {
        r["name"] == req["name"]
            && r["id"].as_str().is_some_and(|s| !s.is_empty())
            && (req["appId"].is_null() || r["app"]["id"] == req["appId"])
    }) {
        let id = run["app"]["id"].as_str().unwrap_or_default();
        if producer.is_some_and(|prev| prev != id) {
            return ("ambiguous", None);
        }
        producer = Some(id);
        if winner.is_none_or(|w| order(run) > order(w)) {
            winner = Some(run);
        }
    }
    match winner {
        None => ("missing", None),
        Some(run) if run["status"] != "completed" => ("pending", Some(run)),
        Some(run) if run["conclusion"] == "success" => ("passed", Some(run)),
        Some(run) => ("not_passed", Some(run)),
    }
}

fn report(
    target: &Value,
    version: Option<i32>,
    checks: &[Value],
    read_head: Option<&str>,
    completeness: Option<&str>,
    runs: &[Value],
) -> Value {
    let head = target["headSha"].as_str();
    let readable = read_head == head && completeness == Some("complete");
    let binding = target.get("requiredChecks").filter(|v| !v.is_null());
    let bound = binding
        .and_then(|b| b["runs"].as_array())
        .map(Vec::as_slice)
        .unwrap_or_default();
    let mut changed = false;
    let mut met = readable;
    let mut outcomes = vec![];
    for req in checks {
        let (mut result, run) = if read_head == head {
            newest(req, runs)
        } else {
            ("not_read", None)
        };
        if !readable && !matches!(result, "pending" | "not_passed") {
            result = "not_read";
        }
        let r = run.unwrap_or(&Value::Null);
        let expected = bound
            .iter()
            .rev()
            .find(|b| b["name"] == req["name"] && b["appId"] == req["appId"]);
        if let Some(b) = expected
            && !r["id"].is_null()
            && r["id"] != b["checkRunId"]
        {
            changed = true;
        }
        met &= result == "passed";
        outcomes.push(json!({"name":req["name"],"appId":req["appId"],"appSlug":req["appSlug"],"result":result,
                "checkRunId":r["id"],"status":r["status"],"conclusion":r["conclusion"],"url":r["url"],
                "boundCheckRunId":expected.map(|b|&b["checkRunId"])}));
    }
    let required = !checks.is_empty();
    let (state, reason) = match binding {
        None if !required => ("not_required", None),
        None => ("stale", Some("not_bound")),
        Some(b)
            if version.is_none()
                || b["policyVersion"].as_i64() != version.map(i64::from)
                || b["policyDigest"] != policy_digest(checks) =>
        {
            ("stale", Some("policy_changed"))
        }
        Some(_) if read_head.is_some() && read_head != head => ("stale", Some("head_changed")),
        Some(_) if changed || (readable && !met) => ("stale", Some("run_changed")),
        Some(_) if !readable => ("unmet", None),
        Some(_) => ("met", None),
    };
    json!({"pullRequestId":target["pullRequestId"],"repositoryId":target["repositoryId"],"required":required,"state":state,
        "staleReasons":reason.into_iter().collect::<Vec<_>>(),"policyVersion":version.unwrap_or(0),
        "boundPolicyVersion":binding.map(|b|&b["policyVersion"]),"headSha":target["headSha"],"readHeadSha":read_head,
        "readCompleteness":completeness,"checks":outcomes})
}

async fn stored_report(
    tx: &mut crate::resources::Tx,
    target: &Value,
    require_pull: bool,
) -> Result<Value, Problem> {
    let state=sqlx::query("SELECT r.id IS NOT NULL AS has_pull,coalesce(r.checks,'[]'::jsonb)::text AS checks,r.checks_head_sha,r.checks_completeness,p.version,p.required_checks::text
        FROM (SELECT 1) a LEFT JOIN pull_requests r ON r.id=$1::text::uuid LEFT JOIN repository_check_policies p ON p.repository_id=$2::text::uuid")
        .bind(target["pullRequestId"].as_str()).bind(target["repositoryId"].as_str()).fetch_one(&mut **tx).await?;
    if require_pull && !state.try_get::<bool, _>("has_pull")? {
        return Err(Problem::Missing);
    }
    let checks: Vec<Value> = serde_json::from_str(
        state
            .try_get::<Option<&str>, _>("required_checks")?
            .unwrap_or("[]"),
    )
    .map_err(|_| Problem::Internal)?;
    let runs: Vec<Value> =
        serde_json::from_str(state.try_get("checks")?).map_err(|_| Problem::Internal)?;
    Ok(report(
        target,
        state.try_get("version")?,
        &checks,
        state.try_get("checks_head_sha")?,
        state.try_get("checks_completeness")?,
        &runs,
    ))
}

pub(super) async fn read(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    h: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &h, None, "approval.read").await?;
        let key = uuid_param("requestId", &key)?;
        let row = sqlx::query(
            "SELECT action,target::text FROM approval_requests WHERE id=$1::text::uuid",
        )
        .bind(key)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
        if row.try_get::<&str, _>("action")? != "pull_request.merge" {
            return Err(Problem::ResourceConflict(
                "Only a pull request merge requires CI checks.",
            ));
        }
        let target: Value =
            serde_json::from_str(row.try_get("target")?).map_err(|_| Problem::Internal)?;
        let body = stored_report(&mut ctx.tx, &target, true).await?;
        ctx.tx.commit().await?;
        Ok(Entity(body).into_response())
    }
    .await;
    result.unwrap_or_else(|e: Problem| e.response(&id))
}

fn label(c: &Value) -> String {
    let name = c["name"].as_str().unwrap_or_default();
    let slug = c["appSlug"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(|s| format!(" ({s})"))
        .unwrap_or_default();
    format!("\"{name}\"{slug}")
}
fn unmet(report: &Value, checks: &[&Value], head: &str) -> String {
    if report["readHeadSha"] != report["headSha"] {
        return format!("The checks of {head} have not been read. Refresh the pull request.");
    }
    if report["readCompleteness"] != "complete" {
        return format!(
            "The last read of the checks at {head} was partial ({}); success cannot be established. Refresh the pull request.",
            report["readCompleteness"].as_str().unwrap_or("null")
        );
    }
    checks
        .iter()
        .filter(|c| c["result"] != "passed")
        .map(|c| {
            let why = match c["result"].as_str() {
                Some("missing") => "did not run",
                Some("pending") => "has not completed",
                Some("not_passed") => "did not pass",
                Some("ambiguous") => "is reported by more than one app (pin the app in the policy)",
                _ => "was not read",
            };
            let conclusion = if c["result"] == "not_passed" {
                c["conclusion"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .map(|s| format!(" ({s})"))
                    .unwrap_or_default()
            } else {
                String::new()
            };
            format!("{} {why}{conclusion}", label(c))
        })
        .collect::<Vec<_>>()
        .join("; ")
}
pub(in crate::resources) async fn verify_approval(
    tx: &mut crate::resources::Tx,
    target: &Value,
) -> Result<(), Problem> {
    let r = stored_report(tx, target, false).await?;
    verdict(&r, target)
}
pub(in crate::resources) async fn live_verdict(
    tx: &mut crate::resources::Tx,
    target: &Value,
    read: Option<&crate::resources::repositories::Checks>,
) -> Result<(), Problem> {
    let policy:Option<(i32,String)>=sqlx::query_as("SELECT version,required_checks::text FROM repository_check_policies WHERE repository_id=$1::text::uuid").bind(target["repositoryId"].as_str()).fetch_optional(&mut **tx).await?;
    let checks: Vec<Value> = serde_json::from_str(policy.as_ref().map_or("[]", |p| p.1.as_str()))
        .map_err(|_| Problem::Internal)?;
    let r = report(
        target,
        policy.as_ref().map(|p| p.0),
        &checks,
        read.map(|r| r.head.as_str()),
        read.map(|r| r.coverage),
        read.map_or(&[], |r| r.runs.as_slice()),
    );
    verdict(&r, target)
}
fn verdict(r: &Value, target: &Value) -> Result<(), Problem> {
    if matches!(r["state"].as_str(), Some("met" | "not_required")) {
        return Ok(());
    }
    let head = &target["headSha"].as_str().ok_or(Problem::Internal)?[..12];
    let checks: Vec<&Value> = r["checks"]
        .as_array()
        .ok_or(Problem::Internal)?
        .iter()
        .collect();
    let stale = |s: String| Problem::ApprovalConflict("required_checks_stale", s);
    match r["staleReasons"][0].as_str() {
        Some("not_bound")=>Err(stale("This repository now requires named CI checks, and this request was raised without them. Raise a new request.".into())),
        Some("policy_changed")=>Err(stale("The required CI checks of this repository changed after this request was raised. Raise a new request.".into())),
        Some("head_changed")=>Err(stale(format!("The checks were last read at {}, not the approved head {head}. Raise a new request for the new head.",r["readHeadSha"].as_str().unwrap_or_default().chars().take(12).collect::<String>()))),
        Some("run_changed")=>{
            let changed:Vec<_>=checks.iter().copied().filter(|c|!c["boundCheckRunId"].is_null() && !c["checkRunId"].is_null() && c["boundCheckRunId"]!=c["checkRunId"]).collect();
            if changed.is_empty(){return Err(stale(format!("{}. Raise a new request.",unmet(r,&checks,head))));}
            let why=unmet(r,&changed,head);
            let names=changed.iter().map(|c|label(c)).collect::<Vec<_>>().join(", ");
            Err(stale(format!("A newer run of {names} exists than the one this request is bound to ({}). Raise a new request.",if why.is_empty(){"it passed again"}else{&why})))
        }
        _=>Err(Problem::ApprovalConflict("required_checks_unmet",unmet(r,&checks,head))),
    }
}

pub(in crate::resources) async fn binding(
    tx: &mut crate::resources::Tx,
    target: &Value,
) -> Result<Option<Value>, Problem> {
    let state = stored_report(tx, target, true).await?;
    if state["required"] != true {
        return Ok(None);
    }
    let checks = state["checks"].as_array().ok_or(Problem::Internal)?;
    let head = target["headSha"].as_str().ok_or(Problem::Internal)?;
    if state["readHeadSha"] != target["headSha"]
        || state["readCompleteness"] != "complete"
        || checks.iter().any(|c| c["result"] != "passed")
    {
        let why = unmet(
            &state,
            &checks.iter().collect::<Vec<_>>(),
            head.get(..12).ok_or(Problem::Internal)?,
        );
        return Err(Problem::ApprovalConflict(
            "required_checks_unmet",
            format!("This repository requires named CI checks before merge: {why}."),
        ));
    }
    let runs = checks
        .iter()
        .map(|c| json!({"name":c["name"],"appId":c["appId"],"checkRunId":c["checkRunId"]}))
        .collect::<Vec<_>>();
    Ok(Some(
        json!({"policyVersion":state["policyVersion"],"policyDigest":policy_digest(checks),"runs":runs}),
    ))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn policy_fingerprint_uses_the_existing_utf16_order() {
        let checks = [
            json!({"name":"💐 qa","appId":null}),
            json!({"name":"\u{e000}","appId":null}),
            json!({"name":"lint","appId":"42","appSlug":"display only"}),
        ];
        // Computed by packages/database's requiredChecksDigest, including its canonical JSON.
        assert_eq!(
            policy_digest(&checks),
            "sha256:514f7add5095507dc5dba39ceeb957379d16e6f15311f135f367b8506f98ee0f"
        );
    }

    #[test]
    fn a_partial_read_keeps_a_known_failure_and_cannot_establish_success() {
        let checks = [json!({"name":"lint","appId":null,"appSlug":null})];
        let target = json!({"headSha":"head","requiredChecks":{"policyVersion":1,
            "policyDigest":policy_digest(&checks),"runs":[{"name":"lint","appId":null,"checkRunId":"9"}]}});
        let run = json!({"name":"lint","id":"9","status":"completed","conclusion":"success"});
        let show = |r| {
            report(
                &target,
                Some(1),
                &checks,
                Some("head"),
                Some("truncated"),
                &[r],
            )
        };
        let partial = show(run.clone());
        assert_eq!(partial["state"], "unmet");
        assert_eq!(partial["checks"][0]["result"], "not_read");
        let mut failed = run.clone();
        failed["conclusion"] = json!("failure");
        assert_eq!(show(failed)["checks"][0]["result"], "not_passed");
        let mut rerun = run.clone();
        rerun["id"] = json!("10");
        let result = report(
            &target,
            Some(1),
            &checks,
            Some("head"),
            Some("complete"),
            &[run, rerun],
        );
        assert_eq!(result["staleReasons"], json!(["run_changed"]));
        assert_eq!(result["checks"][0]["checkRunId"], "10");
    }
}
