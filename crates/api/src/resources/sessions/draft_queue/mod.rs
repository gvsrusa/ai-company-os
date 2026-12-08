//! ADR-0242 (Cowork 14d): a personal draft queue per session, queued sends and targeted
//! interjection into one named turn.
//!
//! - **Queue** (`queue`): a person's own drafts for one session, in order. Add, edit, reorder,
//!   remove and clear work on unsent drafts only, each guarded by the draft's revision or the
//!   queue's revision, so two tabs never overwrite each other silently.
//! - **Submit** (`submit`): one queued draft is claimed and its receipt committed in the same
//!   transaction: an ordinary message, a 14c turn (the same review, confirmation and admission
//!   bound to the draft's stable client send ID), or an interjection to the exact turn it names.
//!   `POST …/turns/{turn}/interjections` sends one directly.
//! - **Backend** (`backend`): the turn's run, authenticated by its signed envelope, fetches the
//!   interjections submitted to its own turn (which declares the protocol for that turn) and
//!   acknowledges or refuses each, bound to its payload digest.
//!
//! An interjection never moves to another turn by itself: when its turn ends before the backend
//! fetched it, it returns to the queue for explicit retargeting; when the backend fetched it but
//! the turn ended without an acknowledgement, it is fenced as `outcome_unknown` until the backend
//! settles it.
mod backend;
mod queue;
mod submit;

use super::records::{self, iso, parse};
use super::turns::{Command, Pin, command, pins, pins_json};
use crate::resources::{Tx, input, scope, sha256, uuid_param};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    tenants::{issue, type_name},
};
use axum::{
    Router,
    extract::{Extension, Path, Request, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post, put},
};
use serde_json::{Map, Value, json};
use std::sync::LazyLock;

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/cowork-sessions/{session_id}/draft-queue",
            get(queue::read).post(queue::add).delete(queue::clear),
        )
        .route(
            "/v1/cowork-sessions/{session_id}/draft-queue/order",
            put(queue::order),
        )
        .route(
            "/v1/cowork-sessions/{session_id}/draft-queue/{draft_id}",
            axum::routing::patch(queue::edit).delete(queue::remove),
        )
        .route(
            "/v1/cowork-sessions/{session_id}/draft-queue/{draft_id}/submit",
            post(submit::submit),
        )
        .route(
            "/v1/cowork-sessions/{session_id}/turns/{turn_id}/interjections",
            post(submit::interject),
        )
        .route("/v1/agent-runs/{run_id}/interjections", get(backend::fetch))
        .route(
            "/v1/agent-runs/{run_id}/interjections/{interjection_id}/acknowledgement",
            post(backend::acknowledge),
        )
}

/// At most this many drafts are unsent or in flight in one person's queue for one session.
pub(super) const QUEUE_MAX: i64 = 50;
/// Turns offered as interjection targets (the newest unfinished ones).
pub(super) const TARGETS_MAX: i64 = 20;
pub(super) const MODES: [&str; 2] = ["queue", "interject"];
pub(super) const PROTOCOL: &str = "interjection.v1";

/// The exact turn an interjection is for (`SessionTurnIdentity`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Target {
    pub turn: String,
    pub run: String,
    pub tool_revision: String,
}

/// What a draft says and where it goes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Payload {
    pub body: String,
    pub mode: String,
    pub target: Option<Target>,
    pub command: Option<Command>,
    pub pins: Vec<Pin>,
}

impl Payload {
    /// Binds what was reviewed: body, delivery mode, target identity, command and pins.
    pub fn digest(&self) -> String {
        let canonical = json!({
            "v": 1,
            "body": self.body,
            "mode": self.mode,
            "target": self.target.as_ref().map(|t| json!([t.turn, t.run, t.tool_revision])),
            "command": self.command_json(),
            "pins": pins_json(&self.pins),
        });
        sha256(&format!("aicos session queued draft v1\n{canonical}"))
    }

    pub fn command_json(&self) -> Value {
        self.command.as_ref().map_or(
            Value::Null,
            |c| json!({"name":"run","taskId":c.task,"agentId":c.agent,"planDraftId":c.plan}),
        )
    }
}

