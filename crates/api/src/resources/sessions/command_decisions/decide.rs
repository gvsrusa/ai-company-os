//! People's decisions on one turn: answer or decline a question, allow or deny an invocation,
//! request a stop of a named command. Each is bound to what was reviewed (the request digest or
//! the command generation), resolves once, and is replayed exactly for the same client key.
use super::read::{decider, snapshot};
use super::shape::{self, Question};
use super::{conflict, policy_violation, refused};
use crate::resources::change::Change;
use crate::resources::{TenantScope, input, scope, uuid_param};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    tenants::issue,
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use serde_json::{Map, Value, json};

use super::super::records;

fn authority_required() -> Problem {
    refused(
        StatusCode::FORBIDDEN,
        "session_decision_authority_required",
        "Only the person who started this turn, or the session's owner or a manager, decides here.",
    )
}

struct Opened {
    ctx: TenantScope,
    sid: String,
    tid: String,
}

/// Session (404 once lost), turn in it (404), and the caller's decision authority (403).
async fn open(
    app: &App,
    headers: &HeaderMap,
    session: &str,
    turn: &str,
) -> Result<Opened, Problem> {
    let mut ctx = scope(app, headers, None, "approval.decide").await?;
    let sid = uuid_param("sessionId", session)?;
    let tid = uuid_param("turnId", turn)?;
    records::session(&mut ctx.tx, &sid, false).await?;
    sqlx::query_scalar::<_, i32>(
        "SELECT 1 FROM cowork_session_turns WHERE session_id=$1::text::uuid AND id=$2::text::uuid",
    )
    .bind(&sid)
    .bind(&tid)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    if !decider(&mut ctx.tx, &ctx.role, &ctx.tenant, &tid).await? {
        return Err(authority_required());
    }
    Ok(Opened { ctx, sid, tid })
}

async fn finish(
    mut o: Opened,
    id: &RequestId,
    replayed: bool,
    audit: Option<(&str, &str, Value)>,
) -> Result<Response, Problem> {
    if let Some((action, event, meta)) = audit {
        Change {
            tenant: &o.ctx.tenant,
            user: &o.ctx.user,
            id,
            key: &o.sid,
            kind: "cowork_session",
            version: 1,
        }
        .record(&mut o.ctx.tx, action, event, meta.clone(), meta)
        .await?;
    }
    let decisions = snapshot(&mut o.ctx.tx, &o.sid, &o.tid, true).await?;
    o.ctx.tx.commit().await?;
    let status = if replayed {
        StatusCode::OK
    } else {
        StatusCode::CREATED
    };
    Ok((
        status,
        Entity(
            json!({"result": if replayed {"replayed"} else {"recorded"}, "decisions": decisions}),
        ),
    )
        .into_response())
}

struct Req {
    kind: String,
    digest: String,
    expired: bool,
    live: bool,
    resolved: Option<String>,
    question: Question,
}

