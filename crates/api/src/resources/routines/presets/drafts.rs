//! Previewing and approving a recurring routine of one conversation from a preset and, optionally,
//! selected and redacted messages of that conversation.
//!
//! The terms are 19b's: the preset yields the cron expression, the conversation fixes the project
//! (and, for continuing context, the conversation read), and 19b's preview checks the employee,
//! policy, spend authorization, DST handling and caps. The preview adds the conversation, the
//! preset and the history references, and its basis covers all of it. Approval re-runs the
//! preview as the approver and requires that exact basis.
use super::super::recurrence::{Event, materialize, terms, view, write};
use super::{Session, Tx, catalog, digest, request_key, scope, session};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    idempotency::PostKey,
    resources::{TenantScope, change::Change, input, skills::chat_drafts, write as writes},
    tenants::issue,
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use chrono::{DateTime, Utc};
use serde_json::{Map, Value, json};

const KEYS: [&str; 12] = [
    "agentId",
    "title",
    "instruction",
    "preset",
    "history",
    "timeZone",
    "fold",
    "endsAt",
    "missedTrigger",
    "context",
    "occurrenceCapMicros",
    "cumulativeCapMicros",
];
/// The longest instruction (as 19b stores it), in UTF-16 code units.
const INSTRUCTION_MAX: usize = 8000;

/// A resolved draft: 19b's terms plus where they came from.
struct Draft {
    terms: terms::Terms,
    preset: catalog::Chosen,
    history: Option<Vec<chat_drafts::Selected>>,
    seeded: bool,
}

impl Draft {
    fn source_json(&self, with_text: bool) -> Value {
        json!({
            "kind": if self.history.is_some() { "history" } else { "preset" },
            "preset": self.preset.json(),
            "messages": self.history.as_ref().map(|h| h.iter().map(|m| {
                let mut v = json!({"messageId": m.id, "sequence": m.sequence,
                                   "contentDigest": m.digest, "redactions": m.redactions});
                if with_text { v["excerpt"] = json!(m.excerpt); }
                v
            }).collect::<Vec<_>>()),
        })
    }
}

