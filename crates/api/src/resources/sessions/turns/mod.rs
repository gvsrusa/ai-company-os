//! ADR-0237 (Cowork 14c): compose a governed live turn and resume its ordered events.
//!
//! An ordinary message append still runs nothing. A turn is the one executable path out of a
//! session: a person with a role on the session (owner, manager or participant) and `run.start`
//! reviews an eligible composer action, sees its scope, effect and maximum charge, and confirms it
//! against that exact review. The reviewed message, the turn and the run's authorized dispatch
//! intent are committed together; the run is handed to the execution service after the commit
//! (and by the dispatch reconciler if that hand-off is lost).
//!
//! - **Composer aids** (`compose::actions`): the eligible commands, the ready tasks, employees and
//!   plan drafts they can name, and editable prompt suggestions built from those records.
//! - **Preview / create** (`compose`): the effect is computed by the same readiness assessment a
//!   direct run start uses; its digest binds the confirmation. A retry with the same client send
//!   ID returns the original turn and never dispatches twice.
//! - **Reads** (`read`): the turn, its durable projection and a resumable event stream. Every read
//!   re-checks the session (RLS), the referenced task and run, and the pins; losing access cuts
//!   the delivery off.
//!
//! Frozen for 07d: [`TurnIdentity`] (session, turn, run and effective-tool revision) and the
//! stream cursor scope [`cursor_scope`].
pub(super) mod compose;
mod read;

use super::records::{self, iso, parse};
use crate::resources::{Tx, input, query, scope, sha256, uuid_param};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    tenants::{issue, type_name},
};
use axum::{
    Router,
    extract::{Extension, Path, RawQuery, Request, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde_json::{Value, json};
use std::sync::LazyLock;

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/cowork-sessions/{session_id}/turn-actions",
            get(compose::actions),
        )
        .route(
            "/v1/cowork-sessions/{session_id}/turns/preview",
            post(compose::preview),
        )
        .route(
            "/v1/cowork-sessions/{session_id}/turns",
            get(read::list).post(compose::create),
        )
        .route(
            "/v1/cowork-sessions/{session_id}/turns/{turn_id}",
            get(read::detail),
        )
        .route(
            "/v1/cowork-sessions/{session_id}/turns/{turn_id}/events",
            get(read::events),
        )
}

pub(super) const PINS_MAX: usize = 10;
pub(super) const ENTRY_ID_MAX: usize = 128;
/// A stream cursor older than this is refused as expired; the client reloads the projection.
pub(super) const CURSOR_TTL_SECS: i64 = 15 * 60;
pub(super) const EVENTS_PAGE_MAX: i64 = 200;
pub(super) const PROJECTION_MAX: i64 = 1000;

/// Frozen interface for 07d (session MCP selection): the identity of one turn and the revision
/// of the effective tool set it was authorized with.
#[allow(dead_code)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct TurnIdentity {
    pub session_id: String,
    pub turn_id: String,
    pub run_id: String,
    /// `sha256:` of the sorted effective tool names the turn's run was authorized with.
    pub tool_revision: String,
}

/// The visible turn of a run (07d: the turn an invocation of `run` belongs to), under the
/// caller's RLS: no row when the caller cannot see the session.
#[allow(dead_code)]
pub(crate) async fn identity_of_run(
    tx: &mut Tx,
    run: &str,
) -> Result<Option<TurnIdentity>, Problem> {
    let row: Option<(String, String, String, String)> = sqlx::query_as(
        "SELECT t.session_id::text,t.id::text,t.run_id::text,t.tool_revision
           FROM cowork_session_turns t WHERE t.run_id=$1::text::uuid",
    )
    .bind(run)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(row.map(
        |(session_id, turn_id, run_id, tool_revision)| TurnIdentity {
            session_id,
            turn_id,
            run_id,
            tool_revision,
        },
    ))
}

/// The revision of an effective tool set: order-free, duplicate-free.
pub(super) fn tool_revision(tools: &[String]) -> String {
    let mut sorted = tools.to_vec();
    sorted.sort();
    sorted.dedup();
    sha256(&format!("aicos effective tools v1\n{}", sorted.join("\n")))
}

/// The scope a stream cursor is sealed to: one caller, one session, one turn.
pub(crate) fn cursor_scope(tenant: &str, user: &str, session: &str, turn: &str) -> String {
    format!("cowork-turn-events:{tenant}:{user}:{session}:{turn}")
}

