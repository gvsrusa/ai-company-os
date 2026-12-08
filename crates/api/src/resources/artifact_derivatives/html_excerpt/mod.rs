//! Cowork 22e (ADR-0233 addendum, ADR-0244): select part of authorized HTML and attach its
//! sanitized text to one chosen conversation.
//!
//! - **Blocks** (profile `html-excerpt-v1`): the authorized HTML bytes become numbered blocks of
//!   visible plain text ([`blocks`]), stored like any other derivative (deduplicated by source
//!   revision, build and profile; retired and disposed with its build). The selector shows these
//!   blocks; the client never sends HTML or text.
//! - **Preview** (`POST /v1/tasks/{task_id}/html-excerpts/preview`): a block range of the exact
//!   source revision, re-derived from bytes read and hashed again now, with the destination, who
//!   is in it, the review's expiry and its digest. Nothing is written.
//! - **Attach** (`POST /v1/cowork-sessions/{session_id}/html-excerpts`): with the source and the
//!   destination checked again in one transaction, the reviewed text becomes the caller's next
//!   message in that conversation (referencing the task), exactly once per client request. No
//!   model is called and no turn starts.
mod blocks;

use super::inert::{Derivation, Page, sniff};
use super::source::SourceRevision;
use super::*;
use crate::resources::sessions::lineage::{
    self, Visible,
    disclose::{EXCERPT_MAX, REVIEW_TTL_SECS, expiry_open, recipients},
};
use crate::resources::sessions::records;
use crate::tenants::{issue, type_name};
use axum::extract::Request;
use axum::http::StatusCode;
use axum::routing::post;
use serde_json::Map;

pub(in crate::resources) const BUILD: &str = "aicos-html-excerpt@2026.12.1";
pub(in crate::resources) const PROFILE: &str = "html-excerpt-v1";
pub(super) const HTML_EXCERPT: Profile = Profile {
    build: BUILD,
    profile: PROFILE,
    derive,
};

/// Largest HTML source read, blocks per stored page, and blocks one excerpt may span.
const SOURCE_MAX: usize = 1_048_576;
const PAGE_BLOCKS: usize = 200;
const EXCERPT_BLOCKS: usize = 50;

pub(super) fn router() -> axum::Router<App> {
    axum::Router::new()
        .route("/v1/tasks/{task_id}/html-excerpts/preview", post(preview))
        .route(
            "/v1/cowork-sessions/{session_id}/html-excerpts",
            post(attach),
        )
}

pub(super) fn bounds() -> Value {
    json!({"sourceBytes":SOURCE_MAX,"blocks":blocks::BLOCKS_MAX,"blockChars":blocks::BLOCK_CHARS,
        "blocksPerPage":PAGE_BLOCKS,"excerptBlocks":EXCERPT_BLOCKS,"excerptChars":EXCERPT_MAX})
}

fn refuse(outcome: &'static str, reason: &'static str) -> Derivation {
    Derivation::Refused {
        outcome,
        reason,
        format: Some("html"),
    }
}

/// Visible text only, or why there is none. Never stores markup.
fn source_text<'a>(mime: &str, bytes: &'a [u8]) -> Result<&'a str, (&'static str, &'static str)> {
    if mime != "text/html; charset=utf-8" {
        return Err(("unsupported", "not_html"));
    }
    if sniff(bytes).is_some() {
        return Err(("corrupted", "type_mismatch"));
    }
    let text = std::str::from_utf8(bytes).map_err(|_| ("corrupted", "invalid_encoding"))?;
    if text.contains('\0') {
        return Err(("corrupted", "invalid_encoding"));
    }
    if bytes.len() > SOURCE_MAX {
        return Err(("unsupported", "exceeds_limits"));
    }
    Ok(text.strip_prefix('\u{FEFF}').unwrap_or(text))
}

