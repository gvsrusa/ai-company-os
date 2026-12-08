mod corrections;
mod cowork;
mod deployments;
mod people;
mod task;
use super::{Tx, service_tx};
use anyhow::Result;
use serde_json::Value;
use sqlx::{PgPool, Row};
use uuid::Uuid;

type Candidate = (String, String, String, String, String, Option<Vec<String>>);

struct Event {
    kind: String,
    record_type: String,
    record: String,
    company: Option<String>,
    payload: Value,
}

pub(super) async fn plan(db: &PgPool, tenant: &str, claim: &str, event_id: &str) -> Result<u64> {
    let (mut tx, _) = service_tx(db, tenant).await?;
    let row = sqlx::query(
        "SELECT event_type,aggregate_type,aggregate_id::text,company_id::text,payload
         FROM outbox_events WHERE id=$1::text::uuid AND claim_token=$2::text::uuid
           AND published_at IS NULL",
    )
    .bind(event_id)
    .bind(claim)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(row) = row else {
        return Ok(0);
    };
    let event = Event {
        kind: row.try_get("event_type")?,
        record_type: row.try_get("aggregate_type")?,
        record: row.try_get("aggregate_id")?,
        company: row.try_get("company_id")?,
        payload: row.try_get("payload")?,
    };
    let mut inserted = 0;
    for (kind, record_type, record, company, episode, recipients) in
        candidates(&mut tx, event).await?
    {
        inserted += sqlx::query(
            "INSERT INTO push_deliveries
                (tenant_id,subscription_id,company_id,kind,record_type,record_id,episode,event_id)
             SELECT s.tenant_id,s.id,$2::text::uuid,$3,$4,$5::text::uuid,$6,$7::text::uuid
               FROM push_subscriptions s WHERE s.tenant_id=$1::text::uuid
                AND push_kind_enabled($3,s.kinds,s.tenant_id,s.id)
                AND ($8::text[] IS NULL OR s.user_id=ANY($8::text[]::uuid[]))
             ON CONFLICT (subscription_id,episode) DO NOTHING",
        )
        .bind(tenant)
        .bind(company)
        .bind(kind)
        .bind(record_type)
        .bind(record)
        .bind(episode)
        .bind(event_id)
        .bind(recipients)
        .execute(&mut *tx)
        .await?
        .rows_affected();
    }
    tx.commit().await?;
    Ok(inserted)
}

fn entry(kind: &str, record_type: &str, id: String, company: String, episode: String) -> Candidate {
    (
        kind.to_owned(),
        record_type.to_owned(),
        id,
        company,
        episode,
        None,
    )
}

fn payload_id(ev: &Event, key: &str) -> Option<String> {
    let raw = ev.payload[key].as_str()?;
    Uuid::parse_str(raw).ok().map(|id| id.to_string())
}