/// `SessionTurnIdentity` of session `session`: `{sessionId, turnId, runId, toolRevision}`.
pub(super) fn target(
    key: &str,
    v: Option<&Value>,
    session: &str,
    errors: &mut Vec<Value>,
) -> Option<Target> {
    let Some(obj) = v.and_then(Value::as_object) else {
        errors.push(issue(
            key,
            &format!("Invalid input: expected object, received {}", type_name(v)),
        ));
        return None;
    };
    let mut sub = Vec::new();
    let sid = records::uuid_field(obj, "sessionId", &mut sub);
    let turn = records::uuid_field(obj, "turnId", &mut sub);
    let run = records::uuid_field(obj, "runId", &mut sub);
    let tools = digest_field(obj, "toolRevision", &mut sub);
    input::check_keys(
        obj,
        &["sessionId", "turnId", "runId", "toolRevision"],
        &mut sub,
    );
    if sid.as_deref().is_some_and(|s| s != session) {
        sub.push(issue("sessionId", "The turn must be one of this session's"));
    }
    let ok = sub.is_empty();
    for mut e in sub {
        let p = e["path"].as_str().unwrap_or("").to_owned();
        e["path"] = json!(if p == "(body)" {
            key.to_owned()
        } else {
            format!("{key}.{p}")
        });
        errors.push(e);
    }
    match (turn, run, tools) {
        (Some(turn), Some(run), Some(tool_revision)) if ok => Some(Target {
            turn,
            run,
            tool_revision,
        }),
        _ => None,
    }
}

pub(super) fn digest_field(
    obj: &Map<String, Value>,
    key: &str,
    errors: &mut Vec<Value>,
) -> Option<String> {
    match obj.get(key) {
        Some(Value::String(d)) if input::content_digest(d) => Some(d.clone()),
        other => {
            errors.push(issue(
                key,
                &format!(
                    "Invalid input: expected a sha256: digest, received {}",
                    type_name(other)
                ),
            ));
            None
        }
    }
}

pub(super) fn mode_field(obj: &Map<String, Value>, errors: &mut Vec<Value>) -> Option<String> {
    let before = errors.len();
    input::choice("deliveryMode", obj.get("deliveryMode"), &MODES, errors);
    (errors.len() == before)
        .then(|| {
            obj.get("deliveryMode")
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
        .flatten()
}

/// The coherence of a payload: an interjection names its turn and carries neither a command nor
/// pins; pins need a command.
pub(super) fn coherent(p: &Payload, errors: &mut Vec<Value>) {
    match p.mode.as_str() {
        "interject" => {
            if p.target.is_none() {
                errors.push(issue("target", "An interjection names the turn it is for"));
            }
            if p.command.is_some() {
                errors.push(issue("command", "An interjection carries no command"));
            }
        }
        _ => {
            if p.target.is_some() {
                errors.push(issue(
                    "target",
                    "Only an interjection names a turn; a queued send goes to the session",
                ));
            }
        }
    }
    if p.command.is_none() && !p.pins.is_empty() {
        errors.push(issue("pins", "Files are pinned to a command"));
    }
}

/// One draft (`d`) as JSON text, with its target's identity and state now.
pub(super) static DRAFT_JSON: LazyLock<String> = LazyLock::new(|| {
    format!(
        "json_build_object('id',d.id,'sessionId',d.session_id,'position',d.position,
          'revision',d.revision,'clientSendId',d.client_send_id,'body',d.body,
          'deliveryMode',d.delivery_mode,
          'target',(SELECT json_build_object('sessionId',t.session_id,'turnId',t.id,
                      'runId',t.run_id,'toolRevision',t.tool_revision)
                      FROM cowork_session_turns t
                     WHERE t.tenant_id=d.tenant_id AND t.id=d.target_turn_id),
          'targetState',(SELECT t.state FROM cowork_session_turns t
                          WHERE t.tenant_id=d.tenant_id AND t.id=d.target_turn_id),
          'command',d.command,'pins',d.pins,'payloadDigest',d.payload_digest,'state',d.state,
          'turnId',d.turn_id,'messageId',d.message_id,'acknowledgementId',d.acknowledgement_id,
          'failure',CASE WHEN d.failure_code IS NULL THEN NULL
                         ELSE json_build_object('code',d.failure_code,'detail',d.failure_detail) END,
          'createdAt',{},'updatedAt',{},'submittedAt',{},'acknowledgedAt',{})::text",
        iso!("d.created_at"),
        iso!("d.updated_at"),
        iso!("d.submitted_at"),
        iso!("d.acknowledged_at"),
    )
});

static DRAFT_ONE: LazyLock<String> = LazyLock::new(|| {
    format!(
        "SELECT {} FROM cowork_session_queued_drafts d WHERE d.id=$1::text::uuid",
        *DRAFT_JSON
    )
});

static DRAFT_LIST: LazyLock<String> = LazyLock::new(|| {
    format!(
        "SELECT {} FROM cowork_session_queued_drafts d
          WHERE d.session_id=$1::text::uuid AND d.user_id=$2::text::uuid
          ORDER BY d.position, d.created_at, d.id",
        *DRAFT_JSON
    )
});

pub(super) async fn draft_json(tx: &mut Tx, id: &str) -> Result<Value, Problem> {
    let raw: String = sqlx::query_scalar(DRAFT_ONE.as_str())
        .bind(id)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)?;
    parse(&raw)
}

