//! `@@`: review an exact excerpt of one message and deliver it once to one conversation.
use super::*;

pub(in crate::resources) const EXCERPT_MAX: usize = 4000;
/// A review is confirmable for this long.
pub(in crate::resources) const REVIEW_TTL_SECS: i64 = 15 * 60;
/// Clock skew tolerated on a client-sent expiry.
const SKEW_SECS: i64 = 5;

/// The destination as sent: today only a conversation.
fn destination(v: Option<&Value>, errors: &mut Vec<Value>) -> Option<String> {
    let Some(obj) = v.and_then(Value::as_object) else {
        errors.push(issue(
            "destination",
            &format!("Invalid input: expected object, received {}", type_name(v)),
        ));
        return None;
    };
    let before = errors.len();
    input::choice("kind", obj.get("kind"), &["session"], errors);
    let mut sub = Vec::new();
    let sid = records::uuid_field(obj, "sessionId", &mut sub);
    input::check_keys(obj, &["kind", "sessionId"], &mut sub);
    for e in errors.iter_mut().skip(before) {
        e["path"] = json!("destination.kind");
    }
    for mut e in sub {
        let p = e["path"].as_str().unwrap_or("").to_owned();
        e["path"] = json!(if p == "(body)" {
            "destination".to_owned()
        } else {
            format!("destination.{p}")
        });
        errors.push(e);
    }
    (errors.len() == before).then_some(sid).flatten()
}

fn excerpt_field<'a>(obj: &'a Map<String, Value>, errors: &mut Vec<Value>) -> Option<&'a str> {
    match obj.get("excerpt") {
        Some(Value::String(s)) if s.chars().count() > EXCERPT_MAX => {
            errors.push(issue(
                "excerpt",
                &format!("Too big: expected string to have <={EXCERPT_MAX} characters"),
            ));
            None
        }
        Some(Value::String(s)) if s.trim_matches(input::js_whitespace).is_empty() => {
            errors.push(issue("excerpt", "Choose the text to share"));
            None
        }
        Some(Value::String(s)) => Some(s),
        other => {
            errors.push(issue(
                "excerpt",
                &format!(
                    "Invalid input: expected string, received {}",
                    type_name(other)
                ),
            ));
            None
        }
    }
}

/// Where `excerpt` starts in `body`, in characters, when it is exactly part of it.
pub(super) fn locate(body: &str, excerpt: &str) -> Option<usize> {
    body.find(excerpt).map(|b| body[..b].chars().count())
}

/// A disclosure as reviewed now, for the caller.
pub(super) struct Review {
    pub source: Visible,
    pub sequence: i32,
    pub content_digest: String,
    pub excerpt: String,
    pub start: usize,
    pub excerpt_digest: String,
    pub dest: Visible,
    pub recipients: Vec<Value>,
}

impl Review {
    pub fn digest(&self, sid: &str, message: &str, dest: &str, expires: &str) -> String {
        digest_of(
            "session disclosure review v1",
            &json!({
                "source": [sid, message, self.sequence, self.content_digest],
                "excerpt": [self.excerpt_digest, self.start],
                "destination": ["session", dest, self.dest.metadata_revision],
                "hop": 1,
                "expiresAt": expires,
            }),
        )
    }
}

pub(super) fn excerpt_digest(excerpt: &str) -> String {
    sha256(&format!("aicos session disclosure excerpt v1\n{excerpt}"))
}

fn forbidden() -> Problem {
    refused(
        StatusCode::FORBIDDEN,
        "session_disclosure_forbidden",
        "You can share only your own messages, unless you own or manage this conversation. Nothing was shared.",
    )
}

fn unavailable() -> Problem {
    refused(
        StatusCode::CONFLICT,
        "session_disclosure_destination_unavailable",
        "That conversation is not one you can write in within this project. Nothing was shared.",
    )
}

