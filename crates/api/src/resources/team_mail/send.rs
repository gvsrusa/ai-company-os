//! `POST /v1/objectives/{objective_id}/team-mail`: an owner, admin or member who acts for the
//! sender assignment addresses one other assignment of the same applied plan, with at most five
//! references to bytes a run of the sender's own task produced. The client message id makes the
//! send idempotent per sender assignment: the same request returns the original delivery (200);
//! a different request under the same id is refused (409) and nothing is stored.
use super::{
    ATTACHMENTS_MAX, Assignment, BODY_MAX, applied_plan, assignments, coded, input, message, scope,
    uuid_param,
};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    resources::{
        TenantScope,
        change::Change,
        team_assignments::{RunSender, run_envelope, run_sender},
        valid_dto_uuid,
    },
    tenants::issue,
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::Row;

pub(super) async fn send(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(objective): Path<String>,
    req: Request,
) -> Response {
    send_inner(&app, &id, objective, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

#[derive(PartialEq)]
#[cfg_attr(test, derive(Debug))]
enum Reference {
    Artifact { artifact: String },
    RunFile { run: String, seq: i32 },
}

#[cfg_attr(test, derive(Debug))]
struct Draft {
    draft: String,
    sender: String,
    recipient: String,
    client: String,
    body: String,
    attachments: Vec<Reference>,
    approval: Option<String>,
}

fn client_id(s: &str) -> bool {
    (8..=128).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}

fn plan_key(s: &str) -> bool {
    let b = s.as_bytes();
    (1..=40).contains(&b.len())
        && (b[0].is_ascii_lowercase() || b[0].is_ascii_digit())
        && b.iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
}

fn parse(body: &serde_json::Map<String, Value>) -> Result<Draft, Problem> {
    let mut errors = Vec::new();
    let uuid = |k: &str, errors: &mut Vec<Value>| match body.get(k).and_then(Value::as_str) {
        Some(s) if valid_dto_uuid(s) => Some(s.to_ascii_lowercase()),
        _ => {
            errors.push(issue(k, "Invalid UUID"));
            None
        }
    };
    let draft = uuid("draftId", &mut errors);
    let mut key = |k: &str| match body.get(k).and_then(Value::as_str) {
        Some(s) if plan_key(s) => s.to_owned(),
        _ => {
            errors.push(issue(k, "Expected an assignment key of the plan"));
            String::new()
        }
    };
    let sender = key("senderKey");
    let recipient = key("recipientKey");
    if !sender.is_empty() && sender == recipient {
        errors.push(issue(
            "recipientKey",
            "Address another assignment than the sender",
        ));
    }
    let client = match body.get("clientMessageId").and_then(Value::as_str) {
        Some(s) if client_id(s) => s.to_owned(),
        _ => {
            errors.push(issue(
                "clientMessageId",
                "Expected 8-128 characters of letters, digits and . _ : -",
            ));
            String::new()
        }
    };
    let text = input::text(body.get("body"), "body", 1, BODY_MAX, &mut errors)
        .unwrap_or_default()
        .to_owned();
    let mut attachments = Vec::new();
    match body.get("attachments") {
        None => {}
        Some(Value::Array(list)) if list.len() <= ATTACHMENTS_MAX => {
            for (i, a) in list.iter().enumerate() {
                let path = format!("attachments.{i}");
                let o = a.as_object();
                let kind = o.and_then(|o| o.get("kind")).and_then(Value::as_str);
                let keys: &[&str] = match kind {
                    Some("artifact") => &["kind", "artifactId"],
                    Some("run_file") => &["kind", "runId", "seq"],
                    _ => &[],
                };
                let extra = o.is_some_and(|o| o.keys().any(|k| !keys.contains(&k.as_str())));
                let s = |k: &str| {
                    o.and_then(|o| o.get(k))
                        .and_then(Value::as_str)
                        .filter(|s| valid_dto_uuid(s))
                        .map(str::to_ascii_lowercase)
                };
                let reference = match kind {
                    Some("artifact") => {
                        s("artifactId").map(|artifact| Reference::Artifact { artifact })
                    }
                    Some("run_file") => s("runId")
                        .zip(
                            o.and_then(|o| o.get("seq"))
                                .and_then(Value::as_i64)
                                .filter(|n| (1..=i64::from(i32::MAX)).contains(n)),
                        )
                        .map(|(run, seq)| Reference::RunFile {
                            run,
                            seq: seq as i32,
                        }),
                    _ => None,
                };
                match reference {
                    Some(r) if !extra => {
                        if attachments.contains(&r) {
                            errors.push(issue(&path, "The same reference is attached twice"));
                        }
                        attachments.push(r);
                    }
                    _ => errors.push(issue(
                        &path,
                        "Expected {kind:'artifact',artifactId} or {kind:'run_file',runId,seq}",
                    )),
                }
            }
        }
        Some(_) => errors.push(issue(
            "attachments",
            &format!("Expected at most {ATTACHMENTS_MAX} references"),
        )),
    }
    let approval = match body.get("relatedApprovalId") {
        None | Some(Value::Null) => None,
        Some(_) => uuid("relatedApprovalId", &mut errors),
    };
    input::check_keys(
        body,
        &[
            "draftId",
            "senderKey",
            "recipientKey",
            "clientMessageId",
            "body",
            "attachments",
            "relatedApprovalId",
        ],
        &mut errors,
    );
    match draft {
        Some(draft) if errors.is_empty() => Ok(Draft {
            draft,
            sender,
            recipient,
            client,
            body: text,
            attachments,
            approval,
        }),
        _ => Err(input::invalid(errors)),
    }
}

/// What was sent under the client message id: recipient, body, references and approval, in
/// order. A retry must reproduce it exactly.
fn digest(d: &Draft) -> String {
    let refs: Vec<Value> = d
        .attachments
        .iter()
        .map(|r| match r {
            Reference::Artifact { artifact } => json!(["artifact", artifact]),
            Reference::RunFile { run, seq } => json!(["run_file", run, seq]),
        })
        .collect();
    let canonical = json!(["team-mail v1", d.recipient, d.body, refs, d.approval]).to_string();
    format!(
        "sha256:{}",
        hex::encode(ring::digest::digest(
            &ring::digest::SHA256,
            canonical.as_bytes()
        ))
    )
}

/// A resolved reference: kind, artifact, source run, event seq, path, revision, digest, size,
/// content type.
type Resolved = (
    &'static str,
    String,
    String,
    Option<i32>,
    Option<String>,
    String,
    String,
    i32,
    String,
);

fn ineligible(detail: &str) -> Problem {
    coded("team_mail_reference_ineligible", detail)
}

/// Only verified bytes a run of the sender's own task produced may be attached.
async fn resolve(
    tx: &mut super::Tx,
    sender_task: &str,
    r: &Reference,
) -> Result<Resolved, Problem> {
    match r {
        Reference::Artifact { artifact } => {
            let row = sqlx::query(
                "SELECT a.run_id::text AS run_id, a.sha256, a.size_bytes, a.content_type,
                        'sha256:'||encode(sha256(a.bytes),'hex') = a.sha256 AS intact
                   FROM artifacts a JOIN agent_runs r ON r.tenant_id=a.tenant_id AND r.id=a.run_id
                  WHERE a.id=$1::text::uuid AND r.task_id=$2::text::uuid AND a.kind <> 'data_export'",
            )
            .bind(artifact)
            .bind(sender_task)
            .fetch_optional(&mut **tx)
            .await?
            .ok_or_else(|| ineligible("An attached artifact must be one a run of the sender's own assignment produced; nothing was sent."))?;
            if !row.try_get::<bool, _>("intact")? {
                return Err(ineligible(
                    "An attached artifact no longer matches its recorded digest; nothing was sent.",
                ));
            }
            Ok((
                "artifact",
                artifact.clone(),
                row.try_get("run_id")?,
                None,
                None,
                format!("artifact:{artifact}"),
                row.try_get("sha256")?,
                row.try_get("size_bytes")?,
                row.try_get("content_type")?,
            ))
        }
        Reference::RunFile { run, seq } => {
            let row = sqlx::query(
                "SELECT a.id::text AS artifact_id, ev.payload->>'path' AS path, a.sha256, a.size_bytes,
                        a.content_type, 'sha256:'||encode(sha256(a.bytes),'hex') = a.sha256 AS intact
                   FROM run_events ev
                   JOIN agent_runs r ON r.tenant_id=ev.tenant_id AND r.id=ev.run_id
                   JOIN artifacts a ON a.tenant_id=ev.tenant_id AND a.run_id=ev.run_id
                    AND a.id::text = ev.payload->>'artifactId'
                  WHERE ev.run_id=$1::text::uuid AND ev.seq=$2 AND r.task_id=$3::text::uuid
                    AND ev.type='TOOL_SUCCEEDED'
                    AND ev.payload->>'tool' IN ('workspace_write','workspace_edit')
                    AND ev.payload->>'sha256' = a.sha256
                    AND coalesce(ev.payload->>'path','') <> ''",
            )
            .bind(run)
            .bind(seq)
            .bind(sender_task)
            .fetch_optional(&mut **tx)
            .await?
            .ok_or_else(|| ineligible("An attached run file must be a recorded write of a run of the sender's own assignment; nothing was sent."))?;
            if !row.try_get::<bool, _>("intact")? {
                return Err(ineligible(
                    "An attached run file no longer matches its recorded digest; nothing was sent.",
                ));
            }
            Ok((
                "run_file",
                row.try_get("artifact_id")?,
                run.clone(),
                Some(*seq),
                row.try_get("path")?,
                format!("run:{run}@{seq}"),
                row.try_get("sha256")?,
                row.try_get("size_bytes")?,
                row.try_get("content_type")?,
            ))
        }
    }
}

/// Why the recipient assignment cannot receive now, if it cannot.
fn undeliverable(recipient: &Assignment) -> Option<&'static str> {
    if matches!(recipient.state.as_str(), "accepted" | "cancelled") {
        Some("assignment_closed")
    } else if recipient.agent.is_none() {
        Some("no_employee")
    } else {
        None
    }
}

async fn send_inner(
    app: &App,
    id: &RequestId,
    objective: String,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let objective = uuid_param("objectiveId", &objective)?;
    let d = parse(input::object(&req)?)?;
    let (status, dto) = deliver(&mut ctx, id, &objective, &d, None).await?;
    ctx.tx.commit().await?;
    Ok((status, Entity(dto)).into_response())
}

/// `POST /v1/agent-runs/{run_id}/team-mail`: the sender is the authenticated run's own
/// assignment, acting under its sponsor's active mandate. A caller-supplied sender, plan or
/// acting person is refused; the recipient assignment and source disclosure are re-checked as
/// for a person, and delivery confers no authority to start anything.
pub(super) async fn send_as_run(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(run): Path<String>,
    req: Request,
) -> Response {
    send_as_run_inner(&app, &id, run, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn send_as_run_inner(
    app: &App,
    id: &RequestId,
    run: String,
    req: Request,
) -> Result<Response, Problem> {
    // Authenticate the run before reading anything it sent.
    run_envelope(app, req.headers(), &run)?;
    let body = input::object(&req)?;
    let supplied: Vec<Value> = ["senderKey", "draftId", "actingUserId", "senderRunId"]
        .iter()
        .filter(|k| body.contains_key(**k))
        .map(|k| {
            issue(
                k,
                "The sender comes from the authenticated run; it cannot be supplied",
            )
        })
        .collect();
    if !supplied.is_empty() {
        return Err(input::invalid(supplied));
    }
    let (mut ctx, sender) =
        run_sender(app, req.headers(), &run, "team_mail_sender_unauthorized").await?;
    let mut resolved = body.clone();
    resolved.insert("draftId".into(), json!(sender.draft));
    resolved.insert("senderKey".into(), json!(sender.key));
    let d = parse(&resolved)?;
    let objective = sender.objective.clone();
    let (status, dto) = deliver(&mut ctx, id, &objective, &d, Some(&sender)).await?;
    ctx.tx.commit().await?;
    Ok((status, Entity(dto)).into_response())
}

async fn deliver(
    ctx: &mut TenantScope,
    id: &RequestId,
    objective: &str,
    d: &Draft,
    agent: Option<&RunSender>,
) -> Result<(StatusCode, Value), Problem> {
    let objective = objective.to_owned();
    let (draft, company, project) = applied_plan(&mut ctx.tx, &objective, Some(&d.draft))
        .await?
        .ok_or(Problem::MissingDetail(
            "That plan is not an applied plan of this objective.",
        ))?;
    // One send at a time per plan: the replay check, the mailbox sequence and the insert agree.
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('team_mail:' || $1, 0))")
        .bind(&draft)
        .execute(&mut *ctx.tx)
        .await?;
    let mut found = assignments(&mut ctx.tx, &draft, None).await?;
    let take = |found: &mut Vec<Assignment>, key: &str| {
        found
            .iter()
            .position(|a| a.key == key)
            .map(|i| found.swap_remove(i))
    };
    let mut sender = take(&mut found, &d.sender).ok_or(Problem::MissingDetail(
        "The sender is not an assignment of this plan.",
    ))?;
    let recipient = take(&mut found, &d.recipient).ok_or(Problem::MissingDetail(
        "The recipient is not an assignment of this plan.",
    ))?;
    if let Some(a) = agent {
        // The agent's assignment, employee and parent authority, as the run resolved them.
        if sender.task != a.task {
            return Err(Problem::Internal);
        }
        sender.agent = a.agent.clone();
        sender.own_mandate = Some(a.mandate.clone());
    } else if !sender.steward {
        return Err(Problem::Refused(
            StatusCode::FORBIDDEN,
            "team_mail_sender_unauthorized",
            "You don't act for the sender assignment: only its reviewer, or the sponsor of its active mandate, sends its mail. Nothing was sent.".into(),
        ));
    }
    let request = digest(d);
    let previous: Option<(String, String)> = sqlx::query_as(
        "SELECT id::text, request_digest FROM team_mail_envelopes
          WHERE draft_id=$1::text::uuid AND sender_key=$2 AND client_message_id=$3",
    )
    .bind(&draft)
    .bind(&d.sender)
    .bind(&d.client)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    if let Some((key, stored)) = previous {
        if stored != request {
            return Err(key_reused());
        }
        let dto = message(&mut ctx.tx, &ctx.role, &key).await?;
        return Ok((StatusCode::OK, dto));
    }
    let mut resolved = Vec::with_capacity(d.attachments.len());
    for r in &d.attachments {
        resolved.push(resolve(&mut ctx.tx, &sender.task, r).await?);
    }
    if let Some(approval) = &d.approval {
        let related: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM approval_requests q
                 JOIN agent_runs r ON r.tenant_id=q.tenant_id AND r.id=q.run_id
                WHERE q.id=$1::text::uuid AND r.task_id IN ($2::text::uuid, $3::text::uuid))",
        )
        .bind(approval)
        .bind(&sender.task)
        .bind(&recipient.task)
        .fetch_one(&mut *ctx.tx)
        .await?;
        if !related {
            return Err(ineligible(
                "The related approval must be one a run of the sender or recipient assignment asked for; nothing was sent.",
            ));
        }
    }
    // The acting person: the caller, or for an agent sender the sponsor answering for its run.
    let acting = agent.map_or(ctx.user.clone(), |a| a.sponsor.clone());
    let membership: i32 = sqlx::query_scalar(
        "SELECT version FROM memberships WHERE user_id=$1::text::uuid AND state='active'
            AND role IN ('owner','admin','member')",
    )
    .bind(&acting)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or_else(|| {
        if agent.is_some() {
            Problem::Refused(
                StatusCode::FORBIDDEN,
                "team_mail_sender_unauthorized",
                "The sponsor who answers for this run is no longer an active owner, admin or member. Nothing was sent.".into(),
            )
        } else {
            Problem::Missing
        }
    })?;
    let authority = if sender.own_mandate.is_some() {
        "mandate"
    } else {
        "membership"
    };
    let inserted = sqlx::query_scalar::<_, String>(
        "INSERT INTO team_mail_envelopes (tenant_id, company_id, project_id, objective_id, draft_id,
            sender_key, sender_task_id, sender_agent_id, recipient_key, recipient_task_id, recipient_agent_id,
            recipient_run_id, recipient_mandate_id, acting_user_id, acting_membership_version, authority_kind,
            authority_mandate_id, client_message_id, request_digest, body, related_approval_id, sender_run_id)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,$6,$7::text::uuid,
            $8::text::uuid,$9,$10::text::uuid,$11::text::uuid,$12::text::uuid,$13::text::uuid,$14::text::uuid,$15,$16,
            $17::text::uuid,$18,$19,$20,$21::text::uuid,$22::text::uuid)
         RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(&company)
    .bind(&project)
    .bind(&objective)
    .bind(&draft)
    .bind(&sender.key)
    .bind(&sender.task)
    .bind(&sender.agent)
    .bind(&recipient.key)
    .bind(&recipient.task)
    .bind(&recipient.agent)
    .bind(&recipient.run)
    .bind(&recipient.mandate)
    .bind(&acting)
    .bind(membership)
    .bind(authority)
    .bind(&sender.own_mandate)
    .bind(&d.client)
    .bind(&request)
    .bind(&d.body)
    .bind(&d.approval)
    .bind(agent.map(|a| a.run.as_str()))
    .fetch_one(&mut *ctx.tx)
    .await;
    let key = match inserted {
        Ok(k) => k,
        // Another person who acts for the sender already used this id (their envelope is not
        // visible to this caller).
        Err(sqlx::Error::Database(e)) if e.constraint() == Some("team_mail_client_message") => {
            return Err(key_reused());
        }
        Err(e) => return Err(e.into()),
    };
    let sequence: i32 = sqlx::query_scalar(
        "INSERT INTO team_mail_mailboxes (tenant_id, company_id, draft_id, recipient_key, last_sequence)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,1)
         ON CONFLICT (tenant_id, draft_id, recipient_key)
         DO UPDATE SET last_sequence = team_mail_mailboxes.last_sequence + 1
         RETURNING last_sequence",
    )
    .bind(&ctx.tenant)
    .bind(&company)
    .bind(&draft)
    .bind(&recipient.key)
    .fetch_one(&mut *ctx.tx)
    .await?;
    let reason = undeliverable(&recipient);
    sqlx::query(
        "INSERT INTO team_mail_deliveries (tenant_id, company_id, envelope_id, draft_id, recipient_key,
            sequence, state, undelivered_reason, delivered_at)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6,$7,$8,
            CASE WHEN $8::text IS NULL THEN clock_timestamp() END)",
    )
    .bind(&ctx.tenant)
    .bind(&company)
    .bind(&key)
    .bind(&draft)
    .bind(&recipient.key)
    .bind(sequence)
    .bind(if reason.is_some() {
        "undelivered"
    } else {
        "delivered"
    })
    .bind(reason)
    .execute(&mut *ctx.tx)
    .await?;
    for (position, (kind, artifact, run, seq, path, revision, digest, size, content)) in
        resolved.iter().enumerate()
    {
        sqlx::query(
            "INSERT INTO team_mail_attachments (tenant_id, company_id, envelope_id, position, kind,
                artifact_id, source_run_id, event_seq, path, revision, digest, size_bytes, content_type)
             VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6::text::uuid,$7::text::uuid,
                $8,$9,$10,$11,$12,$13)",
        )
        .bind(&ctx.tenant)
        .bind(&company)
        .bind(&key)
        .bind(position as i16)
        .bind(kind)
        .bind(artifact)
        .bind(run)
        .bind(seq)
        .bind(path)
        .bind(revision)
        .bind(digest)
        .bind(size)
        .bind(content)
        .execute(&mut *ctx.tx)
        .await?;
    }
    // Activity carries identities only: never the body or a run-file path.
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &key,
        kind: "team_mail",
        version: 1,
    }
    .record_as(
        &mut ctx.tx,
        if agent.is_some() { "service" } else { "human" },
        "team_mail.sent",
        "TeamMailSent",
        json!({"draftId":draft,"senderKey":sender.key,"recipientKey":recipient.key,
            "attachments":resolved.len(),"delivery":reason.unwrap_or("delivered")}),
        json!({"messageId":key,"objectiveId":objective,"draftId":draft,
            "senderTaskId":sender.task,"recipientTaskId":recipient.task,
            "senderRunId":agent.map(|a| a.run.as_str())}),
    )
    .await?;
    let dto = message(&mut ctx.tx, &ctx.role, &key).await?;
    Ok((StatusCode::CREATED, dto))
}

