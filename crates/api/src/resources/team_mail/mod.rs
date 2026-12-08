//! ADR-0230 (Cowork 17a): recipient-bound team mail with immutable attachment references.
//!
//! Mail goes from one assignment of an applied plan to another assignment of the same plan (so
//! the same project and objective). A person acts for an assignment while they steward it: they
//! are its task's named reviewer, or the sponsor of an active, unexpired mandate for it
//! (`team_mail_steward`, evaluated afresh at every send, read, acknowledgement and attachment
//! read). An envelope, its single delivery and its attachment references are append-only; an
//! acknowledgement confirms receipt only, and a revocation only blocks later attachment reads.
//! Reading mail starts nothing, charges nothing and raises no approval.
mod act;
mod read;
mod send;
use super::{Tx, input, scope, uuid_param};
use crate::{App, http::Problem};
use axum::{
    Router,
    http::StatusCode,
    routing::{get, post},
};
use serde_json::{Value, json};
use sqlx::Row;

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/objectives/{objective_id}/team-mail",
            get(read::mailbox).post(send::send),
        )
        .route("/v1/agent-runs/{run_id}/team-mail", post(send::send_as_run))
        .route("/v1/team-mail/{message_id}", get(read::detail))
        .route(
            "/v1/team-mail/{message_id}/acknowledgement",
            post(act::acknowledge),
        )
        .route(
            "/v1/team-mail/{message_id}/attachments/{position}",
            get(read::attachment),
        )
        .route(
            "/v1/team-mail/{message_id}/attachments/{position}/revocation",
            post(act::revoke),
        )
}

/// Most messages one mailbox page lists (newest delivery first).
const PAGE: i64 = 50;
/// Most attachment references one message carries.
const ATTACHMENTS_MAX: usize = 5;
/// Longest message body, in UTF-16 code units (as the contract counts).
const BODY_MAX: usize = 8000;

/// ISO-8601 UTC text of a timestamp column, as a static SQL fragment.
macro_rules! iso {
    ($c:literal) => {
        concat!(
            "to_char(",
            $c,
            " AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')"
        )
    };
}

fn coded(code: &'static str, detail: &str) -> Problem {
    Problem::CodedConflict(code, detail.to_owned(), None)
}

fn recipient_required() -> Problem {
    Problem::Refused(
        StatusCode::FORBIDDEN,
        "team_mail_recipient_required",
        "Only a person who acts for the addressed assignment (its reviewer, or the sponsor of its active mandate) reads or acknowledges its mail.".into(),
    )
}

/// The applied plan of this objective the caller names (or the latest one): id, company, project.
async fn applied_plan(
    tx: &mut Tx,
    objective: &str,
    draft: Option<&str>,
) -> Result<Option<(String, String, String)>, Problem> {
    sqlx::query("SELECT 1 FROM objectives WHERE id=$1::text::uuid")
        .bind(objective)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)?;
    Ok(sqlx::query_as(
        "SELECT d.id::text, d.company_id::text, d.project_id::text FROM plan_drafts d
          WHERE d.objective_id=$1::text::uuid AND d.status='applied'
            AND ($2::text IS NULL OR d.id=$2::text::uuid)
          ORDER BY d.applied_at DESC, d.id DESC LIMIT 1",
    )
    .bind(objective)
    .bind(draft)
    .fetch_optional(&mut **tx)
    .await?)
}

/// One assignment of a plan as mail sees it: the task the plan created, the employee who holds it
/// (the launch's, else the latest run's, else the assignee, as the team board reads it), its
/// latest run and active mandate, and whether the caller acts for it.
struct Assignment {
    key: String,
    task: String,
    title: String,
    state: String,
    agent: Option<String>,
    agent_name: Option<String>,
    run: Option<String>,
    mandate: Option<String>,
    /// The caller's own active mandate for this task, if any (their parent authority).
    own_mandate: Option<String>,
    steward: bool,
    unacknowledged: Option<i64>,
}

