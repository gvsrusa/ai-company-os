use super::{RunActivities, rejected};
use serde_json::{Value, json};
use sqlx::Row;
use temporalio_sdk::activities::ActivityError;
use uuid::Uuid;

fn clip(s: &str, max: usize) -> String {
    String::from_utf16_lossy(&s.encode_utf16().take(max).collect::<Vec<_>>())
}
fn list(v: &Value, max: usize) -> Vec<Value> {
    v.as_array()
        .map_or_else(Vec::new, |a| a.iter().take(max).cloned().collect())
}

fn event(input: &Value, outcome: &str, reason: Option<&str>, output: Option<&str>) -> Value {
    let mut p = json!({"outcome":outcome,"usage":input["usage"]});
    if let Some(reason) = reason.filter(|s| !s.is_empty()) {
        p["reason"] = json!(clip(reason, 500))
    }
    if let Some(output) = output {
        let mut preview = clip(output, 500);
        if output.encode_utf16().count() > 500 {
            preview.push('…')
        }
        p["outputPreview"] = json!(preview)
    }
    if let Some(v) = input.get("incomplete") {
        p["incompleteAnswer"] = v["kind"].clone();
        if let Some(s) = v["finishReason"].as_str().filter(|s| !s.is_empty()) {
            p["finishReason"] = json!(s)
        }
    }
    if let Some(t) = input.get("tokenLimit") {
        p["tokenLimit"] = t["limit"].clone();
        p["tokensUsed"] = t["used"].clone()
    }
    for (field, detail, max) in [
        ("repeatedRead", "path", 1024),
        ("repeatedRefusal", "code", 40),
    ] {
        if let Some(v) = input.get(field) {
            p[field] = json!({"tool":clip(v["tool"].as_str().unwrap_or(""),64), detail:clip(v[detail].as_str().unwrap_or(""),max), "seqs":list(&v["seqs"],100)});
        }
    }
    if let Some(v) = input.get("ambiguousToolCalls") {
        p["ambiguousToolCalls"] = json!({"calls":v["calls"],"positions":list(&v["positions"],32).iter().map(|g|list(g,32)).collect::<Vec<_>>()})
    }
    if let Some(v) = input.get("jobTooLarge") {
        p["jobTooLarge"] = v.clone()
    }
    if let Some(v) = input.get("oversizedToolBatch") {
        p["oversizedToolBatch"] =
            json!({"requested":v["requested"],"limit":v["limit"],"remaining":v["remaining"]})
    }
    p
}

/// ADR-0197: a reviewer's final answer as findings, or why it is not in the required format.
pub(super) fn findings(output: &str) -> Result<Vec<Value>, String> {
    let body = output.trim();
    let body = body
        .strip_prefix("```json")
        .or_else(|| body.strip_prefix("```"))
        .and_then(|b| b.strip_suffix("```"))
        .unwrap_or(body)
        .trim();
    let v: Value =
        serde_json::from_str(body).map_err(|_| "the answer is not a JSON object".to_owned())?;
    let items = v
        .get("findings")
        .and_then(Value::as_array)
        .ok_or("the answer has no findings list")?;
    if items.len() > 50 {
        return Err("the answer has more than 50 findings".into());
    }
    let text = |f: &Value, k: &str, max: usize| -> Result<Option<String>, String> {
        match f.get(k) {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(s)) if s.trim().is_empty() => Ok(None),
            Some(Value::String(s)) => Ok(Some(clip(s.trim(), max))),
            _ => Err(format!("finding field {k} is not text")),
        }
    };
    items
        .iter()
        .map(|f| {
            let severity = f["severity"].as_str().filter(|s| matches!(*s, "high" | "medium" | "low")).ok_or("a finding has no severity of high, medium or low")?;
            let message = text(f, "message", 2000)?.ok_or("a finding has no message")?;
            let line = match &f["line"] {
                Value::Null => None,
                v => Some(v.as_i64().filter(|n| *n > 0 && *n <= i64::from(i32::MAX)).ok_or("a finding line is not a positive integer")?),
            };
            Ok(json!({"severity":severity,"path":text(f,"path",1024)?,"line":line,"criterion":text(f,"criterion",500)?,"message":message}))
        })
        .collect()
}