/// A visible session and the caller's role on it; anything else is not found.
pub(super) async fn session(
    tx: &mut Tx,
    tenant: &str,
    sid: &str,
    lock: bool,
) -> Result<records::Session, Problem> {
    let s = records::session(tx, sid, lock).await?;
    let role: Option<String> =
        sqlx::query_scalar("SELECT auth.cowork_session_role($1::text::uuid,$2::text::uuid)")
            .bind(tenant)
            .bind(sid)
            .fetch_one(&mut **tx)
            .await?;
    role.map(|_| s).ok_or(Problem::Missing)
}

/// The caller's queue for this session (created at revision 0), locked; its revision.
pub(super) async fn lock_queue(
    tx: &mut Tx,
    tenant: &str,
    company: &str,
    sid: &str,
    user: &str,
) -> Result<i32, Problem> {
    sqlx::query(
        "INSERT INTO cowork_session_draft_queues (tenant_id,company_id,session_id,user_id,revision)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,0)
         ON CONFLICT DO NOTHING",
    )
    .bind(tenant)
    .bind(company)
    .bind(sid)
    .bind(user)
    .execute(&mut **tx)
    .await?;
    Ok(sqlx::query_scalar(
        "SELECT revision FROM cowork_session_draft_queues
          WHERE session_id=$1::text::uuid AND user_id=$2::text::uuid FOR UPDATE",
    )
    .bind(sid)
    .bind(user)
    .fetch_one(&mut **tx)
    .await?)
}

/// Moves the caller's queue revision; returns it.
pub(super) async fn bump(tx: &mut Tx, sid: &str, user: &str) -> Result<i32, Problem> {
    Ok(sqlx::query_scalar(
        "UPDATE cowork_session_draft_queues SET revision=revision+1,updated_at=now()
          WHERE session_id=$1::text::uuid AND user_id=$2::text::uuid RETURNING revision",
    )
    .bind(sid)
    .bind(user)
    .fetch_one(&mut **tx)
    .await?)
}

/// The state of a visible turn of this session and whether its backend declared interjection.
pub(super) struct TurnNow {
    pub run: String,
    pub tool_revision: String,
    pub state: String,
    pub interjectable: bool,
}

pub(super) async fn turn_now(
    tx: &mut Tx,
    sid: &str,
    turn: &str,
) -> Result<Option<TurnNow>, Problem> {
    let row: Option<(String, String, String, bool)> = sqlx::query_as(
        "SELECT t.run_id::text,t.tool_revision,t.state,
                EXISTS(SELECT 1 FROM cowork_session_turn_interjection_backends b
                        WHERE b.tenant_id=t.tenant_id AND b.turn_id=t.id)
           FROM cowork_session_turns t
          WHERE t.session_id=$1::text::uuid AND t.id=$2::text::uuid",
    )
    .bind(sid)
    .bind(turn)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(
        row.map(|(run, tool_revision, state, interjectable)| TurnNow {
            run,
            tool_revision,
            state,
            interjectable,
        }),
    )
}

pub(super) fn terminal(state: &str) -> bool {
    matches!(state, "completed" | "failed" | "cancelled")
}

/// The target as named still is this session's turn (same run and tool revision), has not
/// ended, and its backend takes interjections.
pub(super) async fn check_target(tx: &mut Tx, sid: &str, t: &Target) -> Result<(), Problem> {
    let Some(now) = turn_now(tx, sid, &t.turn).await? else {
        return Err(stale_target());
    };
    if now.run != t.run || now.tool_revision != t.tool_revision {
        return Err(stale_target());
    }
    if terminal(&now.state) {
        return Err(target_completed());
    }
    if !now.interjectable {
        return Err(Problem::Refused(
            StatusCode::CONFLICT,
            "session_interjection_unsupported",
            "This turn's backend does not take interjections. Nothing was sent: queue it as an ordinary message instead.".into(),
        ));
    }
    Ok(())
}

pub(super) fn stale_target() -> Problem {
    Problem::Refused(
        StatusCode::PRECONDITION_FAILED,
        "session_interjection_target_stale",
        "That turn is not this session's turn as you saw it (its run or tool revision differs). Nothing was sent: reload and choose the turn again.".into(),
    )
}