fn derive(mime: &str, _path: Option<&str>, bytes: &[u8]) -> Derivation {
    let text = match source_text(mime, bytes) {
        Ok(t) => t,
        Err((o, r)) => return refuse(o, r),
    };
    let x = blocks::extract(text);
    if x.blocks.is_empty() {
        return refuse("unsupported", "no_viewer_content");
    }
    let total = x.blocks.len();
    let pages = x
        .blocks
        .chunks(PAGE_BLOCKS)
        .enumerate()
        .map(|(i, chunk)| {
            let items: Vec<Value> = chunk
                .iter()
                .enumerate()
                .map(|(k, b)| {
                    json!({"index":i * PAGE_BLOCKS + k,"tag":b.tag,"text":b.text,
                        "truncated":b.truncated})
                })
                .collect();
            Page {
                kind: "table",
                mime: "application/json",
                bytes: serde_json::to_vec(&json!({"first":i * PAGE_BLOCKS,"total":total,
                    "blocks":items}))
                .expect("JSON of blocks"),
                width: None,
                height: None,
                truncated: chunk.iter().any(|b| b.truncated),
            }
        })
        .collect();
    let mut fidelity = x.removed;
    fidelity.truncate(10);
    Derivation::Available {
        format: "html",
        pages,
        truncated: x.truncated,
        fidelity,
    }
}

fn refused(status: StatusCode, code: &'static str, detail: &str) -> Problem {
    Problem::Refused(status, code, detail.to_owned())
}

/// A reviewed excerpt: the authorized source, the exact text and where it goes.
struct Review {
    context: Value,
    rev: SourceRevision,
    excerpt: String,
    excerpt_digest: String,
    removed: Vec<&'static str>,
    dest: Visible,
    recipients: Vec<Value>,
}

impl Review {
    fn digest(
        &self,
        task: &str,
        range: (usize, usize),
        dest: &str,
        recipient_revision: i32,
        expires: &str,
    ) -> String {
        let c = &self.context;
        lineage::digest_of(
            "html excerpt review v1",
            &json!({
                "source": [task, c["taskVersion"], c["transitionId"], c["position"], c["criterion"],
                           c["evidenceId"], self.rev.kind, self.rev.artifact, self.rev.seq,
                           self.rev.path, self.rev.sha256],
                "renderer": [BUILD, PROFILE],
                "range": [range.0, range.1],
                "excerpt": self.excerpt_digest,
                "destination": ["session", dest, recipient_revision],
                "hop": 1,
                "expiresAt": expires,
            }),
        )
    }
}

fn excerpt_digest(excerpt: &str) -> String {
    sha256(&format!("aicos html excerpt v1\n{excerpt}"))
}

/// The text of blocks `start..=end`, separated by blank lines, sanitized like a `@@` excerpt.
fn excerpt_of(text: &str, range: (usize, usize)) -> Result<(String, Vec<&'static str>), Problem> {
    let x = blocks::extract(text);
    if range.1 >= x.blocks.len() {
        return Err(Problem::ValidationDetail(
            "That range is not in this document. Nothing was attached.".into(),
            json!([issue(
                "range.end",
                &format!("The document has {} blocks", x.blocks.len())
            )]),
        ));
    }
    let joined = x.blocks[range.0..=range.1]
        .iter()
        .map(|b| b.text.as_str())
        .collect::<Vec<_>>()
        .join("\n\n");
    let excerpt = lineage::sanitize(&joined);
    if excerpt.chars().count() > EXCERPT_MAX {
        return Err(refused(
            StatusCode::UNPROCESSABLE_ENTITY,
            "html_excerpt_too_long",
            &format!(
                "That selection is longer than {EXCERPT_MAX} characters. Nothing was attached: select fewer blocks."
            ),
        ));
    }
    if excerpt.trim_matches(input::js_whitespace).is_empty() {
        return Err(refused(
            StatusCode::UNPROCESSABLE_ENTITY,
            "html_excerpt_empty",
            "Nothing readable is left of that selection. Nothing was attached.",
        ));
    }
    Ok((excerpt, x.removed))
}