const ASSIGNMENTS: &str = r#"
SELECT k.key, t.id::text AS task_id, t.title, t.state,
       emp.agent_id::text AS agent_id, g.name AS agent_name, r.id::text AS run_id,
       (SELECT m.id::text FROM run_mandates m
         WHERE m.tenant_id=t.tenant_id AND m.task_id=t.id AND m.status='active' AND m.expires_at>now()
         ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS mandate_id,
       (SELECT m.id::text FROM run_mandates m
         WHERE m.tenant_id=t.tenant_id AND m.task_id=t.id AND m.status='active' AND m.expires_at>now()
           AND m.sponsor_id=auth.current_user_id()
         ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS own_mandate_id,
       team_mail_steward(t.tenant_id, t.id) AS steward,
       CASE WHEN team_mail_steward(t.tenant_id, t.id) THEN (
         SELECT count(*) FROM team_mail_envelopes e
           JOIN team_mail_deliveries d ON d.tenant_id=e.tenant_id AND d.envelope_id=e.id
          WHERE e.tenant_id=k.tenant_id AND e.draft_id=k.draft_id AND e.recipient_key=k.key
            AND d.state='delivered'
            AND NOT EXISTS (SELECT 1 FROM team_mail_acknowledgements a
                             WHERE a.tenant_id=e.tenant_id AND a.envelope_id=e.id)) END AS unacknowledged
  FROM plan_draft_tasks k
  JOIN tasks t ON t.tenant_id=k.tenant_id AND t.id=k.created_task_id
  LEFT JOIN plan_draft_launches l ON l.tenant_id=k.tenant_id AND l.draft_id=k.draft_id AND l.task_id=t.id
  LEFT JOIN LATERAL (
    SELECT x.id, x.agent_id FROM agent_runs x
     WHERE x.tenant_id=t.tenant_id AND x.task_id=t.id AND x.review_of_run_id IS NULL
     ORDER BY x.created_at DESC, x.id DESC LIMIT 1) r ON true
  LEFT JOIN LATERAL (SELECT coalesce(l.agent_id, r.agent_id, t.assignee_agent_id) AS agent_id) emp ON true
  LEFT JOIN agents g ON g.tenant_id=t.tenant_id AND g.id=emp.agent_id
 WHERE k.draft_id=$1::text::uuid AND ($2::text IS NULL OR k.key=$2)
 ORDER BY k.position"#;

async fn assignments(
    tx: &mut Tx,
    draft: &str,
    key: Option<&str>,
) -> Result<Vec<Assignment>, Problem> {
    sqlx::query(ASSIGNMENTS)
        .bind(draft)
        .bind(key)
        .fetch_all(&mut **tx)
        .await?
        .iter()
        .map(|r| {
            Ok(Assignment {
                key: r.try_get("key")?,
                task: r.try_get("task_id")?,
                title: r.try_get("title")?,
                state: r.try_get("state")?,
                agent: r.try_get("agent_id")?,
                agent_name: r.try_get("agent_name")?,
                run: r.try_get("run_id")?,
                mandate: r.try_get("mandate_id")?,
                own_mandate: r.try_get("own_mandate_id")?,
                steward: r.try_get("steward")?,
                unacknowledged: r.try_get("unacknowledged")?,
            })
        })
        .collect()
}

impl Assignment {
    fn employee(&self) -> Value {
        match (&self.agent, &self.agent_name) {
            (Some(id), Some(name)) => json!({"id":id,"name":name}),
            _ => Value::Null,
        }
    }
}

/// How a message stands for its reader. Undelivered wins; a sender whose authority lapsed blocks
/// attachments even after an acknowledgement, so it is reported before it.
fn status(delivered: bool, authority_current: bool, acknowledged: bool) -> &'static str {
    if !delivered {
        "undelivered"
    } else if !authority_current {
        "authority_expired"
    } else if acknowledged {
        "acknowledged"
    } else {
        "delivered"
    }
}

/// Whether one attachment's bytes can be read now, in the order the read checks it.
fn access(revoked: bool, intact: bool, delivered: bool, authority_current: bool) -> &'static str {
    if revoked {
        "revoked"
    } else if !delivered || !intact {
        "inaccessible"
    } else if !authority_current {
        "authority_expired"
    } else {
        "available"
    }
}