async fn candidates(tx: &mut Tx, ev: Event) -> Result<Vec<Candidate>> {
    let result = match ev.kind.as_str() {
        "KnowledgeItemSuperseded" | "KnowledgeItemInvalidated" | "KnowledgeItemCreated" => {
            return corrections::candidates(tx, &ev).await;
        }
        "DeploymentSucceeded" | "DeploymentFailed" | "DeploymentRolledBack" |
        "DeploymentVerificationLinked" | "DeploymentVerificationLinkWithdrawn" |
        "DeploymentVerificationRecorded" => return deployments::candidates(tx, &ev).await,
        "MemberSuspended" => return people::suspended(tx, &ev).await,
        "CoworkTurnEnded" | "CoworkDecisionRequested" | "RoutineOccurrenceDecided"
            if ev.record_type == "cowork_push_signal" => return cowork::candidates(tx, &ev).await,
        "RunOutcomeUnknownPersisted" if ev.record_type=="agent_run" => {
            let Some(episode) = payload_id(&ev, "episode") else { return Ok(vec![]); };
            sqlx::query_as(
                "SELECT 'run_outcome_unknown','agent_run',r.id::text,c.company_id::text,
                        'outcome_unknown:'||c.unknown_episode,ARRAY(
                          SELECT user_id::text FROM memberships
                           WHERE tenant_id=r.tenant_id AND role='owner' AND state='active')
                   FROM run_outcome_checks c
                   JOIN agent_runs r ON r.id=c.run_id AND r.tenant_id=c.tenant_id
                  WHERE r.id=$1::text::uuid AND r.state IN ('queued','running') AND c.state='unknown'
                    AND c.workflow_status IN ('NOT_FOUND','UNREACHABLE') AND c.unknown_streak>=2
                    AND c.unknown_episode=$2::text::uuid",
            ).bind(&ev.record).bind(episode).fetch_optional(&mut **tx).await?
        }
        "TaskReviewerChanged" if ev.record_type=="task" => {
            sqlx::query_as(
                "SELECT 'task_review','task',t.id::text,t.company_id::text,
                         'review_handoff:task:'||t.id||':'||x.id||':a'||t.reviewer_assigned_version,
                         ARRAY[t.reviewer_user_id::text]
                   FROM tasks t JOIN LATERAL (
                     SELECT id,created_at FROM task_transitions WHERE task_id=t.id AND to_state='in_review'
                     ORDER BY created_at DESC,id DESC LIMIT 1
                   ) x ON true WHERE t.id=$1::text::uuid AND t.state='in_review'
                     AND t.reviewer_user_id IS NOT NULL AND t.reviewer_assigned_version IS NOT NULL
                     AND t.reviewer_assigned_at>x.created_at",
            ).bind(&ev.record).fetch_optional(&mut **tx).await?
        }
        "TaskRunIntentFailed" => {
            let Some(id) = payload_id(&ev, "intentId") else { return Ok(vec![]); };
            sqlx::query_as(
                "SELECT 'failed_run','task',t.id::text,t.company_id::text,'run_intent:'||i.id,NULL::text[]
                 FROM task_run_intents i JOIN tasks t ON t.id=i.task_id
                 WHERE i.id=$1::text::uuid AND i.state='failed' AND t.state NOT IN ('accepted','cancelled')
                   AND i.id=(SELECT id FROM task_run_intents WHERE task_id=t.id ORDER BY created_at DESC,id DESC LIMIT 1)",
            ).bind(id).fetch_optional(&mut **tx).await?
        }
        "PlanDraftReady" | "PlanReviewHandedOff" | "PlanDraftFailed" if ev.record_type == "plan_draft" => {
            let kind = ev.kind.as_str();
            let assignment = payload_id(&ev, "id");
            sqlx::query_as(
                "SELECT CASE WHEN d.status='ready' THEN 'plan_ready' ELSE 'plan_failed' END,
                        'plan_draft',d.id::text,d.company_id::text,
                        CASE WHEN d.status='ready' THEN 'plan:' ELSE 'plan_failed:' END
                            ||d.id||':'||d.planning_run_id
                            ||CASE WHEN $2='PlanReviewHandedOff' THEN ':review:'||a.id ELSE '' END,
                        CASE WHEN $2='PlanReviewHandedOff' THEN ARRAY[a.assignee_id::text] END
                   FROM plan_drafts d
                   LEFT JOIN LATERAL (
                      SELECT id,assignee_id FROM plan_review_assignments WHERE draft_id=d.id
                      ORDER BY revision DESC LIMIT 1
                   ) a ON $2='PlanReviewHandedOff'
                  WHERE d.id=$1::text::uuid AND (
                    ($2='PlanDraftReady' AND d.status='ready')
                    OR ($2='PlanReviewHandedOff' AND d.status='ready' AND a.id=$3::text::uuid)
                    OR ($2='PlanDraftFailed' AND d.status='failed' AND NOT EXISTS (
                      SELECT 1 FROM plan_drafts newer WHERE newer.retry_of=d.id OR (
                        newer.tenant_id=d.tenant_id AND newer.objective_id=d.objective_id
                        AND newer.project_id=d.project_id AND newer.created_at>d.created_at
                      )
                    ))
                  )",
            ).bind(&ev.record).bind(kind).bind(assignment).fetch_optional(&mut **tx).await?
        }
        "TrackerConflictDetected" => {
            let Some(id) = payload_id(&ev, "conflictId") else { return Ok(vec![]); };
            sqlx::query_as(
                "SELECT 'tracker_conflict','tracker_conflict',c.id::text,c.company_id::text,
                        'tracker_conflict:'||c.id,ARRAY(
                             SELECT user_id::text FROM memberships
                             WHERE tenant_id=auth.current_tenant_id() AND state='active' AND role IN ('owner','admin')
                        )
                  FROM tracker_conflicts c WHERE c.id=$1::text::uuid AND c.status='open'",
            ).bind(id).fetch_optional(&mut **tx).await?
        }
        "TaskReviewQuestionAsked" | "TaskReviewQuestionAnswered" | "TaskReviewQuestionReturned" => {
            let Some(id) = payload_id(&ev, "id") else { return Ok(vec![]); };
            let kind = match ev.kind.as_str() {
                "TaskReviewQuestionAnswered" => "review_answer",
                "TaskReviewQuestionReturned" => "review_returned",
                _ => "review_question",
            };
            sqlx::query_as(
                "SELECT $2::text,'review_question',q.id::text,q.company_id::text,$2::text||':'||q.id,
                        ARRAY[CASE WHEN $2='review_question' THEN q.assignee_user_id ELSE q.reviewer_user_id END::text]
                   FROM task_review_questions q JOIN tasks t ON t.id=q.task_id AND t.tenant_id=q.tenant_id
                  WHERE q.id=$1::text::uuid AND t.state='in_review' AND t.reviewer_user_id=q.reviewer_user_id
                    AND task_review_transition(q.tenant_id,q.task_id)=q.review_transition_id
                    AND (($2='review_answer' AND q.status='answered') OR ($2<>'review_answer' AND q.status='open'
                         AND (q.return_reason IS NOT NULL)=($2='review_returned')))",
            ).bind(id).bind(kind).fetch_optional(&mut **tx).await?
        }
        "TaskTransitioned" | "AgentRunFinished" => {
            let id = if ev.record_type == "task" { Some(ev.record.clone()) } else { payload_id(&ev, "taskId") };
            let Some(id) = id else { return Ok(vec![]); };
            let main = sqlx::query_as(
                "SELECT CASE t.state WHEN 'in_review' THEN 'task_review' WHEN 'failed' THEN 'failed_run'
                                          ELSE 'blocked_task' END,'task',t.id::text,t.company_id::text,
                         'task:'||t.id||':'||COALESCE(x.id::text,'v'||t.version),NULL::text[]
                   FROM tasks t LEFT JOIN LATERAL (
                      SELECT id FROM task_transitions WHERE task_id=t.id AND to_state=t.state
                        ORDER BY created_at DESC,id DESC LIMIT 1
                   ) x ON true WHERE t.id=$1::text::uuid AND t.state IN ('in_review','failed','blocked')",
            ).bind(&id).fetch_optional(&mut **tx).await?;
            let mut candidates: Vec<Candidate> = main.into_iter().collect();
            if candidates.is_empty() {
                candidates.extend(task::rework(tx, &id).await?);
            }
            if ev.kind == "TaskTransitioned" {
                candidates.extend(task::migrations(tx, &id).await?);
            }
            return Ok(candidates);
        }
        "ApprovalRequested" | "ChangeProposed" | "AccessGrantChanged" |
        "CapabilityRequested" | "CapabilityRequestChanged" => approval(tx, &ev).await?,
        _ => None,
    };
    let mut items: Vec<_> = result.into_iter().collect();
    if ev.record_type == "capability_request"
        && matches!(
            ev.kind.as_str(),
            "CapabilityRequestChanged" | "CapabilityQuestionAssigned"
        )
    {
        items.extend(people::questions(tx, None, None, Some(&ev.record)).await?);
    }
    Ok(items)
}