/// Resolve and read the source again, cut the excerpt and check the destination. `lock` takes the
/// destination row for the append.
async fn review(
    ctx: &mut TenantScope,
    task: &str,
    sel: &Selection,
    range: (usize, usize),
    dest_sid: &str,
    lock: bool,
) -> Result<Review, Problem> {
    let s = super::authorize(ctx, task, sel).await?;
    let rev = match s.source {
        Ok(rev) => rev,
        Err(("stale" | "mismatched", _)) => {
            return Err(refused(
                StatusCode::PRECONDITION_FAILED,
                "html_excerpt_source_stale",
                "That evidence is no longer the revision you selected. Nothing was attached: open the current revision.",
            ));
        }
        Err((state, _)) => {
            return Err(refused(
                StatusCode::CONFLICT,
                "html_excerpt_source_unavailable",
                &format!("That evidence cannot be read now ({state}). Nothing was attached."),
            ));
        }
    };
    let retired: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM artifact_renderer_retirements WHERE renderer_build=$1)",
    )
    .bind(BUILD)
    .fetch_one(&mut *ctx.tx)
    .await?;
    if retired {
        return Err(refused(
            StatusCode::CONFLICT,
            "html_excerpt_renderer_retired",
            "The HTML excerpt reader was retired. Nothing was attached.",
        ));
    }
    // The bytes are read and hashed again now; the client's text is never used.
    let Some(bytes) = super::read_bytes(ctx, &rev).await? else {
        return Err(refused(
            StatusCode::PRECONDITION_FAILED,
            "html_excerpt_source_stale",
            "The stored bytes no longer match the reviewed digest. Nothing was attached.",
        ));
    };
    let text = source_text(&rev.mime, &bytes).map_err(|(_, reason)| {
        refused(
            StatusCode::UNPROCESSABLE_ENTITY,
            "html_excerpt_not_html",
            &format!(
                "Only readable HTML evidence can be excerpted ({reason}). Nothing was attached."
            ),
        )
    })?;
    let (excerpt, removed) = excerpt_of(text, range)?;
    // A conversation the caller cannot see, of another tenant or another project, is the same
    // refusal: nothing about it is revealed.
    let dest = lineage::visible(&mut ctx.tx, &ctx.tenant, dest_sid, lock)
        .await?
        .filter(|d| d.company == s.company && d.project == s.project)
        .ok_or_else(|| {
            refused(
                StatusCode::CONFLICT,
                "html_excerpt_destination_unavailable",
                "That conversation is not one you can write in within this task's project. Nothing was attached.",
            )
        })?;
    let recipients = recipients(&mut ctx.tx, dest_sid).await?;
    Ok(Review {
        context: s.context,
        rev,
        excerpt_digest: excerpt_digest(&excerpt),
        excerpt,
        removed,
        dest,
        recipients,
    })
}

fn issue_at(prefix: &str, mut e: Value) -> Value {
    let p = e["path"].as_str().unwrap_or("").to_owned();
    e["path"] = json!(if p == "(body)" {
        prefix.to_owned()
    } else {
        format!("{prefix}.{p}")
    });
    e
}

/// `range`: `{start, end}` block indexes, inclusive, spanning at most [`EXCERPT_BLOCKS`].
fn range_field(obj: &Map<String, Value>, errors: &mut Vec<Value>) -> Option<(usize, usize)> {
    let Some(r) = obj.get("range").and_then(Value::as_object) else {
        errors.push(issue(
            "range",
            &format!(
                "Invalid input: expected object, received {}",
                type_name(obj.get("range"))
            ),
        ));
        return None;
    };
    let mut sub = Vec::new();
    let idx = |k: &str, sub: &mut Vec<Value>| match r.get(k).and_then(Value::as_u64) {
        Some(n) if (n as usize) < blocks::BLOCKS_MAX => Some(n as usize),
        _ => {
            sub.push(issue(
                k,
                &format!(
                    "Expected a block index from 0 to {}",
                    blocks::BLOCKS_MAX - 1
                ),
            ));
            None
        }
    };
    let start = idx("start", &mut sub);
    let end = idx("end", &mut sub);
    input::check_keys(r, &["start", "end"], &mut sub);
    if let (Some(a), Some(b)) = (start, end) {
        if b < a {
            sub.push(issue("end", "The range ends before it starts"));
        } else if b - a >= EXCERPT_BLOCKS {
            sub.push(issue(
                "end",
                &format!("Select at most {EXCERPT_BLOCKS} blocks"),
            ));
        }
    }
    let ok = sub.is_empty();
    errors.extend(sub.into_iter().map(|e| issue_at("range", e)));
    ok.then_some((start?, end?))
}

