use super::*;
const TIERS: &[&str] = &["exact", "prefix", "contains"];
pub(super) fn base(
    kind: &str,
    r: &Value,
    tier: &str,
    identifier: Option<&str>,
    ts: String,
) -> Value {
    json!({"kind":kind,"id":r["id"],"title":r["title"],"match":tier,"identifier":identifier,
        "context":{"companyId":r["company_id"],"companyName":r["company_name"],"projectId":r["project_id"],"projectName":r["project_name"],"applicationId":r["application_id"],"applicationName":r["application_name"],"repositoryId":r["repository_id"],"repositoryName":r["repository_name"]},
        "knowledge":null,"requirement":null,"pullRequest":null,"taskMatch":null,"capabilityRequest":null,"run":null,"planDraft":null,"signal":null,"issue":null,"updatedAt":ts})
}
fn time(v: &Value) -> Result<Option<DateTime<Utc>>, Problem> {
    v.as_str()
        .map(|s| {
            DateTime::parse_from_rfc3339(s)
                .map(|t| t.with_timezone(&Utc))
                .map_err(|_| Problem::Internal)
        })
        .transpose()
}
fn iso(v: &Value) -> Result<Option<String>, Problem> {
    Ok(time(v)?.map(|t| t.to_rfc3339_opts(SecondsFormat::Millis, true)))
}
pub(super) fn item(kind: &str, r: &Value, q: &Query) -> Result<Value, Problem> {
    let tier = r["tier"].as_u64().ok_or(Problem::Internal)? as usize;
    let mut id = q.identifier;
    let tier_name = match kind {
        "requirement" if id.is_none() => {
            if tier == 0 {
                id = Some("key");
                "exact"
            } else {
                TIERS[tier - 1]
            }
        }
        "issue" | "pull_request" if q.reference.is_some() => {
            id = q.reference.as_ref().map(|r| r.via);
            "exact"
        }
        "task" if tier >= 3 => {
            if tier == 3 {
                "criterion"
            } else {
                "description"
            }
        }
        "capability_request" if tier == 3 => "outcome",
        _ => TIERS.get(tier).copied().unwrap_or("contains"),
    };
    let ts = iso(&r["ts"])?.ok_or(Problem::Internal)?;
    let mut dto = base(kind, r, tier_name, id, ts.clone());
    let excerpt = |k: &str| aicos_api_core::search::excerpt(r[k].as_str().unwrap_or(""), &q.q, 160);
    match kind {
        "requirement" => dto["requirement"] = json!({"key":r["key"],"status":r["status"]}),
        "task" if tier >= 3 => {
            dto["taskMatch"] = json!({"field":if tier==3{"acceptance_criterion"}else{"description"},"criterion":r["criterion"],"excerpt":excerpt(if tier==3{"criterion_text"}else{"description"})})
        }
        "run" => {
            dto["title"] = json!(format!(
                "Run of {}",
                r["title"].as_str().ok_or(Problem::Internal)?
            ));
            dto["run"] = json!({"state":r["state"],"outcome":r["outcome"],"taskId":r["task_id"],"taskTitle":r["task_title"],"titleSource":if r["brief_title"].is_null(){"task"}else{"brief"},"agentId":r["agent_id"],"agentName":r["agent_name"],"queuedAt":iso(&r["created_at"])?,"startedAt":iso(&r["started_at"])?,"endedAt":iso(&r["ended_at"])?});
        }
        "pull_request" => {
            dto["pullRequest"] = json!({"repository":r["repository_name"],"number":r["number"],"url":r["url"],"state":r["state"],"checksStatus":r["checks_status"],"observedAt":ts,"needsRefresh":r["needs_refresh"],"taskId":r["task_id"],"taskTitle":r["task_title"],"matchedOn":if id.is_some(){"reference"}else{"task_title"}})
        }
        "issue" => {
            dto["issue"] = json!({"repository":r["repository_name"],"number":r["number"],"url":r["url"],"taskId":r["task_id"],"taskTitle":r["task_title"],"syncStatus":r["sync_status"],"lastSyncedAt":iso(&r["last_synced_at"])?,"needsSync":r["needs_sync"],"openConflictId":r["open_conflict_id"]})
        }
        "capability_request" => {
            dto["capabilityRequest"] = json!({"state":r["state"],"requesterProjectId":r["project_id"],"requesterProjectName":r["project_name"],"providerProjectId":r["provider_project_id"],"providerProjectName":r["provider_project_name"],"consolidatedIntoId":r["consolidated_into_id"],"field":if id.is_some(){"id"}else if tier==3{"requested_outcome"}else{"title"},"excerpt":(tier==3).then(||excerpt("requested_outcome"))})
        }
        "plan_draft" => {
            let task = id.is_none()
                && r["task_tier"]
                    .as_i64()
                    .zip(r["objective_tier"].as_i64())
                    .is_some_and(|(a, b)| a < b);
            dto["planDraft"] = json!({"objectiveId":r["objective_id"],"objectiveTitle":r["objective_title"],"status":r["status"],"plannerName":r["planner_name"],"createdAt":iso(&r["created_at"])?,"retryOf":r["retry_of"],"replacedBy":r["replaced_by"],"taskCount":r["task_count"],"field":if id.is_some(){"id"}else if task{"task"}else{"objective"},"taskTitle":task.then_some(&r["task_title"])});
        }
        "knowledge" => {
            let now = Utc::now().timestamp_millis();
            let captured = time(&r["captured_at"])?.ok_or(Problem::Internal)?;
            let expired = time(&r["valid_until"])?.is_some_and(|t| t.timestamp_millis() <= now);
            let accepted=(!r["origin_task_id"].is_null() && !r["origin_task_title"].is_null()).then(||json!({"taskId":r["origin_task_id"],"taskTitle":r["origin_task_title"],"transitionId":r["origin_transition_id"]}));
            dto["knowledge"] = json!({"kind":r["kind"],"provenance":{"sourceType":r["source_type"],"sourceUri":r["source_uri"],"sourceRevision":r["source_revision"],"capturedAt":captured.to_rfc3339_opts(SecondsFormat::Millis,true)},"freshness":{"status":r["status"],"ageDays":((now-captured.timestamp_millis())/86_400_000).max(0),"validUntil":iso(&r["valid_until"])?,"isExpired":expired},"acceptance":accepted});
        }
        _ => {}
    }
    Ok(dto)
}