async fn request_row(o: &mut Opened, rid: &str, kind: &str) -> Result<Req, Problem> {
    type Row = (
        String,
        String,
        bool,
        String,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<i32>,
        Option<i32>,
        Option<i32>,
    );
    let r: Row = sqlx::query_as(
        "SELECT r.kind,r.request_digest,r.expires_at<=clock_timestamp(),t.state,p.disposition,r.mode,
                r.options::text,r.min_selections,r.max_selections,r.max_length
           FROM cowork_turn_decision_requests r
           JOIN cowork_session_turns t ON t.tenant_id=r.tenant_id AND t.id=r.turn_id
           LEFT JOIN cowork_turn_decision_responses p ON p.tenant_id=r.tenant_id AND p.request_id=r.id
          WHERE r.id=$1::text::uuid AND r.session_id=$2::text::uuid AND r.turn_id=$3::text::uuid",
    )
    .bind(rid)
    .bind(&o.sid)
    .bind(&o.tid)
    .fetch_optional(&mut *o.ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    if r.0 != kind {
        return Err(Problem::Missing);
    }
    let opts: Value =
        r.6.as_deref()
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or(Value::Null);
    let options = opts
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|o| o["id"].as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();
    Ok(Req {
        kind: r.0,
        digest: r.1,
        expired: r.2,
        live: r.3 == "queued" || r.3 == "running",
        resolved: r.4,
        question: Question {
            mode: r.5.unwrap_or_default(),
            options,
            min: r.7.unwrap_or(0),
            max: r.8.unwrap_or(0),
            max_length: r.9.unwrap_or(0),
        },
    })
}

/// The response this actor already recorded under `client`: `Some(true)` for an exact replay.
async fn prior(
    o: &mut Opened,
    client: &str,
    rid: &str,
    body: &str,
) -> Result<Option<bool>, Problem> {
    let row: Option<(String, String)> = sqlx::query_as(
        "SELECT request_id::text,body_digest FROM cowork_turn_decision_responses
          WHERE actor_id=$1::text::uuid AND client_decision_id=$2::text::uuid",
    )
    .bind(&o.ctx.user)
    .bind(client)
    .fetch_optional(&mut *o.ctx.tx)
    .await?;
    Ok(row.map(|(r, d)| r == rid && d == body))
}

#[allow(clippy::too_many_arguments)]
async fn respond(
    app: &App,
    id: &RequestId,
    req: Request,
    session: &str,
    turn: &str,
    request: &str,
    kind: &'static str,
    disposition_of: fn(&Map<String, Value>, &mut Vec<Value>) -> Option<&'static str>,
) -> Result<Response, Problem> {
    let headers = req.headers().clone();
    let body = input::object(&req)?.clone();
    drop(req);
    let obj = &body;
    let mut o = open(app, &headers, session, turn).await?;
    let rid = uuid_param("requestId", request)?;
    let mut errors = vec![];
    let client = records::uuid_field(obj, "clientDecisionId", &mut errors).unwrap_or_default();
    let digest = shape::digest_field(obj, "requestDigest", &mut errors);
    let disposition = disposition_of(obj, &mut errors);
    let r = request_row(&mut o, &rid, kind).await?;
    let answer = if disposition == Some("answered") {
        Some(shape::answer(obj, &r.question, &mut errors))
    } else {
        None
    };
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let disposition = disposition.unwrap_or_default();
    let answer_v = answer.clone().unwrap_or(Value::Null);
    let body = shape::body_digest(&rid, disposition, &answer_v);
    match prior(&mut o, &client, &rid, &body).await? {
        Some(true) => return finish(o, id, true, None).await,
        Some(false) => return Err(Problem::KeyReuse),
        None => {}
    }
    if let Some(d) = r.resolved {
        return Err(conflict(
            "session_decision_resolved",
            &format!("This was already decided ({d}); nothing changed."),
        ));
    }
    if digest != r.digest {
        return Err(refused(
            StatusCode::PRECONDITION_FAILED,
            "session_decision_stale",
            "What you reviewed is not this request; reload it before deciding.",
        ));
    }
    if r.expired || !r.live {
        return Err(conflict(
            "session_decision_expired",
            "This request expired or its turn ended; nothing was decided.",
        ));
    }
    sqlx::query("SAVEPOINT decision_write")
        .execute(&mut *o.ctx.tx)
        .await?;
    let written = sqlx::query(
        "INSERT INTO cowork_turn_decision_responses (tenant_id,request_id,session_id,turn_id,kind,
           request_digest,disposition,answer,actor_id,client_decision_id,body_digest)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6,$7,$8::text::jsonb,
           $9::text::uuid,$10::text::uuid,$11)",
    )
    .bind(&o.ctx.tenant)
    .bind(&rid)
    .bind(&o.sid)
    .bind(&o.tid)
    .bind(&r.kind)
    .bind(&r.digest)
    .bind(disposition)
    .bind(answer.as_ref().map(Value::to_string))
    .bind(&o.ctx.user)
    .bind(&client)
    .bind(&body)
    .execute(&mut *o.ctx.tx)
    .await;
    if let Err(e) = written {
        sqlx::query("ROLLBACK TO SAVEPOINT decision_write")
            .execute(&mut *o.ctx.tx)
            .await?;
        if records::unique_violation(&e) {
            // Another decision committed first (or this one, under the same key).
            return match prior(&mut o, &client, &rid, &body).await? {
                Some(true) => finish(o, id, true, None).await,
                Some(false) => Err(Problem::KeyReuse),
                None => Err(conflict(
                    "session_decision_resolved",
                    "Someone decided this first; nothing changed.",
                )),
            };
        }
        if policy_violation(&e) {
            return Err(conflict(
                "session_decision_expired",
                "This request expired or its turn ended; nothing was decided.",
            ));
        }
        return Err(e.into());
    }
    let event = match disposition {
        "answered" => "CoworkTurnQuestionAnswered",
        "declined" => "CoworkTurnQuestionDeclined",
        "allowed" => "CoworkTurnInvocationAllowed",
        _ => "CoworkTurnInvocationDenied",
    };
    finish(
        o,
        id,
        false,
        Some((
            "cowork_session.turn_decision",
            event,
            json!({"turnId":turn.to_ascii_lowercase(),"requestId":rid,"disposition":disposition}),
        )),
    )
    .await
}