pub(super) async fn review(
    tx: &mut Tx,
    tenant: &str,
    user: &str,
    sid: &str,
    message: &str,
    raw_excerpt: &str,
    dest_sid: &str,
    lock_dest: bool,
) -> Result<Review, Problem> {
    let source = must_see(tx, tenant, sid).await?;
    let row: Option<(i32, String, String, String)> = sqlx::query_as(
        "SELECT sequence,author_id::text,body,content_digest FROM cowork_session_messages
          WHERE session_id=$1::text::uuid AND id=$2::text::uuid",
    )
    .bind(sid)
    .bind(message)
    .fetch_optional(&mut **tx)
    .await?;
    let Some((sequence, author, body, content_digest)) = row else {
        return Err(Problem::ValidationDetail(
            "That message is not one of this conversation's. Nothing was shared.".into(),
            json!([issue("messageId", "No such message in this conversation")]),
        ));
    };
    if author != user && !matches!(source.role.as_str(), "owner" | "manager") {
        return Err(forbidden());
    }
    let forwarded: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM cowork_session_disclosures
                        WHERE destination_message_id=$1::text::uuid)",
    )
    .bind(message)
    .fetch_one(&mut **tx)
    .await?;
    if forwarded {
        return Err(refused(
            StatusCode::CONFLICT,
            "session_disclosure_forwarding_refused",
            "This message is itself a shared excerpt. Excerpts travel one explicit hop and are never shared again; share from the original instead. Nothing was shared.",
        ));
    }
    let Some(start) = locate(&body, raw_excerpt) else {
        return Err(refused(
            StatusCode::UNPROCESSABLE_ENTITY,
            "session_disclosure_excerpt_mismatch",
            "That text is not exactly part of the message. Nothing was shared: choose text from the message itself.",
        ));
    };
    let excerpt = sanitize(raw_excerpt);
    if excerpt.trim_matches(input::js_whitespace).is_empty() {
        return Err(refused(
            StatusCode::UNPROCESSABLE_ENTITY,
            "session_disclosure_excerpt_mismatch",
            "Nothing shareable is left of that text. Nothing was shared.",
        ));
    }
    if dest_sid == sid {
        return Err(Problem::ValidationDetail(
            "Share into another conversation. Nothing was shared.".into(),
            json!([issue(
                "destination.sessionId",
                "This is the conversation the message is in"
            )]),
        ));
    }
    // A conversation the caller cannot see, of another tenant or another project, is the same
    // refusal: nothing about it is revealed.
    let dest = visible(tx, tenant, dest_sid, lock_dest)
        .await?
        .filter(|d| d.company == source.company && d.project == source.project)
        .ok_or_else(unavailable)?;
    let recipients = recipients(tx, dest_sid).await?;
    Ok(Review {
        source,
        sequence,
        content_digest,
        excerpt_digest: excerpt_digest(&excerpt),
        excerpt,
        start,
        dest,
        recipients,
    })
}

/// Who is in a conversation: its owner and participants with their role.
pub(in crate::resources) async fn recipients(
    tx: &mut Tx,
    sid: &str,
) -> Result<Vec<Value>, Problem> {
    let rows: Vec<String> = sqlx::query_scalar(
        "SELECT json_build_object('userId',s.owner_id,'role','owner')::text
           FROM cowork_sessions s WHERE s.id=$1::text::uuid
         UNION ALL
         SELECT json_build_object('userId',pa.user_id,
                  'role',CASE WHEN pa.can_manage THEN 'manager' ELSE 'participant' END)::text
           FROM cowork_session_participants pa WHERE pa.session_id=$1::text::uuid",
    )
    .bind(sid)
    .fetch_all(&mut **tx)
    .await?;
    rows.iter().map(|r| parse(r)).collect()
}

struct Parsed {
    message: String,
    excerpt: String,
    dest: String,
}

fn parse_common(obj: &Map<String, Value>, errors: &mut Vec<Value>) -> Option<Parsed> {
    let message = records::uuid_field(obj, "messageId", errors);
    let excerpt = excerpt_field(obj, errors).map(str::to_owned);
    let dest = destination(obj.get("destination"), errors);
    Some(Parsed {
        message: message?,
        excerpt: excerpt?,
        dest: dest?,
    })
}