/// The instruction seeded from the selected passages, in conversation order (at most 8000 UTF-16
/// code units).
fn seed(passages: &[chat_drafts::Selected]) -> String {
    let joined = passages
        .iter()
        .map(|p| p.excerpt.trim())
        .filter(|t| !t.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");
    let mut out = String::new();
    let mut units = 0;
    for c in joined.chars() {
        units += c.len_utf16();
        if units > INSTRUCTION_MAX {
            break;
        }
        out.push(c);
    }
    out.trim().to_owned()
}

/// 19b's issue paths in this request's terms.
fn remap(errors: Vec<Value>) -> Vec<Value> {
    errors
        .into_iter()
        .map(|mut e| {
            let path = e["path"].as_str().unwrap_or("").to_owned();
            let mapped = if path == "schedule" {
                "preset".to_owned()
            } else if let Some(rest) = path.strip_prefix("schedule.") {
                format!("preset.{rest}")
            } else if path == "projectId" {
                "sessionId".to_owned()
            } else {
                path
            };
            e["path"] = json!(mapped);
            e
        })
        .collect()
}

/// The conversation's context shorthand: the conversation is the one in the path.
fn context(s: &Session, v: Option<&Value>, errors: &mut Vec<Value>) -> Value {
    match v {
        None => json!({"kind": "fresh"}),
        Some(Value::Object(c)) => {
            let mut c = c.clone();
            if c.get("kind") == Some(&json!("continuing")) {
                if c.contains_key("sessionId") {
                    errors.push(issue(
                        "context.sessionId",
                        "The conversation is the one in the path; omit sessionId",
                    ));
                }
                c.insert("sessionId".into(), json!(s.id));
            }
            Value::Object(c)
        }
        Some(_) => {
            errors.push(issue(
                "context",
                "Expected {kind:'fresh'} or {kind:'continuing', boundary}",
            ));
            json!({"kind": "fresh"})
        }
    }
}

async fn resolve(
    tx: &mut Tx,
    s: &Session,
    obj: &Map<String, Value>,
    extra: &[&str],
) -> Result<Draft, Problem> {
    let mut errors = vec![];
    let keys: Vec<&str> = KEYS.iter().chain(extra).copied().collect();
    input::check_keys(obj, &keys, &mut errors);
    let preset = catalog::parse(obj.get("preset"), &mut errors);
    let context = context(s, obj.get("context"), &mut errors);
    let history = match obj.get("history") {
        None => None,
        Some(Value::Object(h)) => Some(h.clone()),
        Some(_) => {
            errors.push(issue(
                "history",
                "Expected {messages: [{messageId, redactions}]}",
            ));
            None
        }
    };
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let selected = match &history {
        Some(h) => Some(chat_drafts::select_history(tx, &s.id, h).await?),
        None => None,
    };
    let (instruction, seeded) = match (obj.get("instruction"), &selected) {
        (Some(v), _) => (v.clone(), false),
        (None, Some(sel)) => (json!(seed(sel)), true),
        (None, None) => {
            return Err(input::invalid(vec![issue(
                "instruction",
                "Write an instruction, or select messages of the conversation to start from",
            )]));
        }
    };
    let preset = preset.ok_or(Problem::Internal)?;
    let mut t = Map::new();
    t.insert("projectId".into(), json!(s.project));
    t.insert(
        "schedule".into(),
        json!({"kind": "cron", "expression": preset.expression}),
    );
    t.insert("instruction".into(), instruction);
    t.insert("context".into(), context);
    for k in [
        "agentId",
        "title",
        "timeZone",
        "fold",
        "endsAt",
        "missedTrigger",
        "occurrenceCapMicros",
        "cumulativeCapMicros",
    ] {
        if let Some(v) = obj.get(k) {
            t.insert(k.into(), v.clone());
        }
    }
    let terms = terms::parse(&t, &[]).map_err(|e| input::invalid(remap(e)))?;
    Ok(Draft {
        terms,
        preset,
        history: selected,
        seeded,
    })
}

/// 19b's preview of the terms plus the conversation, preset and history references, with a basis
/// over everything shown.
async fn shown(ctx: &mut TenantScope, s: &Session, d: &Draft) -> Result<terms::Preview, Problem> {
    let p = terms::preview(
        &mut ctx.tx,
        &s.company,
        &ctx.user,
        &ctx.role,
        &d.terms,
        Utc::now(),
    )
    .await?;
    let mut dto = p.dto.clone();
    let can = dto["canApprove"].clone();
    if let Some(o) = dto.as_object_mut() {
        o.remove("basis");
        o.remove("canApprove");
        o.insert("conversation".into(), json!({"id": s.id, "title": s.title}));
        o.insert("source".into(), d.source_json(true));
        o.insert("instructionSeeded".into(), json!(d.seeded));
    }
    dto["basis"] = json!(digest("routine-draft v1", &dto));
    dto["canApprove"] = can;
    Ok(terms::Preview {
        dto,
        schedule: p.schedule,
        blocked: p.blocked,
    })
}

pub(super) async fn preview(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(raw): Path<String>,
    req: Request,
) -> Response {
    async move {
        let mut ctx = scope(&app, req.headers(), None, "run.start").await?;
        let s = session(&mut ctx.tx, &raw).await?;
        let d = resolve(&mut ctx.tx, &s, input::object(&req)?, &[]).await?;
        let p = shown(&mut ctx, &s, &d).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(p.dto).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

pub(super) async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(raw): Path<String>,
    req: Request,
) -> Response {
    create_inner(&app, &id, &raw, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn create_inner(
    app: &App,
    id: &RequestId,
    raw: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "run.start").await?;
    let s = session(&mut ctx.tx, raw).await?;
    request_key(req.headers())?;
    let obj = input::object(&req)?;
    let basis = match obj.get("previewBasis").and_then(Value::as_str) {
        Some(b) if super::super::oneshot::terms::basis_shape(b) => b.to_owned(),
        _ => {
            return Err(input::invalid(vec![issue(
                "previewBasis",
                "Expected the basis of the preview being approved (sha256:…)",
            )]));
        }
    };
    let idem = PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        req.uri().path(),
        &Value::Object(obj.clone()),
    )?;
    if let Some((status, body)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return writes::response(status, body);
    }
    let d = resolve(&mut ctx.tx, &s, obj, &["previewBasis"]).await?;
    let t = &d.terms;
    if (t.occurrence_cap > 0 || t.cumulative_cap > 0) && ctx.role != "owner" {
        return Err(write::owner_required());
    }
    let mut p = shown(&mut ctx, &s, &d).await?;
    if p.blocked {
        return Err(write::blocked(&p.dto));
    }
    if p.dto["basis"].as_str() != Some(basis.as_str()) {
        return Err(terms::stale());
    }
    // The revision keeps 19b's preview as approved; where it came from is on the routine row.
    if let Some(o) = p.dto.as_object_mut() {
        for k in ["conversation", "source", "instructionSeeded"] {
            o.remove(k);
        }
    }
    let source = d.source_json(false);
    let source_digest = digest("routine-source v1", &source);
    let key: String = sqlx::query_scalar(
        "INSERT INTO routines (tenant_id, company_id, project_id, agent_id, kind, state, title,
            session_id, source_kind, preset_id, preset_revision, preset_params, source_messages,
            source_digest)
         VALUES ($1::text::uuid, $2::text::uuid, $3::text::uuid, $4::text::uuid, 'recurring', 'enabled',
                 $5, $6::text::uuid, $7, $8, $9, $10::text::jsonb, $11::text::jsonb, $12)
         RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(&s.company)
    .bind(&t.project)
    .bind(&t.agent)
    .bind(&t.title)
    .bind(&s.id)
    .bind(source["kind"].as_str())
    .bind(d.preset.id)
    .bind(catalog::REVISION as i32)
    .bind(d.preset.params.to_string())
    .bind(
        source["messages"]
            .as_array()
            .map(|_| source["messages"].to_string()),
    )
    .bind(&source_digest)
    .fetch_one(&mut *ctx.tx)
    .await?;
    write::insert_revision(&mut ctx, &s.company, &key, 1, t, &p, &basis).await?;
    let at: DateTime<Utc> = sqlx::query_scalar("SELECT clock_timestamp()")
        .fetch_one(&mut *ctx.tx)
        .await?;
    sqlx::query(
        "INSERT INTO routine_schedules (tenant_id, company_id, routine_id, cursor_at)
         VALUES ($1::text::uuid, $2::text::uuid, $3::text::uuid, $4)",
    )
    .bind(&ctx.tenant)
    .bind(&s.company)
    .bind(&key)
    .bind(at)
    .execute(&mut *ctx.tx)
    .await?;
    Event {
        company: &s.company,
        routine: &key,
        revision: 1,
        kind: "approved",
        run: None,
        reason: None,
        skipped: None,
        catch_up: None,
    }
    .record(&mut ctx.tx, &ctx.tenant, &ctx.user, &ctx.role)
    .await?;
    let first = materialize(
        &mut ctx.tx,
        &ctx.tenant,
        &s.company,
        &key,
        1,
        &p.schedule,
        at,
        t.ends,
    )
    .await?;
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &key,
        kind: "routine",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "routine.draft_approved",
        "RoutineDraftApproved",
        json!({"companyId":s.company,"sessionId":s.id,"projectId":t.project,"agentId":t.agent,
               "revision":1,"terms":t.json(),"previewBasis":basis,"source":source,
               "sourceDigest":source_digest,
               "firstDueAt":first.map(super::super::oneshot::terms::iso)}),
        json!({"routineId":key,"companyId":s.company,"sessionId":s.id,"revision":1}),
    )
    .await?;
    let dto = view(&mut ctx.tx, &s.company, &key, &ctx.user, &ctx.role).await?;
    idem.store_status(&mut ctx.tx, StatusCode::CREATED, &dto)
        .await?;
    ctx.tx.commit().await?;
    writes::response(StatusCode::CREATED, dto)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn passage(sequence: i32, excerpt: &str) -> chat_drafts::Selected {
        chat_drafts::Selected {
            id: format!("m{sequence}"),
            sequence,
            digest: String::new(),
            redactions: json!([]),
            excerpt: excerpt.into(),
        }
    }

    #[test]
    fn the_seed_joins_passages_in_order_within_the_bound() {
        assert_eq!(
            seed(&[
                passage(1, " Check billing. "),
                passage(2, "Then [redacted].")
            ]),
            "Check billing.\n\nThen [redacted]."
        );
        let long = "é".repeat(9000);
        assert_eq!(seed(&[passage(1, &long)]).encode_utf16().count(), 8000);
        assert_eq!(seed(&[passage(1, "   ")]), "");
    }

    #[test]
    fn issue_paths_name_this_request() {
        let out = remap(vec![
            json!({"path":"schedule.expression","message":"x"}),
            json!({"path":"schedule","message":"x"}),
            json!({"path":"timeZone","message":"x"}),
        ]);
        let paths: Vec<_> = out.iter().map(|e| e["path"].clone()).collect();
        assert_eq!(
            paths,
            [
                json!("preset.expression"),
                json!("preset"),
                json!("timeZone")
            ]
        );
    }
}