/// A reviewed executable command. Only `run` is offered: one governed run of a ready task of the
/// session's project by one AI employee, optionally linked to one plan draft revision.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Command {
    pub task: String,
    pub agent: String,
    pub plan: Option<String>,
}

pub(super) fn command(v: Option<&Value>, errors: &mut Vec<Value>) -> Option<Command> {
    let Some(obj) = v.and_then(Value::as_object) else {
        errors.push(issue(
            "command",
            &format!("Invalid input: expected object, received {}", type_name(v)),
        ));
        return None;
    };
    let before = errors.len();
    input::choice("name", obj.get("name"), &["run"], errors);
    for e in errors.iter_mut().skip(before) {
        e["path"] = json!("command.name");
    }
    let mut sub = Vec::new();
    let task = records::uuid_field(obj, "taskId", &mut sub);
    let agent = records::uuid_field(obj, "agentId", &mut sub);
    let plan = match obj.get("planDraftId") {
        None | Some(Value::Null) => None,
        Some(_) => records::uuid_field(obj, "planDraftId", &mut sub),
    };
    let mut extra = Vec::new();
    input::check_keys(
        obj,
        &["name", "taskId", "agentId", "planDraftId"],
        &mut extra,
    );
    for mut e in sub {
        let p = e["path"].as_str().unwrap_or("").to_owned();
        e["path"] = json!(format!("command.{p}"));
        errors.push(e);
    }
    for mut e in extra {
        e["path"] = json!("command");
        errors.push(e);
    }
    match (task, agent) {
        (Some(task), Some(agent)) if errors.len() == before => Some(Command { task, agent, plan }),
        _ => None,
    }
}

/// A qualified file pin: one entry of the latest listing of a folder root granted to the
/// session's project.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Pin {
    pub root: String,
    pub manifest: String,
    pub entry: String,
}

pub(super) fn pins(v: Option<&Value>, errors: &mut Vec<Value>) -> Vec<Pin> {
    let mut out: Vec<Pin> = Vec::new();
    let items = match v {
        None => return out,
        Some(Value::Array(items)) => items,
        other => {
            errors.push(issue(
                "pins",
                &format!(
                    "Invalid input: expected array, received {}",
                    type_name(other)
                ),
            ));
            return out;
        }
    };
    if items.len() > PINS_MAX {
        errors.push(issue(
            "pins",
            &format!("Too big: expected array to have <={PINS_MAX} items"),
        ));
    }
    for (n, item) in items.iter().enumerate() {
        let Some(obj) = item.as_object() else {
            errors.push(issue(
                &format!("pins.{n}"),
                &format!(
                    "Invalid input: expected object, received {}",
                    type_name(Some(item))
                ),
            ));
            continue;
        };
        let mut sub = Vec::new();
        let root = records::uuid_field(obj, "rootHandle", &mut sub);
        let manifest = records::uuid_field(obj, "manifestId", &mut sub);
        let entry = match obj.get("entryId") {
            Some(Value::String(s)) if !s.is_empty() && s.chars().count() <= ENTRY_ID_MAX => {
                Some(s.clone())
            }
            other => {
                sub.push(issue(
                    "entryId",
                    &format!(
                        "Invalid input: expected a string of 1 to {ENTRY_ID_MAX} characters, received {}",
                        type_name(other)
                    ),
                ));
                None
            }
        };
        input::check_keys(obj, &["rootHandle", "manifestId", "entryId"], &mut sub);
        for mut e in sub {
            let p = e["path"].as_str().unwrap_or("");
            e["path"] = json!(if p == "(body)" {
                format!("pins.{n}")
            } else {
                format!("pins.{n}.{p}")
            });
            errors.push(e);
        }
        if let (Some(root), Some(manifest), Some(entry)) = (root, manifest, entry) {
            let pin = Pin {
                root,
                manifest,
                entry,
            };
            if out.contains(&pin) {
                errors.push(issue(&format!("pins.{n}"), "The same file is pinned twice"));
            } else {
                out.push(pin);
            }
        }
    }
    out
}

pub(super) fn pins_json(pins: &[Pin]) -> Value {
    Value::Array(
        pins.iter()
            .map(|p| json!({"rootHandle":p.root,"manifestId":p.manifest,"entryId":p.entry}))
            .collect(),
    )
}