/// `POST /v1/cowork-sessions/{session_id}/disclosures/preview` (task.write):
/// `{messageId, excerpt, destination}`. Exactly what would be delivered, where, and to whom, with
/// the review's expiry and digest. Nothing is written.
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
    let p = parse_common(obj, &mut errors);
    input::check_keys(obj, &["messageId", "excerpt", "destination"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let p = p.ok_or(Problem::Internal)?;
    let r = review(
        &mut ctx.tx,
        &ctx.tenant,
        &ctx.user,
        &sid,
        &p.message,
        &p.excerpt,
        &p.dest,
        false,
    )
    .await?;
    ctx.tx.commit().await?;
    let expires = iso_ms(chrono::Utc::now() + chrono::Duration::seconds(REVIEW_TTL_SECS));
    {
        Ok(Entity(json!({
            "source": {"sessionId": sid, "messageId": p.message, "sequence": r.sequence,
                       "contentDigest": r.content_digest},
            "excerpt": r.excerpt,
            "excerptStart": r.start,
            "excerptDigest": r.excerpt_digest,
            "destination": {"kind": "session", "sessionId": p.dest, "title": r.dest.title,
                            "projectName": r.dest.project_name,
                            "recipientRevision": r.dest.metadata_revision,
                            "recipients": r.recipients},
            "hop": 1,
            "expiresAt": expires,
            "reviewDigest": r.digest(&sid, &p.message, &p.dest, &expires),
        }))
        .into_response())
    }
}

/// Whether a client-sent review expiry is still open now (and no later than a review allows).
pub(in crate::resources) fn expiry_open(
    expires: chrono::DateTime<chrono::Utc>,
    now: chrono::DateTime<chrono::Utc>,
) -> bool {
    expires > now && expires <= now + chrono::Duration::seconds(REVIEW_TTL_SECS + SKEW_SECS)
}

/// `POST /v1/cowork-sessions/{session_id}/disclosures` (task.write):
/// `{clientRequestId, messageId, excerpt, destination, recipientRevision, expiresAt,
/// reviewDigest}`.
///
/// - The same `clientRequestId` with the same request returns the original delivery (200,
///   `replayed: true`); another request under it (for instance a changed excerpt) is refused
///   (422). Nothing is delivered twice.
/// - An expired review, a destination whose people changed (`recipientRevision`) or any other
///   difference from the review is refused (412); nothing is delivered.
/// - Otherwise, with both ends checked again in this transaction, the excerpt becomes the
///   caller's next message in the destination and the receipt is recorded (201).
pub(super) async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(session): Path<String>,
    req: Request,
) -> Response {
    deliver(&app, &session, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn deliver(app: &App, session: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let sid = uuid_param("sessionId", session)?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let client = records::uuid_field(obj, "clientRequestId", &mut errors);
    let p = parse_common(obj, &mut errors);
    let recipient_revision = records::revision_field(obj, "recipientRevision", &mut errors);
    let expires = match obj.get("expiresAt") {
        Some(Value::String(s)) => match chrono::DateTime::parse_from_rfc3339(s) {
            Ok(t) => Some((t.with_timezone(&chrono::Utc), s.clone())),
            Err(_) => {
                errors.push(issue("expiresAt", "Invalid ISO datetime"));
                None
            }
        },
        other => {
            errors.push(issue(
                "expiresAt",
                &format!(
                    "Invalid input: expected string, received {}",
                    type_name(other)
                ),
            ));
            None
        }
    };
    let reviewed = digest_field(obj, "reviewDigest", &mut errors);
    input::check_keys(
        obj,
        &[
            "clientRequestId",
            "messageId",
            "excerpt",
            "destination",
            "recipientRevision",
            "expiresAt",
            "reviewDigest",
        ],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let (
        Some(client),
        Some(p),
        Some(recipient_revision),
        Some((expires, expires_raw)),
        Some(reviewed),
    ) = (client, p, recipient_revision, expires, reviewed)
    else {
        return Err(Problem::Internal);
    };
    let request = digest_of(
        "session disclosure request v1",
        &json!([
            sid,
            p.message,
            p.excerpt,
            p.dest,
            recipient_revision,
            expires_raw,
            reviewed
        ]),
    );
    lock_request(&mut ctx.tx, "disclosure", &ctx.user, &client).await?;
    let prior: Option<(String, String)> = sqlx::query_as(
        "SELECT id::text,request_digest FROM cowork_session_disclosures
          WHERE actor_id=$1::text::uuid AND client_request_id=$2::text::uuid",
    )
    .bind(&ctx.user)
    .bind(&client)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    if let Some((did, stored)) = prior {
        if stored != request {
            return Err(key_reuse("excerpt or destination"));
        }
        let d = disclosure_json(&mut ctx.tx, &did).await?;
        ctx.tx.commit().await?;
        return Ok(Entity(json!({"disclosure": d, "replayed": true})).into_response());
    }
    if !expiry_open(expires, chrono::Utc::now()) {
        return Err(refused(
            StatusCode::PRECONDITION_FAILED,
            "session_disclosure_review_expired",
            "This review expired. Nothing was shared: review the excerpt and destination again.",
        ));
    }
    let r = review(
        &mut ctx.tx,
        &ctx.tenant,
        &ctx.user,
        &sid,
        &p.message,
        &p.excerpt,
        &p.dest,
        true,
    )
    .await?;
    if r.dest.metadata_revision != recipient_revision {
        return Err(refused(
            StatusCode::PRECONDITION_FAILED,
            "session_disclosure_review_stale",
            "Who is in that conversation changed since you reviewed it. Nothing was shared: review the recipients again.",
        ));
    }
    if r.digest(&sid, &p.message, &p.dest, &expires_raw) != reviewed {
        return Err(refused(
            StatusCode::PRECONDITION_FAILED,
            "session_disclosure_review_stale",
            "What would be shared is not what you reviewed. Nothing was shared: review it again.",
        ));
    }
    // The excerpt becomes the caller's next message in the destination (the 0208 append).
    let sequence = r.dest.revision + 1;
    let content = sha256(&records::canonical(&r.excerpt, &[]));
    let mid: String = sqlx::query_scalar(
        "INSERT INTO cowork_session_messages
           (tenant_id,session_id,sequence,author_id,client_message_id,body,content_digest)
         VALUES ($1::text::uuid,$2::text::uuid,$3,$4::text::uuid,$5::text::uuid,$6,$7)
         RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(&p.dest)
    .bind(sequence)
    .bind(&ctx.user)
    .bind(&client)
    .bind(&r.excerpt)
    .bind(&content)
    .fetch_one(&mut *ctx.tx)
    .await?;
    sqlx::query(
        "UPDATE cowork_sessions SET revision=$2,last_used_at=clock_timestamp() WHERE id=$1::text::uuid",
    )
    .bind(&p.dest)
    .bind(sequence)
    .execute(&mut *ctx.tx)
    .await?;
    let did: String = sqlx::query_scalar(
        "INSERT INTO cowork_session_disclosures
           (tenant_id,company_id,project_id,source_session_id,source_message_id,source_sequence,
            source_content_digest,excerpt,excerpt_start,excerpt_digest,destination_session_id,
            destination_message_id,recipient_revision,actor_id,client_request_id,request_digest,
            review_expires_at)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,$6,$7,
                 $8,$9,$10,$11::text::uuid,$12::text::uuid,$13,$14::text::uuid,$15::text::uuid,$16,
                 $17::timestamptz)
         RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(&r.source.company)
    .bind(&r.source.project)
    .bind(&sid)
    .bind(&p.message)
    .bind(r.sequence)
    .bind(&r.content_digest)
    .bind(&r.excerpt)
    .bind(r.start as i32)
    .bind(&r.excerpt_digest)
    .bind(&p.dest)
    .bind(&mid)
    .bind(recipient_revision)
    .bind(&ctx.user)
    .bind(&client)
    .bind(&request)
    .bind(&expires_raw)
    .fetch_one(&mut *ctx.tx)
    .await?;
    let d = disclosure_json(&mut ctx.tx, &did).await?;
    ctx.tx.commit().await?;
    Ok((
        StatusCode::CREATED,
        Entity(json!({"disclosure": d, "replayed": false})),
    )
        .into_response())
}

/// One receipt as the reader sees it: the source named only while they can read it.
async fn disclosure_json(tx: &mut Tx, did: &str) -> Result<Value, Problem> {
    let raw: String = sqlx::query_scalar(DISCLOSURE_ONE.as_str())
        .bind(did)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)?;
    parse(&raw)
}

static DISCLOSURE_ONE: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
    format!(
        "SELECT json_build_object('id',d.id,'state','delivered',
            'proof',json_build_object('disclosureId',d.id,'sourceSessionId',d.source_session_id,
               'sourceMessageId',d.source_message_id,'sourceSequence',d.source_sequence,
               'sourceContentDigest',d.source_content_digest,'excerptDigest',d.excerpt_digest,
               'destinationSessionId',d.destination_session_id,
               'destinationMessageId',d.destination_message_id,
               'recipientRevision',d.recipient_revision,'hop',d.hop),
            'source',CASE WHEN EXISTS(SELECT 1 FROM cowork_sessions x
                                       WHERE x.tenant_id=d.tenant_id AND x.id=d.source_session_id)
                          THEN json_build_object('sessionId',d.source_session_id,'readable',true,
                                 'title',(SELECT x.title FROM cowork_sessions x
                                           WHERE x.tenant_id=d.tenant_id AND x.id=d.source_session_id))
                          ELSE NULL END,
            'destination',{},
            'excerpt',d.excerpt,'excerptStart',d.excerpt_start,'actorId',d.actor_id,
            'expiresAt',{},'deliveredAt',{})::text
           FROM cowork_session_disclosures d WHERE d.id=$1::text::uuid",
        other_end("d.destination_session_id", "d.destination_message_id"),
        iso!("d.review_expires_at"),
        iso!("d.delivered_at"),
    )
});