/// The messages selected by envelope id, or one mailbox page (`draft`, `recipient`, before a
/// delivery sequence), each with its delivery, acknowledgement, authority and attachments, as the
/// caller may see them (RLS: the acting sender and current stewards of the recipient).
struct Select<'a> {
    id: Option<&'a str>,
    mailbox: Option<(&'a str, &'a str, i64)>,
}

const MESSAGES: &str = concat!(
    r#"SELECT e.id::text, e.objective_id::text, e.draft_id::text, e.project_id::text,
       e.sender_key, e.sender_task_id::text, st.title AS sender_title,
       e.sender_agent_id::text, sa.name AS sender_agent_name,
       e.recipient_key, e.recipient_task_id::text, rt.title AS recipient_title,
       e.recipient_agent_id::text, ra.name AS recipient_agent_name,
       e.recipient_run_id::text, e.recipient_mandate_id::text,
       e.acting_user_id::text, e.acting_membership_version, e.authority_kind, e.authority_mandate_id::text,
       e.client_message_id, e.request_digest, e.body, e.related_approval_id::text, e.sender_run_id::text, "#,
    iso!("e.created_at"),
    r#" AS sent_at, d.sequence, d.state AS delivery_state, d.undelivered_reason, "#,
    iso!("d.delivered_at"),
    r#" AS delivered_at, k.acknowledged_by::text, "#,
    iso!("k.created_at"),
    r#" AS acknowledged_at,
       (EXISTS (SELECT 1 FROM memberships m
                 WHERE m.tenant_id=e.tenant_id AND m.user_id=e.acting_user_id AND m.state='active'
                   AND m.version=e.acting_membership_version)
        AND (e.authority_mandate_id IS NULL OR EXISTS (
              SELECT 1 FROM run_mandates x
               WHERE x.tenant_id=e.tenant_id AND x.id=e.authority_mandate_id
                 AND x.status='active' AND x.expires_at>now()))) AS authority_current,
       team_mail_steward(e.tenant_id, e.recipient_task_id) AS recipient_steward,
       e.acting_user_id = auth.current_user_id() AS is_sender
  FROM team_mail_envelopes e
  JOIN team_mail_deliveries d ON d.tenant_id=e.tenant_id AND d.envelope_id=e.id
  LEFT JOIN team_mail_acknowledgements k ON k.tenant_id=e.tenant_id AND k.envelope_id=e.id
  LEFT JOIN tasks st ON st.tenant_id=e.tenant_id AND st.id=e.sender_task_id
  LEFT JOIN tasks rt ON rt.tenant_id=e.tenant_id AND rt.id=e.recipient_task_id
  LEFT JOIN agents sa ON sa.tenant_id=e.tenant_id AND sa.id=e.sender_agent_id
  LEFT JOIN agents ra ON ra.tenant_id=e.tenant_id AND ra.id=e.recipient_agent_id
 WHERE ($1::text IS NULL OR e.id=$1::text::uuid)
   AND ($2::text IS NULL OR (e.draft_id=$2::text::uuid AND e.recipient_key=$3 AND d.sequence<$4))
 ORDER BY d.sequence DESC LIMIT $5"#
);

const ATTACHMENT_ROWS: &str = concat!(
    r#"SELECT a.envelope_id::text, a.position, a.kind, a.artifact_id::text, a.source_run_id::text,
       a.event_seq, a.path, a.revision, a.digest, a.size_bytes, a.content_type,
       v.reason AS revoked_reason, "#,
    iso!("v.created_at"),
    r#" AS revoked_at,
       EXISTS (SELECT 1 FROM artifacts x WHERE x.tenant_id=a.tenant_id AND x.id=a.artifact_id
                AND x.sha256=a.digest) AS intact
  FROM team_mail_attachments a
  LEFT JOIN team_mail_attachment_revocations v
    ON v.tenant_id=a.tenant_id AND v.envelope_id=a.envelope_id AND v.position=a.position
 WHERE a.envelope_id = ANY($1::text[]::uuid[])
 ORDER BY a.envelope_id, a.position"#
);

