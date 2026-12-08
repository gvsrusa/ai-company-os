//! Claiming one queued draft and committing its receipt; direct interjection into one turn.
use super::queue::{Stored, create, lock_draft};
use super::*;
use crate::resources::TenantScope;
use crate::resources::sessions::turns::compose::{self, ReviewedSend};

fn run_start(ctx: &TenantScope) -> Result<(), Problem> {
    if aicos_authz::can(&ctx.role, "run.start") {
        Ok(())
    } else {
        Err(Problem::ForbiddenDetail(
            "Starting or steering work needs an owner, admin or member role in this organization.",
        ))
    }
}

/// `POST /v1/cowork-sessions/{session_id}/draft-queue/{draft_id}/submit` (task.write; run.start
/// for a command or an interjection): `{expectedRevision, sessionRevision?, effectDigest?}`.
///
/// The draft is claimed and its receipt committed in one transaction:
/// - an ordinary queued message is appended (`sessionRevision` must be the session's message
///   revision, else 412);
/// - a queued command goes through the 14c review, confirmation and admission with the draft's
///   stable client send ID and the reviewed `effectDigest`: one draft, one admission, one turn;
/// - an interjection is submitted to the exact turn it names, while that turn runs and its backend
///   takes interjections; the backend's acknowledgement settles it.
///
/// A draft already claimed returns as it is (200, `replayed: true`), and a lost run hand-off is
/// retried. A stale draft revision is refused (412).
pub(super) async fn submit(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((session, draft)): Path<(String, String)>,
    req: Request,
) -> Response {
    claim(&app, &id, &session, &draft, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn claim(
    app: &App,
    id: &RequestId,
    session: &str,
    draft: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let sid = uuid_param("sessionId", session)?;
    let did = uuid_param("draftId", draft)?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let expected = records::revision_field(obj, "expectedRevision", &mut errors);
    let session_revision = match obj.get("sessionRevision") {
        None => None,
        Some(_) => records::revision_field(obj, "sessionRevision", &mut errors),
    };
    let reviewed = match obj.get("effectDigest") {
        None => None,
        Some(_) => digest_field(obj, "effectDigest", &mut errors),
    };
    input::check_keys(
        obj,
        &["expectedRevision", "sessionRevision", "effectDigest"],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let expected = expected.ok_or(Problem::Internal)?;
    let s = super::session(&mut ctx.tx, &ctx.tenant, &sid, false).await?;
    lock_queue(&mut ctx.tx, &ctx.tenant, &s.company, &sid, &ctx.user).await?;
    let stored = lock_draft(&mut ctx.tx, &sid, &did).await?;
    if !matches!(stored.state.as_str(), "queued" | "failed") {
        // Already claimed: the same receipt; a lost hand-off of its run is retried.
        let run: Option<String> = match &stored.turn {
            None => None,
            Some(t) => {
                sqlx::query_scalar(
                    "SELECT run_id::text FROM cowork_session_turns WHERE id=$1::text::uuid",
                )
                .bind(t)
                .fetch_optional(&mut *ctx.tx)
                .await?
            }
        };
        let queue = lock_queue(&mut ctx.tx, &ctx.tenant, &s.company, &sid, &ctx.user).await?;
        let draft = draft_json(&mut ctx.tx, &did).await?;
        ctx.tx.commit().await?;
        if let Some(run) = run {
            compose::handoff(app, &ctx.tenant, &ctx.user, id, &run).await?;
        }
        return Ok(
            Entity(json!({"draft":draft,"queueRevision":queue,"replayed":true})).into_response(),
        );
    }
    if stored.revision != expected {
        return Err(Problem::PreconditionFailed(
            "This draft changed in another tab. Nothing was sent: reload it, then send it again.",
            Some(stored.revision),
        ));
    }
    let mut run = None;
    match (stored.payload.mode.as_str(), &stored.payload.command) {
        ("interject", _) => {
            run_start(&ctx)?;
            let t = stored.payload.target.as_ref().ok_or(Problem::Internal)?;
            check_target(&mut ctx.tx, &sid, t).await?;
            mark(&mut ctx.tx, &did, None, None).await?;
        }
        ("queue", Some(cmd)) => {
            run_start(&ctx)?;
            let mut missing = Vec::new();
            if session_revision.is_none() {
                missing.push(issue(
                    "sessionRevision",
                    "A command is sent bound to its review",
                ));
            }
            if reviewed.is_none() {
                missing.push(issue(
                    "effectDigest",
                    "A command is sent bound to its review",
                ));
            }
            let (Some(expected), Some(reviewed)) = (session_revision, reviewed) else {
                return Err(input::invalid(missing));
            };
            let Stored {
                payload, client, ..
            } = &stored;
            let send = ReviewedSend {
                client: client.clone(),
                expected,
                body: payload.body.clone(),
                cmd: cmd.clone(),
                pins: payload.pins.clone(),
                reviewed,
            };
            let done = compose::commit(app, &mut ctx, id, &sid, &send).await?;
            let turn = done.dto["turn"]["id"].as_str().ok_or(Problem::Internal)?;
            let message = done.dto["message"]["id"]
                .as_str()
                .ok_or(Problem::Internal)?;
            mark(&mut ctx.tx, &did, Some(message), Some(turn)).await?;
            run = Some(done.run);
        }
        _ => {
            let Some(expected) = session_revision else {
                return Err(input::invalid(vec![issue(
                    "sessionRevision",
                    "A message is sent after the messages you have read",
                )]));
            };
            let message = append(&mut ctx, &sid, &stored, expected).await?;
            mark(&mut ctx.tx, &did, Some(&message), None).await?;
        }
    }
    let queue = bump(&mut ctx.tx, &sid, &ctx.user).await?;
    let draft = draft_json(&mut ctx.tx, &did).await?;
    ctx.tx.commit().await?;
    if let Some(run) = run {
        compose::handoff(app, &ctx.tenant, &ctx.user, id, &run).await?;
    }
    Ok((
        StatusCode::CREATED,
        Entity(json!({"draft":draft,"queueRevision":queue,"replayed":false})),
    )
        .into_response())
}

/// The claim: submitted, with its message and turn (when there are), at the next revision.
async fn mark(
    tx: &mut Tx,
    draft: &str,
    message: Option<&str>,
    turn: Option<&str>,
) -> Result<(), Problem> {
    sqlx::query(
        "UPDATE cowork_session_queued_drafts SET state='submitted',submitted_at=now(),
           message_id=$2::text::uuid,turn_id=$3::text::uuid,failure_code=NULL,failure_detail=NULL,
           revision=revision+1,updated_at=now()
         WHERE id=$1::text::uuid",
    )
    .bind(draft)
    .bind(message)
    .bind(turn)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// Appends an ordinary queued draft as the next message (as `POST …/messages` does), with the
/// draft's client send ID as its client message ID. Returns the message ID.
async fn append(
    ctx: &mut TenantScope,
    sid: &str,
    stored: &Stored,
    expected: i32,
) -> Result<String, Problem> {
    let s = records::session(&mut ctx.tx, sid, true).await?;
    let body = stored.payload.body.as_str();
    let digest = sha256(&records::canonical(body, &[]));
    let prior: Option<(String, String)> = sqlx::query_as(
        "SELECT id::text,content_digest FROM cowork_session_messages
          WHERE session_id=$1::text::uuid AND author_id=$2::text::uuid
            AND client_message_id=$3::text::uuid",
    )
    .bind(sid)
    .bind(&ctx.user)
    .bind(&stored.client)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    if let Some((mid, stored_digest)) = prior {
        return if stored_digest == digest {
            Ok(mid)
        } else {
            Err(Problem::Refused(
                StatusCode::UNPROCESSABLE_ENTITY,
                "idempotency_key_reuse",
                "This draft's send ID was already used for another message. Nothing was sent."
                    .into(),
            ))
        };
    }
    if expected != s.revision {
        return Err(Problem::PreconditionFailed(
            "This session has new messages since you last read it. Nothing was sent: read them, then send again.",
            Some(s.revision),
        ));
    }
    let sequence = s.revision + 1;
    let mid: String = sqlx::query_scalar(
        "INSERT INTO cowork_session_messages
           (tenant_id,session_id,sequence,author_id,client_message_id,body,content_digest)
         VALUES ($1::text::uuid,$2::text::uuid,$3,$4::text::uuid,$5::text::uuid,$6,$7)
         RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(sid)
    .bind(sequence)
    .bind(&ctx.user)
    .bind(&stored.client)
    .bind(body)
    .bind(&digest)
    .fetch_one(&mut *ctx.tx)
    .await?;
    sqlx::query(
        "UPDATE cowork_sessions SET revision=$2,last_used_at=clock_timestamp() WHERE id=$1::text::uuid",
    )
    .bind(sid)
    .bind(sequence)
    .execute(&mut *ctx.tx)
    .await?;
    Ok(mid)
}

/// `POST /v1/cowork-sessions/{session_id}/turns/{turn_id}/interjections` (run.start):
/// `{clientSendId, body, runId, toolRevision}`. Sends one interjection to exactly this turn (its
/// identity as the client saw it) while it runs and its backend takes interjections. It is
/// recorded in the caller's queue as submitted; the same client send ID with the same text
/// returns it (200), with other text is refused (422).
pub(super) async fn interject(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((session, turn)): Path<(String, String)>,
    req: Request,
) -> Response {
    direct(&app, &session, &turn, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn direct(app: &App, session: &str, turn: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "run.start").await?;
    let sid = uuid_param("sessionId", session)?;
    let tid = uuid_param("turnId", turn)?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let client = records::uuid_field(obj, "clientSendId", &mut errors);
    let body = records::body_text(obj, 1, &mut errors);
    let run = records::uuid_field(obj, "runId", &mut errors);
    let tools = digest_field(obj, "toolRevision", &mut errors);
    input::check_keys(
        obj,
        &["clientSendId", "body", "runId", "toolRevision"],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let (Some(client), Some(body), Some(run), Some(tool_revision)) = (client, body, run, tools)
    else {
        return Err(Problem::Internal);
    };
    let s = super::session(&mut ctx.tx, &ctx.tenant, &sid, false).await?;
    lock_queue(&mut ctx.tx, &ctx.tenant, &s.company, &sid, &ctx.user).await?;
    let p = Payload {
        body: body.to_owned(),
        mode: "interject".into(),
        target: Some(Target {
            turn: tid,
            run,
            tool_revision,
        }),
        command: None,
        pins: vec![],
    };
    let (status, did, replayed) = create(
        &mut ctx.tx,
        &ctx.tenant,
        &s,
        &sid,
        &ctx.user,
        &client,
        &p,
        None,
    )
    .await?;
    if !replayed {
        mark(&mut ctx.tx, &did, None, None).await?;
    }
    let queue: i32 = if replayed {
        lock_queue(&mut ctx.tx, &ctx.tenant, &s.company, &sid, &ctx.user).await?
    } else {
        bump(&mut ctx.tx, &sid, &ctx.user).await?
    };
    let draft = draft_json(&mut ctx.tx, &did).await?;
    ctx.tx.commit().await?;
    Ok((
        status,
        Entity(json!({"draft":draft,"queueRevision":queue,"replayed":replayed})),
    )
        .into_response())
}
