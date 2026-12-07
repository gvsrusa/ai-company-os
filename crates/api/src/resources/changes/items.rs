use super::*;
fn instant(v: &Value) -> Value {
    json!(v.as_str().and_then(fields::timestamp))
}
fn data(r: &Value) -> Value {
    let d = &r["d"];
    let mut detail = json!({"kind":r["kind"]});
    let select: &[&str] = match r["kind"].as_str().unwrap_or("") {
        "task_transition" => &["from", "to", "reason"],
        "run_queued" | "run_started" => {
            detail["place"] = r["place"].clone();
            &["runId", "agentName"]
        }
        "run_outcome" => {
            detail["place"] = r["place"].clone();
            detail["closedBy"] = if d["closedBy"].is_string() && d["closedAt"].is_string() {
                json!({"userId":d["closedBy"],"decidedAt":instant(&d["closedAt"]),"remoteOutcome":"unknown"})
            } else {
                Value::Null
            };
            &["runId", "agentName", "outcome", "failureReason"]
        }
        "pull_request_opened" => &["number"],
        "pull_request_checks" => &["number", "status"],
        "pull_request_state" => {
            detail["observedAt"] = instant(&d["observedAt"]);
            detail["mergedAt"] = instant(&d["mergedAt"]);
            detail["via"] = json!(if d["via"] == "approved_merge" {
                "approved_merge"
            } else {
                "refresh"
            });
            &[
                "number",
                "from",
                "to",
                "headSha",
                "mergeCommitSha",
                "mergedBy",
            ]
        }
        "pull_request_reported" => {
            for key in ["receivedAt", "reportedAt", "refreshedAt"] {
                detail[key] = instant(&d[key]);
            }
            detail["confirmedBy"] = if d["confirmedId"].is_string() {
                json!({"changeId":d["confirmedId"],"observedAt":instant(&d["confirmedAt"])})
            } else {
                Value::Null
            };
            &[
                "number",
                "action",
                "merged",
                "sender",
                "deliveryId",
                "refreshedState",
            ]
        }
        "design_review" => &["decision", "conceptTitle"],
        "capability_decision" => &["decision", "from", "to", "reason"],
        "requirement_agreed" | "requirement_replaced" | "requirement_dropped" => {
            detail["fromVersion"] = d["fromVersion"].as_i64().filter(|i| *i > 0).into();
            if r["kind"] == "requirement_replaced" {
                detail["successor"] = json!({"id":d["successorId"],"key":d["successorKey"]});
            }
            if r["kind"] == "requirement_agreed" {
                &["key", "toVersion"]
            } else {
                &["key", "reason", "toVersion"]
            }
        }
        "requirement_tasks_carried" | "task_followed_up" => {
            detail["predecessor"] = json!({"id":d["predecessorId"],"key":d["predecessorKey"]});
            detail["successor"] = json!({"id":d["successorId"],"key":d["successorKey"],"version":d["successorVersion"]});
            if r["kind"] == "task_followed_up" {
                detail["follows"] = json!({"id":d["followsId"],"title":d["followsTitle"]});
                &[]
            } else {
                detail["predecessor"]["version"] = d["predecessorVersion"].clone();
                &["tasks"]
            }
        }
        "plan_review_requested" | "plan_review_returned" => {
            detail["objective"] = json!({"id":d["objectiveId"],"name":d["objectiveTitle"]});
            if r["kind"] == "plan_review_requested" {
                &[
                    "draftId",
                    "assignmentId",
                    "askedBy",
                    "askedOf",
                    "draftVersion",
                ]
            } else {
                &[
                    "draftId",
                    "assignmentId",
                    "answeredBy",
                    "returnedTo",
                    "reviewedVersion",
                    "askedAtVersion",
                ]
            }
        }
        "task_review_redirected" => &[
            "questionId",
            "reviewTransitionId",
            "from",
            "to",
            "current",
            "replacesQuestionId",
            "previousAssignee",
        ],
        _ => &["questionId", "reviewTransitionId", "from", "to", "current"],
    };
    for key in select {
        detail[key] = d[key].clone();
    }
    for key in ["reason", "status", "conceptTitle"] {
        if select.contains(&key)
            && detail[key].is_null()
            && !r["kind"].as_str().unwrap_or("").starts_with("requirement_")
        {
            detail[key] = json!("");
        }
    }
    detail
}
pub(super) fn item(r: &Value, projects: &HashMap<String, String>) -> Value {
    let project = |id: &Value| {
        id.as_str().map(
            |s| json!({"id":s,"name":projects.get(s).map(String::as_str).unwrap_or("Project")}),
        )
    };
    let task = r["task_id"]
        .as_str()
        .map(|id| json!({"id":id,"title":r["task_title"],"state":r["task_state"]}));
    json!({"source":{"type":r["source_type"],"id":r["id"]},"kind":r["kind"],"at":instant(&r["at"]),"actorType":r["actor_type"],"actorId":r["actor_id"],
        "project":project(&r["project_id"]),"counterpartProject":project(&r["counterpart_project_id"]),"task":task,"subject":{"type":r["subject_type"],"id":r["subject_id"],"title":r["subject_title"]},
        "detail":data(r),"reviewedAt":instant(&r["reviewed_at"])})
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(kind: &str, d: Value) -> Value {
        json!({"kind":kind,"d":d,"place":{"seq":7,"position":8,"pageAfter":-1}})
    }

    #[test]
    fn run_events_carry_their_exact_place() {
        let d = json!({"runId":"0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b","agentName":"Ada","seq":7,
            "outcome":"failed","failureReason":null});
        for kind in ["run_queued", "run_started", "run_outcome"] {
            let detail = data(&row(kind, d.clone()));
            assert_eq!(detail["kind"], kind);
            assert_eq!(detail["runId"], d["runId"]);
            assert_eq!(detail["agentName"], "Ada");
            assert_eq!(
                detail["place"],
                json!({"seq":7,"position":8,"pageAfter":-1})
            );
            // The internal sequence key is never copied out of the row's detail.
            assert!(detail.get("seq").is_none());
        }
        let started = data(&row("run_started", d.clone()));
        assert!(started.get("outcome").is_none());
        let ended = data(&row("run_outcome", d));
        assert_eq!(ended["outcome"], "failed");
        assert_eq!(ended["closedBy"], Value::Null);
    }

    #[test]
    fn other_entries_have_no_place() {
        let detail = data(&row(
            "task_transition",
            json!({"from":"in_review","to":"accepted","reason":"ok"}),
        ));
        assert!(detail.get("place").is_none());
        assert_eq!(detail["to"], "accepted");
    }
}
