//! Fork a session through one of its messages: review, then confirm exactly that review.
use super::super::turns::{Pin, pin_states};
use super::*;

/// What a fork never carries, as the review states it.
const EXCLUDED: [&str; 6] = [
    "Messages after the selected one",
    "Unsent drafts and queued drafts",
    "People the parent is shared with",
    "Pending approvals",
    "Runs, turns and any authority to start or continue work",
    "References you can no longer read",
];

/// At most this many distinct file pins are reviewed (the copied turns' pins).
const PINS_MAX: i64 = 50;

/// The visible title and state of one reference `(kind, id)` inside session scope
/// `(company, project)` (the 0208 reference rule), or no row when the caller cannot see it there.
const REFERENCE_VISIBLE: &str = "SELECT EXISTS(
      SELECT 1 FROM objectives o WHERE $1='objective' AND o.id=$2::text::uuid AND o.company_id=$3::text::uuid
      UNION ALL SELECT 1 FROM tasks t WHERE $1='task' AND t.id=$2::text::uuid AND t.project_id=$4::text::uuid
      UNION ALL SELECT 1 FROM agent_runs ar WHERE $1='run' AND ar.id=$2::text::uuid AND ar.project_id=$4::text::uuid
      UNION ALL SELECT 1 FROM plan_drafts d WHERE $1='planDraft' AND d.id=$2::text::uuid AND d.project_id=$4::text::uuid)";

/// A fork as reviewed now, for the caller.
pub(super) struct Review {
    pub parent: Visible,
    pub message: String,
    pub sequence: i32,
    pub prefix: String,
    pub pins: Vec<Value>,
    pub qualified: Vec<Value>,
    /// `{messageId, kind, id}` of every reference the caller can still read.
    pub kept: Vec<Value>,
    pub dropped: i64,
    pub digest: String,
}

pub(super) async fn review(
    tx: &mut Tx,
    tenant: &str,
    sid: &str,
    message: &str,
) -> Result<Review, Problem> {
    let parent = must_see(tx, tenant, sid).await?;
    let sequence: i32 = sqlx::query_scalar(
        "SELECT sequence FROM cowork_session_messages WHERE session_id=$1::text::uuid AND id=$2::text::uuid",
    )
    .bind(sid)
    .bind(message)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or_else(|| {
        Problem::ValidationDetail(
            "That message is not one of this session's. Nothing was forked.".into(),
            json!([issue("messageId", "No such message in this session")]),
        )
    })?;
    let rows: Vec<(i32, String)> = sqlx::query_as(
        "SELECT sequence,content_digest FROM cowork_session_messages
          WHERE session_id=$1::text::uuid AND sequence<=$2 ORDER BY sequence",
    )
    .bind(sid)
    .bind(sequence)
    .fetch_all(&mut **tx)
    .await?;
    let prefix = prefix_digest(&rows);
    // References of the copied messages, checked under the caller's own access now.
    let refs: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT r.message_id::text,r.kind,r.ref_id::text FROM cowork_session_references r
           JOIN cowork_session_messages m ON m.tenant_id=r.tenant_id AND m.id=r.message_id
          WHERE m.session_id=$1::text::uuid AND m.sequence<=$2 ORDER BY m.sequence,r.position",
    )
    .bind(sid)
    .bind(sequence)
    .fetch_all(&mut **tx)
    .await?;
    let mut kept = Vec::new();
    let mut dropped = 0i64;
    for (m, kind, id) in refs {
        let ok: bool = sqlx::query_scalar(REFERENCE_VISIBLE)
            .bind(&kind)
            .bind(&id)
            .bind(&parent.company)
            .bind(&parent.project)
            .fetch_one(&mut **tx)
            .await?;
        if ok {
            kept.push(json!({"messageId": m, "kind": kind, "id": id}));
        } else {
            dropped += 1;
        }
    }
    // File pins of the copied turns, as they stand for the caller now.
    let raw: Vec<String> = sqlx::query_scalar(
        "SELECT DISTINCT p::text FROM cowork_session_turns t
           JOIN cowork_session_messages m ON m.tenant_id=t.tenant_id AND m.id=t.message_id
          CROSS JOIN LATERAL jsonb_array_elements(t.pins) p
          WHERE t.session_id=$1::text::uuid AND m.sequence<=$2 LIMIT $3",
    )
    .bind(sid)
    .bind(sequence)
    .bind(PINS_MAX)
    .fetch_all(&mut **tx)
    .await?;
    let mut pins: Vec<Pin> = raw
        .iter()
        .filter_map(|p| serde_json::from_str::<Value>(p).ok())
        .filter_map(|p| {
            Some(Pin {
                root: p["rootHandle"].as_str()?.to_owned(),
                manifest: p["manifestId"].as_str()?.to_owned(),
                entry: p["entryId"].as_str()?.to_owned(),
            })
        })
        .collect();
    pins.sort_by(|a, b| (&a.root, &a.manifest, &a.entry).cmp(&(&b.root, &b.manifest, &b.entry)));
    let states = pin_states(tx, &parent.project, &pins).await?;
    let qualified: Vec<Value> = states
        .iter()
        .filter(|p| p["state"] == "qualified")
        .map(|p| json!({"rootHandle":p["rootHandle"],"manifestId":p["manifestId"],"entryId":p["entryId"]}))
        .collect();
    let digest = review_digest(sid, message, sequence, &prefix, &states, &kept, dropped);
    Ok(Review {
        parent,
        message: message.to_owned(),
        sequence,
        prefix,
        pins: states,
        qualified,
        kept,
        dropped,
        digest,
    })
}