pub(super) fn target_completed() -> Problem {
    Problem::Refused(
        StatusCode::CONFLICT,
        "session_interjection_target_completed",
        "That turn has ended. Nothing was sent: choose another turn, or queue it as an ordinary message.".into(),
    )
}

pub(super) fn not_editable() -> Problem {
    Problem::Refused(
        StatusCode::CONFLICT,
        "session_draft_not_editable",
        "This draft was already sent, or its delivery is not settled yet. Nothing changed.".into(),
    )
}

/// Settles the caller's interjections whose turn has ended: one its backend never fetched
/// returns to the queue for retargeting; one it fetched without acknowledging is fenced as
/// `outcome_unknown`. Returns whether anything changed (the caller moves the queue revision).
pub(super) async fn reconcile(
    tx: &mut Tx,
    tenant: &str,
    sid: &str,
    user: &str,
) -> Result<bool, Problem> {
    let turns: Vec<String> = sqlx::query_scalar(
        "SELECT DISTINCT target_turn_id::text FROM cowork_session_queued_drafts
          WHERE session_id=$1::text::uuid AND user_id=$2::text::uuid AND state='submitted'
            AND delivery_mode='interject'",
    )
    .bind(sid)
    .bind(user)
    .fetch_all(&mut **tx)
    .await?;
    for t in &turns {
        // A projection that missed the turn's terminal event catches up first.
        super::turns::sync(tx, tenant, t).await?;
    }
    if turns.is_empty() {
        return Ok(false);
    }
    let n = sqlx::query(
        "UPDATE cowork_session_queued_drafts d SET
           state = CASE WHEN d.delivered_at IS NULL THEN 'queued' ELSE 'outcome_unknown' END,
           failure_code = CASE WHEN d.delivered_at IS NULL
                               THEN 'session_interjection_target_completed'
                               ELSE 'session_interjection_outcome_unknown' END,
           failure_detail = CASE WHEN d.delivered_at IS NULL
             THEN 'Its turn ended before the turn took it. Nothing was delivered: choose another turn, or queue it as an ordinary message.'
             ELSE 'Its turn took it but ended before acknowledging it, so it may or may not have been seen. It stays here until the turn''s backend settles it.' END,
           submitted_at = CASE WHEN d.delivered_at IS NULL THEN NULL ELSE d.submitted_at END,
           revision = d.revision + 1, updated_at = now()
          FROM cowork_session_turns t
         WHERE d.session_id=$1::text::uuid AND d.user_id=$2::text::uuid AND d.state='submitted'
           AND d.delivery_mode='interject' AND t.tenant_id=d.tenant_id AND t.id=d.target_turn_id
           AND t.state IN ('completed','failed','cancelled')",
    )
    .bind(sid)
    .bind(user)
    .execute(&mut **tx)
    .await?
    .rows_affected();
    Ok(n > 0)
}