fn key_reused() -> Problem {
    coded(
        "team_mail_key_reused",
        "This client message id was already used for a different message from this assignment; nothing was sent. Use a new id for a new message.",
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn body(v: Value) -> serde_json::Map<String, Value> {
        v.as_object().unwrap().clone()
    }
    fn ok() -> Value {
        json!({"draftId":"0B9E6A3C-1D2E-4F50-8A6B-7C8D9E0F1A2B","senderKey":"schema","recipientKey":"api",
            "clientMessageId":"msg-0001","body":"  Please use the v2 schema.  "})
    }

    #[test]
    fn a_message_is_normalized_and_strict() {
        let Ok(d) = parse(&body(ok())) else { panic!() };
        assert_eq!(d.draft, "0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b");
        assert_eq!(d.body, "Please use the v2 schema.");
        assert!(d.attachments.is_empty() && d.approval.is_none());
        for bad in [
            json!({"recipientKey":"schema"}),
            json!({"clientMessageId":"short"}),
            json!({"body":"   "}),
            json!({"extra":1}),
            json!({"attachments":[{"kind":"artifact"}]}),
            json!({"attachments":[{"kind":"private_pin","pinId":"0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b"}]}),
            json!({"attachments":[{"kind":"run_file","runId":"0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b","seq":0}]}),
            json!({"attachments":[{"kind":"artifact","artifactId":"0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b","path":"x"}]}),
            json!({"attachments":[1,2,3,4,5,6]}),
            json!({"senderKey":"Bad Key"}),
        ] {
            let mut v = ok();
            for (k, x) in bad.as_object().unwrap() {
                v[k] = x.clone();
            }
            assert!(parse(&body(v.clone())).is_err(), "{v}");
        }
        let mut twice = ok();
        twice["attachments"] = json!([
            {"kind":"artifact","artifactId":"0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b"},
            {"kind":"artifact","artifactId":"0B9E6A3C-1D2E-4F50-8A6B-7C8D9E0F1A2B"}
        ]);
        assert!(parse(&body(twice)).is_err());
    }

    #[test]
    fn the_digest_binds_recipient_body_references_and_approval() {
        let Ok(base) = parse(&body(ok())) else {
            panic!()
        };
        let Ok(same) = parse(&body(ok())) else {
            panic!()
        };
        assert_eq!(digest(&base), digest(&same));
        for change in [
            json!({"body":"Please use the v3 schema."}),
            json!({"recipientKey":"feed"}),
            json!({"relatedApprovalId":"0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b"}),
            json!({"attachments":[{"kind":"run_file","runId":"0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b","seq":3}]}),
        ] {
            let mut v = ok();
            for (k, x) in change.as_object().unwrap() {
                v[k] = x.clone();
            }
            let Ok(changed) = parse(&body(v)) else {
                panic!()
            };
            assert_ne!(digest(&changed), digest(&base));
        }
    }

    #[test]
    fn closed_or_unheld_assignments_are_not_delivered_to() {
        let a = |state: &str, agent: Option<&str>| Assignment {
            key: "api".into(),
            task: String::new(),
            title: String::new(),
            state: state.into(),
            agent: agent.map(str::to_owned),
            agent_name: None,
            run: None,
            mandate: None,
            own_mandate: None,
            steward: false,
            unacknowledged: None,
        };
        assert_eq!(undeliverable(&a("ready", Some("x"))), None);
        assert_eq!(
            undeliverable(&a("accepted", Some("x"))),
            Some("assignment_closed")
        );
        assert_eq!(
            undeliverable(&a("cancelled", None)),
            Some("assignment_closed")
        );
        assert_eq!(undeliverable(&a("ready", None)), Some("no_employee"));
    }
}