/// Messages as DTOs, plus whether more rows matched than were returned.
async fn messages(
    tx: &mut Tx,
    role: &str,
    select: Select<'_>,
    limit: i64,
) -> Result<Vec<Value>, Problem> {
    let (draft, recipient, before) = match select.mailbox {
        Some((d, r, b)) => (Some(d), Some(r), b),
        None => (None, None, i64::from(i32::MAX)),
    };
    let rows = sqlx::query(MESSAGES)
        .bind(select.id)
        .bind(draft)
        .bind(recipient)
        .bind(before as i32)
        .bind(limit)
        .fetch_all(&mut **tx)
        .await?;
    let ids: Vec<String> = rows
        .iter()
        .map(|r| r.try_get::<String, _>("id"))
        .collect::<Result<_, _>>()?;
    let attachments = sqlx::query(ATTACHMENT_ROWS)
        .bind(&ids)
        .fetch_all(&mut **tx)
        .await?;
    let writer = aicos_authz::can(role, "task.write");
    rows.iter()
        .map(|r| {
            let id: String = r.try_get("id")?;
            let delivered = r.try_get::<&str, _>("delivery_state")? == "delivered";
            let current: bool = r.try_get("authority_current")?;
            let acknowledged = r.try_get::<Option<&str>, _>("acknowledged_by")?.is_some();
            let steward: bool = r.try_get("recipient_steward")?;
            let sender: bool = r.try_get("is_sender")?;
            let files = attachments
                .iter()
                .filter(|a| a.try_get::<&str, _>("envelope_id").ok() == Some(id.as_str()))
                .map(|a| {
                    let revoked = a.try_get::<Option<&str>, _>("revoked_at")?;
                    Ok(json!({
                        "position": a.try_get::<i16,_>("position")?,
                        "kind": a.try_get::<&str,_>("kind")?,
                        "artifactId": a.try_get::<&str,_>("artifact_id")?,
                        "runId": a.try_get::<&str,_>("source_run_id")?,
                        "seq": a.try_get::<Option<i32>,_>("event_seq")?,
                        "path": a.try_get::<Option<&str>,_>("path")?,
                        "revision": a.try_get::<&str,_>("revision")?,
                        "digest": a.try_get::<&str,_>("digest")?,
                        "sizeBytes": a.try_get::<i32,_>("size_bytes")?,
                        "contentType": a.try_get::<&str,_>("content_type")?,
                        "access": access(revoked.is_some(), a.try_get("intact")?, delivered, current),
                        "revocation": revoked.map(|at| -> Result<Value, Problem> {
                            Ok(json!({"at":at,"reason":a.try_get::<Option<&str>,_>("revoked_reason")?}))
                        }).transpose()?,
                    }))
                })
                .collect::<Result<Vec<_>, Problem>>()?;
            let employee = |id: &str, name: &str| -> Result<Value, Problem> {
                Ok(match (r.try_get::<Option<&str>, _>(id)?, r.try_get::<Option<&str>, _>(name)?) {
                    (Some(i), Some(n)) => json!({"id":i,"name":n}),
                    _ => Value::Null,
                })
            };
            Ok(json!({
                "id": id,
                "objectiveId": r.try_get::<&str,_>("objective_id")?,
                "draftId": r.try_get::<&str,_>("draft_id")?,
                "projectId": r.try_get::<&str,_>("project_id")?,
                "sender": {
                    "assignment": {"key": r.try_get::<&str,_>("sender_key")?, "taskId": r.try_get::<&str,_>("sender_task_id")?,
                        "title": r.try_get::<Option<&str>,_>("sender_title")?},
                    "employee": employee("sender_agent_id", "sender_agent_name")?,
                    "runId": r.try_get::<Option<&str>,_>("sender_run_id")?,
                    "actingPrincipal": {"type": "user", "id": r.try_get::<&str,_>("acting_user_id")?},
                    "authority": {
                        "kind": r.try_get::<&str,_>("authority_kind")?,
                        "mandateId": r.try_get::<Option<&str>,_>("authority_mandate_id")?,
                        "membershipVersion": r.try_get::<i32,_>("acting_membership_version")?,
                        "status": if current { "current" } else { "expired" },
                    },
                },
                "recipient": {
                    "assignment": {"key": r.try_get::<&str,_>("recipient_key")?, "taskId": r.try_get::<&str,_>("recipient_task_id")?,
                        "title": r.try_get::<Option<&str>,_>("recipient_title")?},
                    "employee": employee("recipient_agent_id", "recipient_agent_name")?,
                    "runId": r.try_get::<Option<&str>,_>("recipient_run_id")?,
                    "mandateId": r.try_get::<Option<&str>,_>("recipient_mandate_id")?,
                },
                "clientMessageId": r.try_get::<&str,_>("client_message_id")?,
                "requestDigest": r.try_get::<&str,_>("request_digest")?,
                "sequence": r.try_get::<i32,_>("sequence")?,
                "body": r.try_get::<&str,_>("body")?,
                "relatedApprovalId": r.try_get::<Option<&str>,_>("related_approval_id")?,
                "sentAt": r.try_get::<&str,_>("sent_at")?,
                "delivery": {
                    "state": r.try_get::<&str,_>("delivery_state")?,
                    "reason": r.try_get::<Option<&str>,_>("undelivered_reason")?,
                    "deliveredAt": r.try_get::<Option<&str>,_>("delivered_at")?,
                },
                "acknowledgement": if acknowledged {
                    json!({"by": r.try_get::<&str,_>("acknowledged_by")?, "at": r.try_get::<&str,_>("acknowledged_at")?})
                } else { Value::Null },
                "status": status(delivered, current, acknowledged),
                "attachments": files,
                "viewer": {
                    "isRecipient": steward,
                    "isSender": sender,
                    "canAcknowledge": steward && writer && delivered && !acknowledged,
                    "canRevoke": sender && writer,
                },
            }))
        })
        .collect()
}