async fn approval(tx: &mut Tx, ev: &Event) -> Result<Option<Candidate>> {
    let Some(company) = ev.company.as_ref() else {
        return Ok(None);
    };
    let prefix = format!("{}:{}", ev.record_type, ev.record);
    let episode = match (ev.record_type.as_str(), ev.kind.as_str()) {
        ("approval_request", "ApprovalRequested") | ("change_proposal", "ChangeProposed") => prefix,
        ("access_grant", "AccessGrantChanged") => {
            let requested: bool = sqlx::query_scalar(
                "SELECT EXISTS(
                SELECT 1 FROM access_grants WHERE id=$1::text::uuid AND status='requested')",
            )
            .bind(&ev.record)
            .fetch_one(&mut **tx)
            .await?;
            if !requested {
                return Ok(None);
            }
            prefix
        }
        ("capability_request", "CapabilityRequested" | "CapabilityRequestChanged") => {
            let state: Option<String> =
                sqlx::query_scalar("SELECT state FROM capability_requests WHERE id=$1::text::uuid")
                    .bind(&ev.record)
                    .fetch_optional(&mut **tx)
                    .await?;
            let Some(state) = state else {
                return Ok(None);
            };
            format!("{prefix}:{state}")
        }
        _ => return Ok(None),
    };
    Ok(Some(entry(
        "approval",
        &ev.record_type,
        ev.record.clone(),
        company.clone(),
        episode,
    )))
}