/// `GET /v1/cowork-sessions/{session_id}/disclosures/{disclosure_id}` (project.read): one
/// receipt of an excerpt this session sent or received, while the reader can see this session.
pub(super) async fn detail(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((session, disclosure)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let sid = uuid_param("sessionId", &session)?;
        let did = uuid_param("disclosureId", &disclosure)?;
        must_see(&mut ctx.tx, &ctx.tenant, &sid).await?;
        let here: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM cowork_session_disclosures
                            WHERE id=$1::text::uuid
                              AND $2::text::uuid IN (source_session_id,destination_session_id))",
        )
        .bind(&did)
        .bind(&sid)
        .fetch_one(&mut *ctx.tx)
        .await?;
        if !here {
            return Err(Problem::Missing);
        }
        let d = disclosure_json(&mut ctx.tx, &did).await?;
        ctx.tx.commit().await?;
        Ok(Entity(d).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn excerpts_must_be_exactly_part_of_the_message() {
        assert_eq!(locate("Ship the totals today", "the totals"), Some(5));
        assert_eq!(locate("héllo wörld", "wörld"), Some(6));
        assert_eq!(locate("Ship the totals", "the Totals"), None);
        assert_eq!(locate("short", "longer than short"), None);
    }

    #[test]
    fn destinations_are_strict() {
        let id = "0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b";
        let mut errors = vec![];
        assert_eq!(
            destination(Some(&json!({"kind":"session","sessionId":id})), &mut errors),
            Some(id.to_owned())
        );
        assert!(errors.is_empty(), "{errors:?}");
        for (bad, path) in [
            (
                json!({"kind":"assignment","sessionId":id}),
                "destination.kind",
            ),
            (
                json!({"kind":"session","sessionId":"x"}),
                "destination.sessionId",
            ),
            (
                json!({"kind":"session","sessionId":id,"tenantId":id}),
                "destination",
            ),
            (json!("session"), "destination"),
        ] {
            let mut errors = vec![];
            assert!(destination(Some(&bad), &mut errors).is_none(), "{bad}");
            assert!(
                errors.iter().any(|e| e["path"] == path),
                "{bad}: {errors:?}"
            );
        }
    }

    #[test]
    fn excerpts_are_bounded_and_not_blank() {
        let obj = |v: Value| v.as_object().unwrap().clone();
        for bad in [
            json!({"excerpt":"   "}),
            json!({"excerpt":"x".repeat(EXCERPT_MAX + 1)}),
            json!({"excerpt":3}),
            json!({}),
        ] {
            let mut errors = vec![];
            let o = obj(bad.clone());
            assert!(excerpt_field(&o, &mut errors).is_none(), "{bad}");
        }
        let mut errors = vec![];
        let o = obj(json!({"excerpt":"ok"}));
        assert_eq!(excerpt_field(&o, &mut errors), Some("ok"));
    }

    #[test]
    fn a_review_expiry_is_open_only_within_its_window() {
        let now = chrono::Utc::now();
        assert!(expiry_open(now + chrono::Duration::seconds(60), now));
        assert!(!expiry_open(now - chrono::Duration::seconds(1), now));
        assert!(!expiry_open(
            now + chrono::Duration::seconds(REVIEW_TTL_SECS + 60),
            now
        ));
    }
}