/// The state of each pin now, under the caller's RLS: `qualified` while the root is granted to
/// the project (not revoked), the root and its installation are active and the entry is a file of
/// that listing at the root's current generation; otherwise `unavailable`.
pub(super) async fn pin_states(
    tx: &mut Tx,
    project: &str,
    pins: &[Pin],
) -> Result<Vec<Value>, Problem> {
    let mut out = Vec::with_capacity(pins.len());
    for p in pins {
        let row: Option<(String, String)> = sqlx::query_as(
            // Entry names are paths relative to the root (0200).
            "SELECT f.label, e.v->>'name'
               FROM project_folder_grants g
               JOIN folder_roots f ON f.tenant_id = g.tenant_id AND f.id = g.root_id
                                  AND f.status = 'active'
               JOIN worker_installations i ON i.tenant_id = f.tenant_id
                                          AND i.id = f.installation_id AND i.status = 'active'
               JOIN folder_manifests m ON m.tenant_id = f.tenant_id AND m.root_id = f.id
                                      AND m.generation = f.generation
               CROSS JOIN LATERAL jsonb_array_elements(m.entries) e(v)
              WHERE g.project_id = $1::text::uuid AND g.revoked_at IS NULL
                AND f.handle = $2::text::uuid AND m.id = $3::text::uuid
                AND m.last_used_at >= now() - interval '30 days'
                AND e.v->>'id' = $4 AND e.v->>'kind' = 'file'
              LIMIT 1",
        )
        .bind(project)
        .bind(&p.root)
        .bind(&p.manifest)
        .bind(&p.entry)
        .fetch_optional(&mut **tx)
        .await?;
        out.push(match row {
            Some((label, path)) => json!({"rootHandle":p.root,"manifestId":p.manifest,
                "entryId":p.entry,"state":"qualified","label":label,"path":path}),
            None => json!({"rootHandle":p.root,"manifestId":p.manifest,"entryId":p.entry,
                "state":"unavailable","label":null,"path":null}),
        });
    }
    Ok(out)
}

/// One turn (`t`) as JSON text. The caller adds pin states (they are re-evaluated per read).
pub(super) static TURN_JSON: LazyLock<String> = LazyLock::new(|| {
    format!(
        "json_build_object('id',t.id,'sessionId',t.session_id,'messageId',t.message_id,
          'messageSequence',(SELECT m.sequence FROM cowork_session_messages m
                              WHERE m.tenant_id=t.tenant_id AND m.id=t.message_id),
          'actorId',t.actor_id,'clientSendId',t.client_send_id,'command','run',
          'runId',t.run_id,'taskId',t.task_id,'agentId',t.agent_id,
          'plan',CASE WHEN t.plan_draft_id IS NULL THEN NULL
                      ELSE json_build_object('planDraftId',t.plan_draft_id,'version',t.plan_version) END,
          'maximumChargeMicros',t.max_charge_micros,'effectiveTools',to_json(t.effective_tools),
          'toolRevision',t.tool_revision,'effectDigest',t.effect_digest,'state',t.state,
          'lastEventSequence',t.last_event_sequence,'createdAt',{})::text",
        iso!("t.created_at")
    )
});

/// One projected event (`e`) as JSON text.
pub(super) static EVENT_JSON: LazyLock<String> = LazyLock::new(|| {
    format!(
        "(json_build_object('sequence',e.sequence,'sourceEventId',e.source_event_id,
           'kind',e.kind,'occurredAt',{})::jsonb || e.payload)::text",
        iso!("e.occurred_at")
    )
});

pub(super) struct Turn {
    pub json: Value,
    pub pins: Vec<Pin>,
    pub project: String,
    pub run: String,
    pub task: String,
    pub last: i32,
}

/// The visible turn `turn` of session `sid` with its stored pins.
static TURN_ONE: LazyLock<String> = LazyLock::new(|| {
    format!(
        "SELECT {} AS j, t.pins::text, t.project_id::text, t.run_id::text, t.task_id::text,
                t.last_event_sequence
           FROM cowork_session_turns t
          WHERE t.session_id=$1::text::uuid AND t.id=$2::text::uuid",
        *TURN_JSON
    )
});