fn keys(obj: &Map<String, Value>, extra: &[&str], errors: &mut Vec<Value>) {
    let mut k = vec!["clientDecisionId", "requestDigest"];
    k.extend_from_slice(extra);
    input::check_keys(obj, &k, errors);
}

/// `POST …/questions/{request_id}/answer`.
pub(super) async fn answer(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((s, t, r)): Path<(String, String, String)>,
    req: Request,
) -> Response {
    respond(&app, &id, req, &s, &t, &r, "question", |obj, e| {
        keys(obj, &["optionIds", "text"], e);
        Some("answered")
    })
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// `POST …/questions/{request_id}/decline`.
pub(super) async fn decline(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((s, t, r)): Path<(String, String, String)>,
    req: Request,
) -> Response {
    respond(&app, &id, req, &s, &t, &r, "question", |obj, e| {
        keys(obj, &[], e);
        Some("declined")
    })
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// `POST …/invocations/{request_id}/decision` with `decision: allow | deny`.
pub(super) async fn invocation(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((s, t, r)): Path<(String, String, String)>,
    req: Request,
) -> Response {
    respond(&app, &id, req, &s, &t, &r, "invocation", |obj, e| {
        keys(obj, &["decision"], e);
        match obj.get("decision").and_then(Value::as_str) {
            Some("allow") => Some("allowed"),
            Some("deny") => Some("denied"),
            _ => {
                e.push(issue(
                    "decision",
                    "Invalid option: expected one of \"allow\"|\"deny\"",
                ));
                None
            }
        }
    })
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// `POST …/commands/{command_id}/stop` with the generation that was shown.
pub(super) async fn stop(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((s, t, c)): Path<(String, String, String)>,
    req: Request,
) -> Response {
    stop_command(&app, &id, req, &s, &t, &c)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn stop_command(
    app: &App,
    id: &RequestId,
    req: Request,
    session: &str,
    turn: &str,
    command: &str,
) -> Result<Response, Problem> {
    let headers = req.headers().clone();
    let body = input::object(&req)?.clone();
    drop(req);
    let obj = &body;
    let mut o = open(app, &headers, session, turn).await?;
    let cid = uuid_param("commandId", command)?;
    let mut errors = vec![];
    input::check_keys(obj, &["clientDecisionId", "generation"], &mut errors);
    let client = records::uuid_field(obj, "clientDecisionId", &mut errors).unwrap_or_default();
    let generation = input::bounded_integer(obj, "generation", 0, 1, i32::MAX, &mut errors);
    if !obj.contains_key("generation") {
        errors.push(issue(
            "generation",
            "Invalid input: expected number, received undefined",
        ));
    }
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let row: (i32, bool, String, Option<String>) = sqlx::query_as(
        "SELECT c.generation,c.stop_supported,t.state,
                (SELECT x.kind FROM cowork_turn_command_receipts x WHERE x.tenant_id=c.tenant_id
                   AND x.command_id=c.id AND x.kind IN ('terminated','already_terminal','exited'))
           FROM cowork_turn_commands c
           JOIN cowork_session_turns t ON t.tenant_id=c.tenant_id AND t.id=c.turn_id
          WHERE c.id=$1::text::uuid AND c.session_id=$2::text::uuid AND c.turn_id=$3::text::uuid",
    )
    .bind(&cid)
    .bind(&o.sid)
    .bind(&o.tid)
    .fetch_optional(&mut *o.ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    let prior: Option<(String, i32)> = sqlx::query_as(
        "SELECT command_id::text,generation FROM cowork_turn_command_stops
          WHERE actor_id=$1::text::uuid AND client_decision_id=$2::text::uuid",
    )
    .bind(&o.ctx.user)
    .bind(&client)
    .fetch_optional(&mut *o.ctx.tx)
    .await?;
    if let Some((c, g)) = prior {
        if c == cid && g == generation {
            return finish(o, id, true, None).await;
        }
        return Err(Problem::KeyReuse);
    }
    if row.0 != generation {
        return Err(refused(
            StatusCode::PRECONDITION_FAILED,
            "session_command_generation_changed",
            "This command identity now names another generation; nothing was stopped.",
        ));
    }
    if !row.1 {
        return Err(conflict(
            "session_command_stop_unsupported",
            "The backend running this command does not offer a stop for it.",
        ));
    }
    if let Some(k) = row.3 {
        return Err(conflict(
            "session_command_terminal",
            &format!("This command already ended ({k}); there is nothing to stop."),
        ));
    }
    if row.2 != "queued" && row.2 != "running" {
        return Err(conflict(
            "session_command_terminal",
            "The turn already ended; there is nothing to stop.",
        ));
    }
    sqlx::query("SAVEPOINT stop_write")
        .execute(&mut *o.ctx.tx)
        .await?;
    let written = sqlx::query(
        "INSERT INTO cowork_turn_command_stops (tenant_id,command_id,generation,session_id,turn_id,
           actor_id,client_decision_id)
         VALUES ($1::text::uuid,$2::text::uuid,$3,$4::text::uuid,$5::text::uuid,$6::text::uuid,$7::text::uuid)",
    )
    .bind(&o.ctx.tenant)
    .bind(&cid)
    .bind(generation)
    .bind(&o.sid)
    .bind(&o.tid)
    .bind(&o.ctx.user)
    .bind(&client)
    .execute(&mut *o.ctx.tx)
    .await;
    if let Err(e) = written {
        sqlx::query("ROLLBACK TO SAVEPOINT stop_write")
            .execute(&mut *o.ctx.tx)
            .await?;
        if records::unique_violation(&e) {
            return Err(conflict(
                "session_command_stop_requested",
                "A stop of this command was already requested; its receipt shows when it ends.",
            ));
        }
        if policy_violation(&e) {
            return Err(conflict(
                "session_command_terminal",
                "This command ended before the stop was recorded.",
            ));
        }
        return Err(e.into());
    }
    finish(
        o,
        id,
        false,
        Some((
            "cowork_session.command_stop_requested",
            "CoworkTurnCommandStopRequested",
            json!({"turnId":turn.to_ascii_lowercase(),"commandId":cid,"generation":generation}),
        )),
    )
    .await
}