/// The caller's queue view: `{sessionId, sessionRevision, revision, limit, items, targets}`.
pub(super) async fn view(
    tx: &mut Tx,
    sid: &str,
    user: &str,
    session_revision: i32,
) -> Result<Value, Problem> {
    let revision: Option<i32> = sqlx::query_scalar(
        "SELECT revision FROM cowork_session_draft_queues
          WHERE session_id=$1::text::uuid AND user_id=$2::text::uuid",
    )
    .bind(sid)
    .bind(user)
    .fetch_optional(&mut **tx)
    .await?;
    let items: Vec<String> = sqlx::query_scalar(DRAFT_LIST.as_str())
        .bind(sid)
        .bind(user)
        .fetch_all(&mut **tx)
        .await?;
    let targets: Vec<String> = sqlx::query_scalar(
        "SELECT json_build_object(
                  'identity',json_build_object('sessionId',t.session_id,'turnId',t.id,
                     'runId',t.run_id,'toolRevision',t.tool_revision),
                  'state',t.state,
                  'taskTitle',(SELECT k.title FROM tasks k WHERE k.tenant_id=t.tenant_id AND k.id=t.task_id),
                  'interjection',CASE WHEN EXISTS(SELECT 1 FROM cowork_session_turn_interjection_backends b
                                     WHERE b.tenant_id=t.tenant_id AND b.turn_id=t.id)
                                 THEN 'supported' ELSE 'unsupported' END)::text
           FROM cowork_session_turns t
          WHERE t.session_id=$1::text::uuid AND t.state IN ('queued','running')
          ORDER BY t.created_at DESC, t.id DESC LIMIT $2",
    )
    .bind(sid)
    .bind(TARGETS_MAX)
    .fetch_all(&mut **tx)
    .await?;
    Ok(json!({
        "sessionId": sid,
        "sessionRevision": session_revision,
        "revision": revision.unwrap_or(0),
        "limit": QUEUE_MAX,
        "items": items.iter().map(|r| parse(r)).collect::<Result<Vec<_>, _>>()?,
        "targets": targets.iter().map(|r| parse(r)).collect::<Result<Vec<_>, _>>()?,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b";
    const OTHER: &str = "1b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b";

    fn digest() -> String {
        format!("sha256:{}", "a".repeat(64))
    }

    #[test]
    fn targets_are_strict_and_bound_to_the_session() {
        let ok = json!({"sessionId":ID,"turnId":ID,"runId":OTHER,"toolRevision":digest()});
        let mut errors = vec![];
        let t = target("target", Some(&ok), ID, &mut errors).expect("parses");
        assert!(errors.is_empty(), "{errors:?}");
        assert_eq!((t.turn.as_str(), t.run.as_str()), (ID, OTHER));
        for (bad, path) in [
            (
                json!({"sessionId":OTHER,"turnId":ID,"runId":ID,"toolRevision":digest()}),
                "target.sessionId",
            ),
            (
                json!({"sessionId":ID,"turnId":"x","runId":ID,"toolRevision":digest()}),
                "target.turnId",
            ),
            (
                json!({"sessionId":ID,"turnId":ID,"runId":ID,"toolRevision":"sha256:zz"}),
                "target.toolRevision",
            ),
            (
                json!({"sessionId":ID,"turnId":ID,"runId":ID,"toolRevision":digest(),"x":1}),
                "target",
            ),
            (json!("turn"), "target"),
        ] {
            let mut errors = vec![];
            assert!(
                target("target", Some(&bad), ID, &mut errors).is_none(),
                "{bad}"
            );
            assert!(
                errors.iter().any(|e| e["path"] == path),
                "{bad}: {errors:?}"
            );
        }
    }

    fn payload(mode: &str) -> Payload {
        Payload {
            body: "Also check the totals.".into(),
            mode: mode.into(),
            target: (mode == "interject").then(|| Target {
                turn: ID.into(),
                run: OTHER.into(),
                tool_revision: digest(),
            }),
            command: None,
            pins: vec![],
        }
    }

    #[test]
    fn the_digest_binds_body_mode_target_and_command() {
        let a = payload("interject");
        assert_eq!(a.digest(), payload("interject").digest());
        assert!(a.digest().starts_with("sha256:") && a.digest().len() == 71);
        let mut b = a.clone();
        b.body.push('!');
        assert_ne!(a.digest(), b.digest());
        let mut c = a.clone();
        c.target.as_mut().unwrap().tool_revision = format!("sha256:{}", "b".repeat(64));
        assert_ne!(a.digest(), c.digest());
        let mut d = payload("queue");
        let plain = d.digest();
        d.command = Some(Command {
            task: ID.into(),
            agent: OTHER.into(),
            plan: None,
        });
        assert_ne!(plain, d.digest());
        assert_ne!(plain, payload("interject").digest());
    }

    #[test]
    fn payloads_must_be_coherent() {
        let mut errors = vec![];
        coherent(&payload("interject"), &mut errors);
        coherent(&payload("queue"), &mut errors);
        assert!(errors.is_empty(), "{errors:?}");
        let mut p = payload("interject");
        p.target = None;
        p.command = Some(Command {
            task: ID.into(),
            agent: ID.into(),
            plan: None,
        });
        coherent(&p, &mut errors);
        assert!(errors.iter().any(|e| e["path"] == "target"));
        assert!(errors.iter().any(|e| e["path"] == "command"));
        let mut q = payload("queue");
        q.pins = vec![Pin {
            root: ID.into(),
            manifest: ID.into(),
            entry: "e".into(),
        }];
        let mut errors = vec![];
        coherent(&q, &mut errors);
        assert!(errors.iter().any(|e| e["path"] == "pins"));
        let mut r = payload("queue");
        r.target = payload("interject").target;
        let mut errors = vec![];
        coherent(&r, &mut errors);
        assert!(errors.iter().any(|e| e["path"] == "target"));
    }

    #[test]
    fn only_ended_turns_are_terminal() {
        for s in ["completed", "failed", "cancelled"] {
            assert!(terminal(s));
        }
        for s in ["queued", "running"] {
            assert!(!terminal(s));
        }
    }
}