/// The copied prefix: every message 1..cutoff by sequence and content digest, in order.
pub(super) fn prefix_digest(rows: &[(i32, String)]) -> String {
    let lines: Vec<String> = rows.iter().map(|(s, d)| format!("{s}:{d}")).collect();
    sha256(&format!(
        "aicos session fork prefix v1\n{}",
        lines.join("\n")
    ))
}

/// Binds a confirmation to exactly what was reviewed: parent, cutoff, prefix, each pin's state
/// and which references carry or drop.
pub(super) fn review_digest(
    sid: &str,
    message: &str,
    sequence: i32,
    prefix: &str,
    pins: &[Value],
    kept: &[Value],
    dropped: i64,
) -> String {
    let pins: Vec<Value> = pins
        .iter()
        .map(|p| json!([p["rootHandle"], p["manifestId"], p["entryId"], p["state"]]))
        .collect();
    digest_of(
        "session fork review v1",
        &json!({"parent": sid, "message": message, "sequence": sequence, "prefix": prefix,
                "pins": pins, "kept": kept, "dropped": dropped}),
    )
}

fn suggested(title: &str) -> String {
    let t: String = format!("Fork of {title}")
        .chars()
        .take(records::TITLE_MAX)
        .collect();
    t.trim_end().to_owned()
}

fn preview_json(sid: &str, r: &Review, later: i32) -> Value {
    json!({
        "sessionId": sid,
        "parent": {"sessionId": sid, "title": r.parent.title, "messageId": r.message,
                   "sequence": r.sequence},
        "scope": {"companyId": r.parent.company, "projectId": r.parent.project,
                  "projectName": r.parent.project_name},
        "messageCount": r.sequence,
        "laterMessages": later,
        "prefixDigest": r.prefix,
        "pins": r.pins,
        "references": {"retained": r.kept.len(), "dropped": r.dropped},
        "excluded": EXCLUDED,
        "suggestedTitle": suggested(&r.parent.title),
        "reviewDigest": r.digest,
    })
}