impl RunActivities {
    pub(super) async fn finish(&self, input: Value) -> Result<(), ActivityError> {
        let scope = self.envelope(input["token"].as_str().unwrap_or(""))?;
        let seq = input["seq"]
            .as_i64()
            .and_then(|i| i32::try_from(i).ok())
            .ok_or_else(|| {
                rejected(
                    "InvalidActivityInput",
                    "finishRun requires an event sequence",
                )
            })?;
        let requested = input["outcome"]
            .as_str()
            .filter(|v| {
                matches!(
                    *v,
                    "completed_unverified" | "failed" | "cancelled" | "budget_exhausted"
                )
            })
            .ok_or_else(|| {
                rejected(
                    "InvalidActivityInput",
                    "finishRun requires a terminal outcome",
                )
            })?;
        self.close_holds(
            &scope,
            "the run ended with this call unsettled; it may have been sent",
        )
        .await?;
        let mut tx = self.transaction(&scope).await?;
        let run=sqlx::query("SELECT state,task_id::text,agent_id::text,company_id::text,correlation_id::text,cancel_requested_at IS NOT NULL AS cancelling FROM agent_runs WHERE id=$1::text::uuid FOR NO KEY UPDATE").bind(&scope.run_id).fetch_optional(&mut *tx).await?.ok_or_else(||rejected("RunNotFound","run not found for this envelope"))?;
        if !matches!(run.try_get::<&str, _>("state")?, "queued" | "running") {
            tx.commit().await?;
            return Ok(());
        }
        let outcome = if run.try_get("cancelling")? {
            "cancelled"
        } else {
            requested
        };
        let (state, next, event_type) = match outcome {
            "completed_unverified" => ("succeeded", "in_review", "RUN_COMPLETED"),
            "cancelled" => ("cancelled", "ready", "RUN_CANCELLED"),
            "budget_exhausted" => ("failed", "failed", "BUDGET_EXHAUSTED"),
            _ => ("failed", "failed", "RUN_FAILED"),
        };
        let task: &str = run.try_get("task_id")?;
        let agent: &str = run.try_get("agent_id")?;
        let company: &str = run.try_get("company_id")?;
        let correlation = run
            .try_get::<Option<String>, _>("correlation_id")?
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let reason = input["reason"].as_str();
        let override_reason = (outcome != requested).then(|| {
            format!(
                "cancelled by a person; the run had reached {}{}",
                requested.replacen('_', " ", 1),
                reason
                    .filter(|v| !v.is_empty())
                    .map(|s| format!(" ({s})"))
                    .unwrap_or_default()
            )
        });
        let reason = override_reason.as_deref().or(reason);
        let output = input["output"].as_str().filter(|v| !v.is_empty());
        let review: bool = sqlx::query_scalar(
            "SELECT review_of_run_id IS NOT NULL FROM agent_runs WHERE id=$1::text::uuid",
        )
        .bind(&scope.run_id)
        .fetch_one(&mut *tx)
        .await?;
        let mut unparseable = None;
        let mut found = vec![];
        if review && outcome == "completed_unverified" {
            match findings(output.unwrap_or("")) {
                Ok(f) => found = f,
                Err(why) => {
                    unparseable = Some(format!(
                        "review_unparseable: {why}; no findings were recorded"
                    ))
                }
            }
        }
        let (state, outcome, event_type, reason) = match &unparseable {
            Some(why) => ("failed", "failed", "RUN_FAILED", Some(why.as_str())),
            None => (state, outcome, event_type, reason),
        };
        let changed=sqlx::query("UPDATE agent_runs SET state=$2,outcome=$3,failure_reason=$4,ended_at=now(),usage=$5::text::jsonb,output=$6 WHERE id=$1::text::uuid AND state IN ('queued','running')").bind(&scope.run_id).bind(state).bind(outcome).bind(reason.filter(|v|!v.is_empty()).map(|v|clip(v,2000))).bind(input["usage"].to_string()).bind(output.map(|v|clip(v,20000))).execute(&mut *tx).await?;
        if changed.rows_affected() == 0 {
            tx.commit().await?;
            return Ok(());
        }
        for (i, f) in found.iter().enumerate() {
            sqlx::query("INSERT INTO run_review_findings(tenant_id,company_id,run_id,ordinal,severity,path,line,criterion,message) VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6,$7,$8,$9)")
                .bind(&scope.tenant_id).bind(company).bind(&scope.run_id).bind(i as i32).bind(f["severity"].as_str()).bind(f["path"].as_str())
                .bind(f["line"].as_i64().map(|n| n as i32)).bind(f["criterion"].as_str()).bind(f["message"].as_str()).execute(&mut *tx).await?;
        }
        let mut payload = event(&input, outcome, reason, output);
        if review && unparseable.is_none() && outcome == "completed_unverified" {
            payload["reviewFindings"] = json!(found.len());
        }
        if outcome == "failed"
            && let Some(decision) = input.get("decidedBy")
            && let (Some(kind), Some(dec_seq)) = (
                decision["kind"].as_str(),
                decision["seq"].as_i64().and_then(|i| i32::try_from(i).ok()),
            )
            && matches!(kind, "repositoryChangeMissing" | "publicationWithheld")
        {
            let withheld = kind == "publicationWithheld";
            let found:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM run_events WHERE run_id=$1::text::uuid AND seq=$2 AND type=$3 AND ($4 OR payload->>'correction'='none'))").bind(&scope.run_id).bind(dec_seq).bind(if withheld{"PUBLICATION_WITHHELD"}else{"REPOSITORY_CHANGE_MISSING"}).bind(withheld).fetch_one(&mut *tx).await?;
            if found {
                payload[kind] = json!({"seq":dec_seq})
            }
        }
        sqlx::query("INSERT INTO run_events(tenant_id,company_id,run_id,seq,type,payload) VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6::text::jsonb) ON CONFLICT(tenant_id,run_id,seq) DO NOTHING").bind(&scope.tenant_id).bind(company).bind(&scope.run_id).bind(seq).bind(event_type).bind(payload.to_string()).execute(&mut *tx).await?;
        let moved=sqlx::query("UPDATE tasks SET state=$2 WHERE id=$1::text::uuid AND state='running' AND auth.current_run_owns_task()").bind(task).bind(next).execute(&mut *tx).await?;
        if moved.rows_affected() > 0 {
            sqlx::query("INSERT INTO task_transitions(tenant_id,company_id,task_id,from_state,to_state,actor_type,actor_id,reason,run_id,correlation_id) VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,'running',$4,'agent',$5::text::uuid,$6,$7::text::uuid,$8::text::uuid)").bind(&scope.tenant_id).bind(company).bind(task).bind(next).bind(agent).bind(format!("run {}",outcome.replacen('_'," ",1))).bind(&scope.run_id).bind(&correlation).execute(&mut *tx).await?;
        }
        sqlx::query("INSERT INTO audit_events(tenant_id,actor_type,actor_id,action,resource_type,resource_id,correlation_id,event_metadata) VALUES($1::text::uuid,'agent',$2::text::uuid,'agent_run.finished','agent_run',$3::text::uuid,$4::text::uuid,$5::text::jsonb)").bind(&scope.tenant_id).bind(agent).bind(&scope.run_id).bind(&correlation).bind(json!({"outcome":outcome,"usage":input["usage"],"taskId":task}).to_string()).execute(&mut *tx).await?;
        sqlx::query("INSERT INTO outbox_events(tenant_id,event_type,aggregate_type,aggregate_id,aggregate_version,payload) VALUES($1::text::uuid,'AgentRunFinished','agent_run',$2::text::uuid,1,$3::text::jsonb)").bind(&scope.tenant_id).bind(&scope.run_id).bind(json!({"runId":scope.run_id,"taskId":task,"outcome":outcome,"correlationId":correlation}).to_string()).execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::findings;