pub(super) async fn turn(tx: &mut Tx, sid: &str, turn: &str) -> Result<Turn, Problem> {
    let (j, pins_raw, project, run, task, last): (String, String, String, String, String, i32) =
        sqlx::query_as(TURN_ONE.as_str())
            .bind(sid)
            .bind(turn)
            .fetch_optional(&mut **tx)
            .await?
            .ok_or(Problem::Missing)?;
    let stored: Value = parse(&pins_raw)?;
    let mut errors = Vec::new();
    let pins = pins(Some(&stored), &mut errors);
    if !errors.is_empty() {
        return Err(Problem::Internal);
    }
    Ok(Turn {
        json: parse(&j)?,
        pins,
        project,
        run,
        task,
        last,
    })
}

/// Brings the turn's durable projection up to date with its run's committed events.
pub(super) async fn sync(tx: &mut Tx, tenant: &str, turn: &str) -> Result<(), Problem> {
    sqlx::query("SELECT public.cowork_session_turn_sync($1::text::uuid,$2::text::uuid)")
        .bind(tenant)
        .bind(turn)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn commands_are_strict() {
        let id = "0B9E6A3C-1D2E-4F50-8A6B-7C8D9E0F1A2B";
        let mut errors = vec![];
        let c = command(
            Some(&json!({"name":"run","taskId":id,"agentId":id})),
            &mut errors,
        );
        assert!(errors.is_empty(), "{errors:?}");
        assert_eq!(c.unwrap().task, id.to_ascii_lowercase());
        for (bad, path) in [
            (
                json!({"name":"deploy","taskId":id,"agentId":id}),
                "command.name",
            ),
            (
                json!({"name":"run","taskId":"x","agentId":id}),
                "command.taskId",
            ),
            (json!({"name":"run","agentId":id}), "command.taskId"),
            (
                json!({"name":"run","taskId":id,"agentId":id,"x":1}),
                "command",
            ),
            (
                json!({"name":"run","taskId":id,"agentId":id,"planDraftId":"p"}),
                "command.planDraftId",
            ),
            (json!("run"), "command"),
        ] {
            let mut errors = vec![];
            assert!(command(Some(&bad), &mut errors).is_none(), "{bad}");
            assert!(
                errors.iter().any(|e| e["path"] == path),
                "{bad}: {errors:?}"
            );
        }
    }

    #[test]
    fn pins_are_bounded_typed_and_distinct() {
        let id = "0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b";
        let pin = json!({"rootHandle":id,"manifestId":id,"entryId":"e1"});
        let mut errors = vec![];
        assert_eq!(pins(Some(&json!([pin.clone()])), &mut errors).len(), 1);
        assert!(errors.is_empty());
        for (bad, path) in [
            (json!([pin.clone(), pin.clone()]), "pins.1"),
            (
                json!([{"rootHandle":"x","manifestId":id,"entryId":"e"}]),
                "pins.0.rootHandle",
            ),
            (
                json!([{"rootHandle":id,"manifestId":id,"entryId":""}]),
                "pins.0.entryId",
            ),
            (
                json!([{"rootHandle":id,"manifestId":id,"entryId":"e","path":"/etc"}]),
                "pins.0",
            ),
            (Value::Array(vec![pin.clone(); 11]), "pins"),
            (json!({}), "pins"),
        ] {
            let mut errors = vec![];
            pins(Some(&bad), &mut errors);
            assert!(
                errors.iter().any(|e| e["path"] == path),
                "{bad}: {errors:?}"
            );
        }
    }

    #[test]
    fn tool_revision_ignores_order_and_duplicates() {
        let a = tool_revision(&["b".into(), "a".into()]);
        assert_eq!(a, tool_revision(&["a".into(), "b".into(), "a".into()]));
        assert_ne!(a, tool_revision(&["a".into()]));
        assert!(a.starts_with("sha256:") && a.len() == 71);
    }

    #[test]
    fn cursor_scope_binds_caller_session_and_turn() {
        let a = cursor_scope("t", "u", "s", "x");
        assert_ne!(a, cursor_scope("t", "u2", "s", "x"));
        assert_ne!(a, cursor_scope("t", "u", "s2", "x"));
        assert_ne!(a, cursor_scope("t", "u", "s", "x2"));
        assert_ne!(a, cursor_scope("t2", "u", "s", "x"));
    }
}