/// The destination as sent: a conversation.
fn destination_field(obj: &Map<String, Value>, errors: &mut Vec<Value>) -> Option<String> {
    let Some(d) = obj.get("destination").and_then(Value::as_object) else {
        errors.push(issue(
            "destination",
            &format!(
                "Invalid input: expected object, received {}",
                type_name(obj.get("destination"))
            ),
        ));
        return None;
    };
    let mut sub = Vec::new();
    input::choice("kind", d.get("kind"), &["session"], &mut sub);
    let sid = records::uuid_field(d, "sessionId", &mut sub);
    input::check_keys(d, &["kind", "sessionId"], &mut sub);
    let ok = sub.is_empty();
    errors.extend(sub.into_iter().map(|e| issue_at("destination", e)));
    if ok { sid } else { None }
}

/// The criterion selection sent as an object, read exactly as the reader's query string is.
fn selection_field(obj: &Map<String, Value>, errors: &mut Vec<Value>) -> Option<String> {
    const KEYS: [&str; 5] = [
        "position",
        "criterion",
        "taskVersion",
        "transitionId",
        "evidenceId",
    ];
    let Some(s) = obj.get("selection").and_then(Value::as_object) else {
        errors.push(issue(
            "selection",
            &format!(
                "Invalid input: expected object, received {}",
                type_name(obj.get("selection"))
            ),
        ));
        return None;
    };
    let mut sub = Vec::new();
    input::check_keys(s, &KEYS, &mut sub);
    let mut q = url::form_urlencoded::Serializer::new(String::new());
    for k in KEYS {
        match s.get(k) {
            None => {}
            Some(Value::String(v)) => {
                q.append_pair(k, v);
            }
            Some(Value::Number(n)) if n.is_u64() => {
                q.append_pair(k, &n.to_string());
            }
            Some(other) => sub.push(issue(
                k,
                &format!("Invalid input: received {}", type_name(Some(other))),
            )),
        }
    }
    let ok = sub.is_empty();
    errors.extend(sub.into_iter().map(|e| issue_at("selection", e)));
    ok.then(|| q.finish())
}