    #[test]
    fn findings_accept_the_documented_shape_and_refuse_anything_else() {
        assert_eq!(findings(r#"{"findings":[]}"#).unwrap().len(), 0);
        let f = findings("```json\n{\"findings\":[{\"severity\":\"high\",\"path\":\"src/a.js\",\"line\":3,\"criterion\":null,\"message\":\" off by one \"}]}\n```").unwrap();
        assert_eq!(f[0]["path"], "src/a.js");
        assert_eq!(f[0]["line"], 3);
        assert_eq!(f[0]["message"], "off by one");
        assert!(f[0]["criterion"].is_null());
        assert!(findings("Looks good to me").is_err());
        assert!(findings(r#"{"findings":[{"severity":"critical","message":"x"}]}"#).is_err());
        assert!(findings(r#"{"findings":[{"severity":"low","message":""}]}"#).is_err());
        assert!(findings(r#"{"findings":[{"severity":"low","message":"x","line":0}]}"#).is_err());
        assert!(findings(r#"{"findings":[{"severity":"low","message":"x","path":7}]}"#).is_err());
        let many = format!(
            r#"{{"findings":[{}]}}"#,
            vec![r#"{"severity":"low","message":"x"}"#; 51].join(",")
        );
        assert!(findings(&many).is_err());
    }
}