/// One visible message, or a scoped miss.
async fn message(tx: &mut Tx, role: &str, id: &str) -> Result<Value, Problem> {
    messages(
        tx,
        role,
        Select {
            id: Some(id),
            mailbox: None,
        },
        1,
    )
    .await?
    .pop()
    .ok_or(Problem::Missing)
}

fn position_param(raw: &str) -> Result<i16, Problem> {
    raw.parse::<i16>()
        .ok()
        .filter(|p| (0..ATTACHMENTS_MAX as i16).contains(p) && raw.len() == 1)
        .ok_or_else(|| {
            Problem::ValidationDetail(
                "position must be an attachment position (0-4)".into(),
                json!([{"path":"position","message":"must be an integer from 0 to 4"}]),
            )
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn undelivered_and_lapsed_authority_win_over_receipt() {
        assert_eq!(status(false, true, false), "undelivered");
        assert_eq!(status(false, false, false), "undelivered");
        assert_eq!(status(true, false, true), "authority_expired");
        assert_eq!(status(true, true, true), "acknowledged");
        assert_eq!(status(true, true, false), "delivered");
    }

    #[test]
    fn a_revoked_reference_stays_revoked_whatever_else_holds() {
        assert_eq!(access(true, true, true, true), "revoked");
        assert_eq!(access(true, false, false, false), "revoked");
        assert_eq!(access(false, false, true, true), "inaccessible");
        assert_eq!(access(false, true, false, true), "inaccessible");
        assert_eq!(access(false, true, true, false), "authority_expired");
        assert_eq!(access(false, true, true, true), "available");
    }

    #[test]
    fn positions_are_single_digits_in_range() {
        assert_eq!(position_param("0").ok(), Some(0));
        assert_eq!(position_param("4").ok(), Some(4));
        assert!(position_param("5").is_err());
        assert!(position_param("-1").is_err());
        assert!(position_param("01").is_err());
        assert!(position_param("x").is_err());
    }
}