/// `POST /v1/tasks/{task_id}/html-excerpts/preview?<criterion selection>` (task.write):
/// `{range, destination}`. Exactly what would be attached, where and to whom. Nothing is written.
async fn preview(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(task): Path<String>,
    RawQuery(raw): RawQuery,
    req: Request,
) -> Response {
    look(&app, &task, raw, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn look(
    app: &App,
    task: &str,
    raw: Option<String>,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let task = uuid_param("taskId", task)?;
    let sel = parse(raw.as_deref().unwrap_or(""), false)?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let range = range_field(obj, &mut errors);
    let dest = destination_field(obj, &mut errors);
    input::check_keys(obj, &["range", "destination"], &mut errors);
    let (Some(range), Some(dest)) = (range, dest) else {
        return Err(input::invalid(errors));
    };
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let r = review(&mut ctx, &task, &sel, range, &dest, false).await?;
    ctx.tx.commit().await?;
    let expires = lineage::iso_ms(chrono::Utc::now() + chrono::Duration::seconds(REVIEW_TTL_SECS));
    let digest = r.digest(&task, range, &dest, r.dest.metadata_revision, &expires);
    Ok((
        HEADERS,
        Entity(json!({
            "context": r.context,
            "source": r.rev.dto(),
            "renderer": {"build": BUILD, "profile": PROFILE},
            "range": {"start": range.0, "end": range.1},
            "excerpt": r.excerpt,
            "excerptDigest": r.excerpt_digest,
            "removed": r.removed,
            "destination": {"kind": "session", "sessionId": dest, "title": r.dest.title,
                            "projectName": r.dest.project_name,
                            "recipientRevision": r.dest.metadata_revision,
                            "recipients": r.recipients},
            "hop": 1,
            "expiresAt": expires,
            "disclosureDigest": digest,
        })),
    )
        .into_response())
}

/// `POST /v1/cowork-sessions/{session_id}/html-excerpts` (task.write):
/// `{clientRequestId, taskId, selection, range, recipientRevision, expiresAt, disclosureDigest}`.
///
/// - The same `clientRequestId` with the same reviewed excerpt returns the original message (200,
///   `replayed: true`); anything else under it is refused (422). Nothing is attached twice.
/// - An expired review, a destination whose people changed or any difference from the review
///   (source revision, text, destination) is refused (412); nothing is attached.
/// - Otherwise the excerpt becomes the caller's next message there, referencing the task (201).
async fn attach(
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
    let task = records::uuid_field(obj, "taskId", &mut errors);
    let query = selection_field(obj, &mut errors);
    let range = range_field(obj, &mut errors);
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
    let reviewed = lineage::digest_field(obj, "disclosureDigest", &mut errors);
    input::check_keys(
        obj,
        &[
            "clientRequestId",
            "taskId",
            "selection",
            "range",
            "recipientRevision",
            "expiresAt",
            "disclosureDigest",
        ],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let (
        Some(client),
        Some(task),
        Some(query),
        Some(range),
        Some(recipient_revision),
        Some((expires, expires_raw)),
        Some(reviewed),
    ) = (
        client,
        task,
        query,
        range,
        recipient_revision,
        expires,
        reviewed,
    )
    else {
        return Err(Problem::Internal);
    };
    let sel = parse(&query, false)?;
    let refs = vec![("task".to_owned(), task.clone())];
    lineage::lock_request(&mut ctx.tx, "html-excerpt", &ctx.user, &client).await?;
    let prior: Option<(String, String)> = sqlx::query_as(
        "SELECT id::text,content_digest FROM cowork_session_messages
          WHERE session_id=$1::text::uuid AND author_id=$2::text::uuid
            AND client_message_id=$3::text::uuid",
    )
    .bind(&sid)
    .bind(&ctx.user)
    .bind(&client)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    if let Some((mid, stored)) = prior {
        // A replay is the same review: the same text from the same source to the same place.
        let r = review(&mut ctx, &task, &sel, range, &sid, false).await?;
        let same = sha256(&records::canonical(&r.excerpt, &refs)) == stored
            && r.digest(&task, range, &sid, recipient_revision, &expires_raw) == reviewed;
        if !same {
            return Err(lineage::key_reuse("excerpt or destination"));
        }
        let message = records::message_json(&mut ctx.tx, &mid).await?;
        let s = records::session_json(&mut ctx.tx, &sid).await?;
        ctx.tx.commit().await?;
        return Ok(
            Entity(json!({"message": message, "session": s, "replayed": true})).into_response(),
        );
    }
    if !expiry_open(expires, chrono::Utc::now()) {
        return Err(refused(
            StatusCode::PRECONDITION_FAILED,
            "html_excerpt_review_expired",
            "This review expired. Nothing was attached: review the excerpt and destination again.",
        ));
    }
    let r = review(&mut ctx, &task, &sel, range, &sid, true).await?;
    if r.dest.metadata_revision != recipient_revision {
        return Err(refused(
            StatusCode::PRECONDITION_FAILED,
            "html_excerpt_review_stale",
            "Who is in that conversation changed since you reviewed it. Nothing was attached: review the recipients again.",
        ));
    }
    if r.digest(&task, range, &sid, recipient_revision, &expires_raw) != reviewed {
        return Err(refused(
            StatusCode::PRECONDITION_FAILED,
            "html_excerpt_review_stale",
            "What would be attached is not what you reviewed. Nothing was attached: review it again.",
        ));
    }
    // The excerpt becomes the caller's next message (the 0208 append), referencing the task.
    let sequence = r.dest.revision + 1;
    let content = sha256(&records::canonical(&r.excerpt, &refs));
    let mid: String = sqlx::query_scalar(
        "INSERT INTO cowork_session_messages
           (tenant_id,session_id,sequence,author_id,client_message_id,body,content_digest)
         VALUES ($1::text::uuid,$2::text::uuid,$3,$4::text::uuid,$5::text::uuid,$6,$7)
         RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(&sid)
    .bind(sequence)
    .bind(&ctx.user)
    .bind(&client)
    .bind(&r.excerpt)
    .bind(&content)
    .fetch_one(&mut *ctx.tx)
    .await?;
    sqlx::query(
        "INSERT INTO cowork_session_references (tenant_id,session_id,message_id,position,kind,ref_id)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,0,'task',$4::text::uuid)",
    )
    .bind(&ctx.tenant)
    .bind(&sid)
    .bind(&mid)
    .bind(&task)
    .execute(&mut *ctx.tx)
    .await?;
    sqlx::query(
        "UPDATE cowork_sessions SET revision=$2,last_used_at=clock_timestamp() WHERE id=$1::text::uuid",
    )
    .bind(&sid)
    .bind(sequence)
    .execute(&mut *ctx.tx)
    .await?;
    let message = records::message_json(&mut ctx.tx, &mid).await?;
    let s = records::session_json(&mut ctx.tx, &sid).await?;
    ctx.tx.commit().await?;
    Ok((
        StatusCode::CREATED,
        Entity(json!({"message": message, "session": s, "replayed": false})),
    )
        .into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    const DOC: &[u8] = b"<html><body><h1>Totals</h1><p>North 1,200</p>\
        <form><input name=card value=4111></form><p>South 900</p></body></html>";

    #[test]
    fn html_becomes_pages_of_blocks_without_markup_or_form_values() {
        let Derivation::Available {
            format,
            pages,
            fidelity,
            ..
        } = derive("text/html; charset=utf-8", Some("r.html"), DOC)
        else {
            panic!("refused");
        };
        assert_eq!(format, "html");
        assert_eq!(pages.len(), 1);
        let v: Value = serde_json::from_slice(&pages[0].bytes).unwrap();
        assert_eq!(v["total"], 3);
        assert_eq!(v["blocks"][2]["text"], "South 900");
        let s = String::from_utf8(pages[0].bytes.clone()).unwrap();
        assert!(!s.contains("4111") && !s.contains('<'));
        assert!(fidelity.contains(&"forms_removed"));
    }

    #[test]
    fn non_html_and_empty_documents_are_refused() {
        for (mime, bytes, reason) in [
            ("text/plain; charset=utf-8", &b"<p>x</p>"[..], "not_html"),
            (
                "text/html; charset=utf-8",
                &b"<script>x</script>"[..],
                "no_viewer_content",
            ),
            (
                "text/html; charset=utf-8",
                &b"\x89PNG\r\n\x1a\n"[..],
                "type_mismatch",
            ),
        ] {
            match derive(mime, None, bytes) {
                Derivation::Refused { reason: r, .. } => assert_eq!(r, reason),
                Derivation::Available { .. } => panic!("{reason}"),
            }
        }
    }

    #[test]
    fn excerpts_are_the_selected_blocks_and_bounded() {
        let text = std::str::from_utf8(DOC).unwrap();
        let (e, removed) = excerpt_of(text, (1, 2)).ok().unwrap();
        assert_eq!(e, "North 1,200\n\nSouth 900");
        assert!(removed.contains(&"forms_removed"));
        assert!(excerpt_of(text, (2, 3)).is_err());
        let long = format!(
            "<p>{}</p><p>{}</p><p>{}</p>",
            "a".repeat(1900),
            "b".repeat(1900),
            "c".repeat(1900)
        );
        assert!(matches!(
            excerpt_of(&long, (0, 2)),
            Err(Problem::Refused(_, "html_excerpt_too_long", _))
        ));
    }

    #[test]
    fn ranges_and_selections_are_strict() {
        let o = |v: Value| v.as_object().unwrap().clone();
        let mut e = vec![];
        assert_eq!(
            range_field(&o(json!({"range":{"start":1,"end":3}})), &mut e),
            Some((1, 3))
        );
        assert!(e.is_empty());
        for bad in [
            json!({"range":{"start":3,"end":1}}),
            json!({"range":{"start":0,"end":EXCERPT_BLOCKS}}),
            json!({"range":{"start":-1,"end":1}}),
            json!({"range":{"start":0,"end":1,"x":1}}),
            json!({"range":[0,1]}),
        ] {
            let mut e = vec![];
            assert!(range_field(&o(bad.clone()), &mut e).is_none(), "{bad}");
            assert!(!e.is_empty());
        }
        let mut e = vec![];
        let q = selection_field(
            &o(
                json!({"selection":{"position":0,"criterion":"a & b=c","taskVersion":2,
                "evidenceId":"0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b"}}),
            ),
            &mut e,
        )
        .unwrap();
        let sel = parse(&q, false).ok().unwrap();
        assert_eq!(sel.criterion, "a & b=c");
        assert_eq!(sel.version, Some(2));
        let mut e = vec![];
        assert!(selection_field(&o(json!({"selection":{"tenantId":"x"}})), &mut e).is_none());
        assert_eq!(e[0]["path"], "selection");
    }
}
