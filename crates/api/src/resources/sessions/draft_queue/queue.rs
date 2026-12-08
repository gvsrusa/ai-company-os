//! The caller's queue: read, add, edit, reorder, remove and clear unsent drafts.
use super::*;
use crate::resources::write;

/// `GET /v1/cowork-sessions/{session_id}/draft-queue` (project.read): the caller's own drafts
/// for this session, in order, and the turns an interjection could go to now. Interjections whose
/// turn ended are settled first (returned to the queue, or fenced as `outcome_unknown`).
pub(super) async fn read(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(session): Path<String>,
    headers: HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let sid = uuid_param("sessionId", &session)?;
        let s = super::session(&mut ctx.tx, &ctx.tenant, &sid, false).await?;
        if reconcile(&mut ctx.tx, &ctx.tenant, &sid, &ctx.user).await? {
            bump(&mut ctx.tx, &sid, &ctx.user).await?;
        }
        let v = view(&mut ctx.tx, &sid, &ctx.user, s.revision).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(
            (
                [(axum::http::header::ETAG, format!("\"{}\"", v["revision"]))],
                Entity(v),
            )
                .into_response(),
        )
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// The payload fields of an add (all required but target, command and pins).
fn payload(obj: &Map<String, Value>, sid: &str, errors: &mut Vec<Value>) -> Option<Payload> {
    let body = records::body_text(obj, 1, errors);
    let mode = mode_field(obj, errors);
    let target = match obj.get("target") {
        None | Some(Value::Null) => None,
        v => super::target("target", v, sid, errors),
    };
    let command = match obj.get("command") {
        None | Some(Value::Null) => None,
        v => command(v, errors),
    };
    let pins = pins(obj.get("pins"), errors);
    let p = Payload {
        body: body?.to_owned(),
        mode: mode?,
        target,
        command,
        pins,
    };
    coherent(&p, errors);
    Some(p)
}

/// `POST /v1/cowork-sessions/{session_id}/draft-queue` (task.write):
/// `{clientSendId, expectedRevision, body, deliveryMode, target?, command?, pins?}`.
///
/// - The same `clientSendId` with the same payload returns the original draft (200,
///   `replayed: true`); with another payload it is refused (422).
/// - `expectedRevision` other than the queue's revision is refused (412).
/// - An interjection's target must be this session's unfinished turn as the client saw it (412
///   `session_interjection_target_stale`, 409 `session_interjection_target_completed`) whose
///   backend takes interjections (409 `session_interjection_unsupported`).
/// - Otherwise the draft goes to the end of the queue (201).
pub(super) async fn add(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(session): Path<String>,
    req: Request,
) -> Response {
    insert(&app, &session, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn insert(app: &App, session: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let sid = uuid_param("sessionId", session)?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let client = records::uuid_field(obj, "clientSendId", &mut errors);
    let expected = records::revision_field(obj, "expectedRevision", &mut errors);
    let p = payload(obj, &sid, &mut errors);
    input::check_keys(
        obj,
        &[
            "clientSendId",
            "expectedRevision",
            "body",
            "deliveryMode",
            "target",
            "command",
            "pins",
        ],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let (Some(client), Some(expected), Some(p)) = (client, expected, p) else {
        return Err(Problem::Internal);
    };
    let s = super::session(&mut ctx.tx, &ctx.tenant, &sid, false).await?;
    let revision = lock_queue(&mut ctx.tx, &ctx.tenant, &s.company, &sid, &ctx.user).await?;
    let (status, draft, replayed) = create(
        &mut ctx.tx,
        &ctx.tenant,
        &s,
        &sid,
        &ctx.user,
        &client,
        &p,
        Some((expected, revision)),
    )
    .await?;
    let queue: i32 = if replayed {
        revision
    } else {
        bump(&mut ctx.tx, &sid, &ctx.user).await?
    };
    let draft = draft_json(&mut ctx.tx, &draft).await?;
    ctx.tx.commit().await?;
    Ok((
        status,
        [(
            axum::http::header::ETAG,
            format!("\"{}\"", draft["revision"]),
        )],
        Entity(json!({"draft": draft, "queueRevision": queue, "replayed": replayed})),
    )
        .into_response())
}

/// Records one new draft at the end of the caller's (locked) queue, or finds the draft this
/// client send ID created. `precondition` is `(expected, current)` queue revision, when the
/// caller asserts one. Returns (status, draft ID, replayed).
#[allow(clippy::too_many_arguments)]
pub(super) async fn create(
    tx: &mut Tx,
    tenant: &str,
    s: &records::Session,
    sid: &str,
    user: &str,
    client: &str,
    p: &Payload,
    precondition: Option<(i32, i32)>,
) -> Result<(StatusCode, String, bool), Problem> {
    let digest = p.digest();
    let prior: Option<(String, String)> = sqlx::query_as(
        "SELECT id::text,payload_digest FROM cowork_session_queued_drafts
          WHERE session_id=$1::text::uuid AND user_id=$2::text::uuid
            AND client_send_id=$3::text::uuid",
    )
    .bind(sid)
    .bind(user)
    .bind(client)
    .fetch_optional(&mut **tx)
    .await?;
    if let Some((draft, stored)) = prior {
        if stored != digest {
            return Err(Problem::Refused(
                StatusCode::UNPROCESSABLE_ENTITY,
                "idempotency_key_reuse",
                "This send ID was already used for a different draft. Nothing changed; the original draft stands.".into(),
            ));
        }
        return Ok((StatusCode::OK, draft, true));
    }
    if let Some((expected, current)) = precondition
        && expected != current
    {
        return Err(Problem::PreconditionFailed(
            "Your queue for this session changed in another tab. Nothing was added: reload it, then add the draft again.",
            Some(current),
        ));
    }
    let open: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM cowork_session_queued_drafts
          WHERE session_id=$1::text::uuid AND user_id=$2::text::uuid
            AND (state IN ('queued','failed','outcome_unknown')
                 OR (state='submitted' AND delivery_mode='interject'))",
    )
    .bind(sid)
    .bind(user)
    .fetch_one(&mut **tx)
    .await?;
    if open >= QUEUE_MAX {
        return Err(Problem::Refused(
            StatusCode::CONFLICT,
            "session_draft_queue_full",
            format!(
                "Your queue for this session holds {QUEUE_MAX} unsent drafts. Nothing was added: send or remove one first."
            ),
        ));
    }
    if let Some(t) = &p.target {
        check_target(tx, sid, t).await?;
    }
    let position: i32 = sqlx::query_scalar(
        "SELECT coalesce(max(position),0)+1 FROM cowork_session_queued_drafts
          WHERE session_id=$1::text::uuid AND user_id=$2::text::uuid",
    )
    .bind(sid)
    .bind(user)
    .fetch_one(&mut **tx)
    .await?;
    let command = p.command_json();
    let draft: String = sqlx::query_scalar(
        "INSERT INTO cowork_session_queued_drafts
           (tenant_id,company_id,session_id,user_id,position,client_send_id,body,delivery_mode,
            target_turn_id,command,pins,payload_digest)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6::text::uuid,
                 $7,$8,$9::text::uuid,$10::text::jsonb,$11::text::jsonb,$12)
         RETURNING id::text",
    )
    .bind(tenant)
    .bind(&s.company)
    .bind(sid)
    .bind(user)
    .bind(position)
    .bind(client)
    .bind(&p.body)
    .bind(&p.mode)
    .bind(p.target.as_ref().map(|t| t.turn.as_str()))
    .bind((!command.is_null()).then(|| command.to_string()))
    .bind(pins_json(&p.pins).to_string())
    .bind(&digest)
    .fetch_one(&mut **tx)
    .await?;
    Ok((StatusCode::CREATED, draft, false))
}

/// A draft of the caller as stored, locked.
pub(super) struct Stored {
    pub revision: i32,
    pub state: String,
    pub payload: Payload,
    pub client: String,
    pub turn: Option<String>,
}

pub(super) async fn lock_draft(tx: &mut Tx, sid: &str, draft: &str) -> Result<Stored, Problem> {
    type Row = (
        i32,
        String,
        String,
        String,
        Option<String>,
        Option<String>,
        String,
        String,
        Option<String>,
    );
    let row: Option<Row> = sqlx::query_as(
        "SELECT d.revision,d.state,d.body,d.delivery_mode,d.target_turn_id::text,d.command::text,
                d.pins::text,d.client_send_id::text,d.turn_id::text
           FROM cowork_session_queued_drafts d
          WHERE d.session_id=$1::text::uuid AND d.id=$2::text::uuid FOR UPDATE",
    )
    .bind(sid)
    .bind(draft)
    .fetch_optional(&mut **tx)
    .await?;
    let (revision, state, body, mode, target, cmd, pins_raw, client, turn) =
        row.ok_or(Problem::Missing)?;
    let target = match target {
        None => None,
        Some(t) => {
            let now = turn_now(tx, sid, &t).await?.ok_or(Problem::Internal)?;
            Some(Target {
                turn: t,
                run: now.run,
                tool_revision: now.tool_revision,
            })
        }
    };
    let mut errors = Vec::new();
    let command = match cmd {
        None => None,
        Some(c) => command(Some(&parse(&c)?), &mut errors),
    };
    let pins = pins(Some(&parse(&pins_raw)?), &mut errors);
    if !errors.is_empty() {
        return Err(Problem::Internal);
    }
    Ok(Stored {
        revision,
        state,
        payload: Payload {
            body,
            mode,
            target,
            command,
            pins,
        },
        client,
        turn,
    })
}

/// `PATCH /v1/cowork-sessions/{session_id}/draft-queue/{draft_id}` (task.write, If-Match: the
/// draft's revision): `{body?, deliveryMode?, target?, command?, pins?}`. Only an unsent draft
/// (queued, or refused by its turn) is edited; it is queued again with a new payload digest.
pub(super) async fn edit(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((session, draft)): Path<(String, String)>,
    req: Request,
) -> Response {
    patch(&app, &session, &draft, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn patch(app: &App, session: &str, draft: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let sid = uuid_param("sessionId", session)?;
    let did = uuid_param("draftId", draft)?;
    let expected = write::expected(req.headers())?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    input::check_keys(
        obj,
        &["body", "deliveryMode", "target", "command", "pins"],
        &mut errors,
    );
    if obj.is_empty() {
        errors.push(issue("(body)", "Change at least one field"));
    }
    let body = obj
        .contains_key("body")
        .then(|| records::body_text(obj, 1, &mut errors).map(str::to_owned))
        .flatten();
    let mode = obj
        .contains_key("deliveryMode")
        .then(|| mode_field(obj, &mut errors))
        .flatten();
    let target = obj.get("target").map(|v| match v {
        Value::Null => None,
        v => super::target("target", Some(v), &sid, &mut errors),
    });
    let cmd = obj.get("command").map(|v| match v {
        Value::Null => None,
        v => command(Some(v), &mut errors),
    });
    let new_pins = obj
        .contains_key("pins")
        .then(|| pins(obj.get("pins"), &mut errors));
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let s = super::session(&mut ctx.tx, &ctx.tenant, &sid, false).await?;
    lock_queue(&mut ctx.tx, &ctx.tenant, &s.company, &sid, &ctx.user).await?;
    let stored = lock_draft(&mut ctx.tx, &sid, &did).await?;
    if !matches!(stored.state.as_str(), "queued" | "failed") {
        return Err(not_editable());
    }
    if i64::from(stored.revision) != expected {
        return Err(Problem::PreconditionFailed(
            "This draft changed in another tab. Nothing changed: reload it before editing.",
            Some(stored.revision),
        ));
    }
    let mut p = stored.payload;
    if let Some(b) = body {
        p.body = b;
    }
    if let Some(m) = mode {
        if m == "queue" && target.is_none() {
            p.target = None;
        }
        if m == "interject" && cmd.is_none() {
            p.command = None;
            p.pins.clear();
        }
        p.mode = m;
    }
    let retarget = target.is_some();
    if let Some(t) = target {
        p.target = t;
    }
    if let Some(c) = cmd {
        p.command = c;
    }
    if let Some(x) = new_pins {
        p.pins = x;
    }
    let mut errors = Vec::new();
    coherent(&p, &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    if p.mode == "interject"
        && let Some(t) = &p.target
    {
        // A target the person names now must be the turn as they saw it; one kept from before is
        // checked again when the draft is sent.
        if retarget {
            check_target(&mut ctx.tx, &sid, t).await?;
        }
    }
    let command = p.command_json();
    sqlx::query(
        "UPDATE cowork_session_queued_drafts SET body=$2,delivery_mode=$3,target_turn_id=$4::text::uuid,
           command=$5::text::jsonb,pins=$6::text::jsonb,payload_digest=$7,state='queued',
           failure_code=NULL,failure_detail=NULL,submitted_at=NULL,revision=revision+1,
           updated_at=now()
         WHERE id=$1::text::uuid",
    )
    .bind(&did)
    .bind(&p.body)
    .bind(&p.mode)
    .bind(p.target.as_ref().map(|t| t.turn.as_str()))
    .bind((!command.is_null()).then(|| command.to_string()))
    .bind(pins_json(&p.pins).to_string())
    .bind(p.digest())
    .execute(&mut *ctx.tx)
    .await?;
    let queue = bump(&mut ctx.tx, &sid, &ctx.user).await?;
    let draft = draft_json(&mut ctx.tx, &did).await?;
    ctx.tx.commit().await?;
    Ok((
        [(
            axum::http::header::ETAG,
            format!("\"{}\"", draft["revision"]),
        )],
        Entity(json!({"draft": draft, "queueRevision": queue, "replayed": false})),
    )
        .into_response())
}

/// `DELETE /v1/cowork-sessions/{session_id}/draft-queue/{draft_id}` (task.write, If-Match: the
/// draft's revision): remove one draft that is unsent, refused or settled. An interjection in
/// flight or one whose delivery is unknown stays (409).
pub(super) async fn remove(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((session, draft)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "task.write").await?;
        let sid = uuid_param("sessionId", &session)?;
        let did = uuid_param("draftId", &draft)?;
        let expected = write::expected(&headers)?;
        let s = super::session(&mut ctx.tx, &ctx.tenant, &sid, false).await?;
        lock_queue(&mut ctx.tx, &ctx.tenant, &s.company, &sid, &ctx.user).await?;
        let (revision, state, mode): (i32, String, String) = sqlx::query_as(
            "SELECT revision,state,delivery_mode FROM cowork_session_queued_drafts
              WHERE session_id=$1::text::uuid AND id=$2::text::uuid FOR UPDATE",
        )
        .bind(&sid)
        .bind(&did)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
        if state == "outcome_unknown" || (state == "submitted" && mode == "interject") {
            return Err(not_editable());
        }
        if i64::from(revision) != expected {
            return Err(Problem::PreconditionFailed(
                "This draft changed in another tab. Nothing was removed: reload it first.",
                Some(revision),
            ));
        }
        sqlx::query("DELETE FROM cowork_session_queued_drafts WHERE id=$1::text::uuid")
            .bind(&did)
            .execute(&mut *ctx.tx)
            .await?;
        bump(&mut ctx.tx, &sid, &ctx.user).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(StatusCode::NO_CONTENT.into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// `PUT /v1/cowork-sessions/{session_id}/draft-queue/order` (task.write):
/// `{expectedRevision, order}`. `order` lists every unsent draft of the caller's queue exactly
/// once; a stale queue revision (another tab reordered or changed it) is refused (412).
pub(super) async fn order(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(session): Path<String>,
    req: Request,
) -> Response {
    reorder(&app, &session, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn reorder(app: &App, session: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let sid = uuid_param("sessionId", session)?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let expected = records::revision_field(obj, "expectedRevision", &mut errors);
    let mut ids: Vec<String> = Vec::new();
    match obj.get("order") {
        Some(Value::Array(items)) if items.len() as i64 <= QUEUE_MAX => {
            for (n, v) in items.iter().enumerate() {
                match v.as_str().and_then(crate::resources::parsed_uuid) {
                    Some(u) if !ids.contains(&u.to_string()) => ids.push(u.to_string()),
                    Some(_) => errors.push(issue(&format!("order.{n}"), "Listed twice")),
                    None => errors.push(issue(&format!("order.{n}"), "must be a UUID")),
                }
            }
        }
        other => errors.push(issue(
            "order",
            &format!(
                "Invalid input: expected an array of at most {QUEUE_MAX} draft IDs, received {}",
                type_name(other)
            ),
        )),
    }
    input::check_keys(obj, &["expectedRevision", "order"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let expected = expected.ok_or(Problem::Internal)?;
    let s = super::session(&mut ctx.tx, &ctx.tenant, &sid, false).await?;
    let revision = lock_queue(&mut ctx.tx, &ctx.tenant, &s.company, &sid, &ctx.user).await?;
    if expected != revision {
        return Err(Problem::PreconditionFailed(
            "Your queue for this session changed in another tab. Its order did not change: reload it, then move the draft again.",
            Some(revision),
        ));
    }
    let mut unsent: Vec<String> = sqlx::query_scalar(
        "SELECT id::text FROM cowork_session_queued_drafts
          WHERE session_id=$1::text::uuid AND user_id=$2::text::uuid AND state IN ('queued','failed')",
    )
    .bind(&sid)
    .bind(&ctx.user)
    .fetch_all(&mut *ctx.tx)
    .await?;
    let mut given = ids.clone();
    unsent.sort();
    given.sort();
    if unsent != given {
        return Err(input::invalid(vec![issue(
            "order",
            "List every unsent draft of your queue exactly once",
        )]));
    }
    let base: i32 = sqlx::query_scalar(
        "SELECT coalesce(max(position),0) FROM cowork_session_queued_drafts
          WHERE session_id=$1::text::uuid AND user_id=$2::text::uuid",
    )
    .bind(&sid)
    .bind(&ctx.user)
    .fetch_one(&mut *ctx.tx)
    .await?;
    // New positions above every existing one keep sent drafts where they were.
    for (n, draft) in ids.iter().enumerate() {
        sqlx::query(
            "UPDATE cowork_session_queued_drafts SET position=$2,updated_at=now()
              WHERE id=$1::text::uuid",
        )
        .bind(draft)
        .bind(base + 1 + n as i32)
        .execute(&mut *ctx.tx)
        .await?;
    }
    bump(&mut ctx.tx, &sid, &ctx.user).await?;
    let v = view(&mut ctx.tx, &sid, &ctx.user, s.revision).await?;
    ctx.tx.commit().await?;
    Ok((
        [(axum::http::header::ETAG, format!("\"{}\"", v["revision"]))],
        Entity(v),
    )
        .into_response())
}

/// `DELETE /v1/cowork-sessions/{session_id}/draft-queue` (task.write, If-Match: the queue's
/// revision): remove every unsent draft (queued or refused). Sent drafts, interjections in flight
/// and those whose delivery is unknown stay.
pub(super) async fn clear(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(session): Path<String>,
    headers: HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "task.write").await?;
        let sid = uuid_param("sessionId", &session)?;
        let expected = write::expected_or_zero(&headers)?;
        let s = super::session(&mut ctx.tx, &ctx.tenant, &sid, false).await?;
        let revision = lock_queue(&mut ctx.tx, &ctx.tenant, &s.company, &sid, &ctx.user).await?;
        if i64::from(revision) != expected {
            return Err(Problem::PreconditionFailed(
                "Your queue for this session changed in another tab. Nothing was removed: reload it first.",
                Some(revision),
            ));
        }
        let n = sqlx::query(
            "DELETE FROM cowork_session_queued_drafts
              WHERE session_id=$1::text::uuid AND user_id=$2::text::uuid
                AND state IN ('queued','failed')",
        )
        .bind(&sid)
        .bind(&ctx.user)
        .execute(&mut *ctx.tx)
        .await?
        .rows_affected();
        if n > 0 {
            bump(&mut ctx.tx, &sid, &ctx.user).await?;
        }
        let v = view(&mut ctx.tx, &sid, &ctx.user, s.revision).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(
            (
                [(axum::http::header::ETAG, format!("\"{}\"", v["revision"]))],
                Entity(v),
            )
                .into_response(),
        )
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}