/// `POST /v1/cowork-sessions/{session_id}/forks/preview` (task.write): `{messageId}`. What a fork
/// through that message would copy and leave behind for the caller now. Nothing is written.
pub(super) async fn preview(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(session): Path<String>,
    req: Request,
) -> Response {
    look(&app, &session, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn look(app: &App, session: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let sid = uuid_param("sessionId", session)?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let message = records::uuid_field(obj, "messageId", &mut errors);
    input::check_keys(obj, &["messageId"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let message = message.ok_or(Problem::Internal)?;
    let r = review(&mut ctx.tx, &ctx.tenant, &sid, &message).await?;
    let later = r.parent.revision - r.sequence;
    ctx.tx.commit().await?;
    Ok(Entity(preview_json(&sid, &r, later)).into_response())
}

fn stale() -> Problem {
    refused(
        StatusCode::PRECONDITION_FAILED,
        "session_fork_review_stale",
        "What this fork would copy changed since you reviewed it (a file pin or a reference you could read changed). Nothing was created: review it again.",
    )
}

/// `POST /v1/cowork-sessions/{session_id}/forks` (task.write):
/// `{clientRequestId, messageId, messageSequence, prefixDigest, reviewDigest, title}`.
///
/// - The same `clientRequestId` with the same request returns the original child (200,
///   `replayed: true`); with another request it is refused (422) and nothing is created.
/// - A review that no longer matches (prefix, pins, references) is refused (412); nothing is
///   created.
/// - Otherwise the child is created private to the caller in the parent's project, holding the
///   parent's messages through the selected one (201).
pub(super) async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(session): Path<String>,
    req: Request,
) -> Response {
    write(&app, &session, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn write(app: &App, session: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let sid = uuid_param("sessionId", session)?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let client = records::uuid_field(obj, "clientRequestId", &mut errors);
    let message = records::uuid_field(obj, "messageId", &mut errors);
    let sequence = match obj.get("messageSequence") {
        Some(Value::Number(n))
            if n.as_i64()
                .is_some_and(|v| (1..=i32::MAX as i64).contains(&v)) =>
        {
            n.as_i64().map(|v| v as i32)
        }
        other => {
            errors.push(issue(
                "messageSequence",
                &format!(
                    "Invalid input: expected a positive integer, received {}",
                    type_name(other)
                ),
            ));
            None
        }
    };
    let prefix = digest_field(obj, "prefixDigest", &mut errors);
    let reviewed = digest_field(obj, "reviewDigest", &mut errors);
    let title = title_field(obj, &mut errors).map(str::to_owned);
    input::check_keys(
        obj,
        &[
            "clientRequestId",
            "messageId",
            "messageSequence",
            "prefixDigest",
            "reviewDigest",
            "title",
        ],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let (Some(client), Some(message), Some(sequence), Some(prefix), Some(reviewed), Some(title)) =
        (client, message, sequence, prefix, reviewed, title)
    else {
        return Err(Problem::Internal);
    };
    let request = digest_of(
        "session fork request v1",
        &json!([sid, message, sequence, prefix, reviewed, title]),
    );
    lock_request(&mut ctx.tx, "fork", &ctx.user, &client).await?;
    let prior: Option<(String, String)> = sqlx::query_as(
        "SELECT session_id::text,request_digest FROM cowork_session_lineage
          WHERE origin='fork' AND created_by=$1::text::uuid AND client_request_id=$2::text::uuid",
    )
    .bind(&ctx.user)
    .bind(&client)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    if let Some((child, stored)) = prior {
        if stored != request {
            return Err(key_reuse("fork"));
        }
        let body = created(&mut ctx.tx, &child, true).await?;
        ctx.tx.commit().await?;
        return Ok(Entity(body).into_response());
    }
    let r = review(&mut ctx.tx, &ctx.tenant, &sid, &message).await?;
    if r.sequence != sequence || r.prefix != prefix || r.digest != reviewed {
        return Err(stale());
    }
    let child: String = sqlx::query_scalar(
        "INSERT INTO cowork_sessions (tenant_id,company_id,project_id,owner_id,client_session_id,title)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,gen_random_uuid(),$5)
         RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(&r.parent.company)
    .bind(&r.parent.project)
    .bind(&ctx.user)
    .bind(&title)
    .fetch_one(&mut *ctx.tx)
    .await?;
    sqlx::query(
        "INSERT INTO cowork_session_lineage
           (tenant_id,company_id,project_id,session_id,origin,parent_session_id,parent_message_id,
            parent_sequence,prefix_digest,pins,references_dropped,created_by,client_request_id,
            request_digest)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,'fork',$5::text::uuid,
                 $6::text::uuid,$7,$8,$9::jsonb,$10,$11::text::uuid,$12::text::uuid,$13)",
    )
    .bind(&ctx.tenant)
    .bind(&r.parent.company)
    .bind(&r.parent.project)
    .bind(&child)
    .bind(&sid)
    .bind(&message)
    .bind(sequence)
    .bind(&r.prefix)
    .bind(Value::Array(r.qualified.clone()).to_string())
    .bind(r.dropped as i32)
    .bind(&ctx.user)
    .bind(&client)
    .bind(&request)
    .execute(&mut *ctx.tx)
    .await?;
    sqlx::query(
        "SELECT public.cowork_session_fork_copy($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5::jsonb)",
    )
    .bind(&ctx.tenant)
    .bind(&sid)
    .bind(&child)
    .bind(sequence)
    .bind(Value::Array(r.kept.clone()).to_string())
    .execute(&mut *ctx.tx)
    .await?;
    let body = created(&mut ctx.tx, &child, false).await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(body)).into_response())
}

async fn created(tx: &mut Tx, child: &str, replayed: bool) -> Result<Value, Problem> {
    Ok(json!({
        "session": records::session_json(tx, child).await?,
        "lineage": lineage_json(tx, child).await?,
        "replayed": replayed,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b";

    fn d(c: char) -> String {
        format!("sha256:{}", c.to_string().repeat(64))
    }

    #[test]
    fn the_prefix_binds_every_copied_message_in_order() {
        let a = prefix_digest(&[(1, d('a')), (2, d('b'))]);
        assert_eq!(a, prefix_digest(&[(1, d('a')), (2, d('b'))]));
        assert_ne!(a, prefix_digest(&[(1, d('a'))]));
        assert_ne!(a, prefix_digest(&[(1, d('a')), (2, d('c'))]));
        assert_ne!(a, prefix_digest(&[(2, d('b')), (1, d('a'))]));
    }

    #[test]
    fn the_review_binds_pin_states_and_dropped_references() {
        let pin =
            |state: &str| json!({"rootHandle":ID,"manifestId":ID,"entryId":"e","state":state});
        let base = review_digest(ID, ID, 2, &d('a'), &[pin("qualified")], &[], 0);
        assert_eq!(
            base,
            review_digest(ID, ID, 2, &d('a'), &[pin("qualified")], &[], 0)
        );
        assert_ne!(
            base,
            review_digest(ID, ID, 2, &d('a'), &[pin("unavailable")], &[], 0)
        );
        assert_ne!(
            base,
            review_digest(ID, ID, 2, &d('a'), &[pin("qualified")], &[], 1)
        );
        assert_ne!(
            base,
            review_digest(ID, ID, 3, &d('a'), &[pin("qualified")], &[], 0)
        );
        let kept = [json!({"messageId":ID,"kind":"task","id":ID})];
        assert_ne!(
            base,
            review_digest(ID, ID, 2, &d('a'), &[pin("qualified")], &kept, 0)
        );
    }

    #[test]
    fn the_suggested_title_fits() {
        assert_eq!(suggested("Funnel"), "Fork of Funnel");
        assert_eq!(suggested(&"x".repeat(200)).chars().count(), 200);
    }
}
