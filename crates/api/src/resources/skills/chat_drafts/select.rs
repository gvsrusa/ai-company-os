//! Preview a selection of messages with its redactions, and start a private draft from the
//! reviewed selection.
use super::package::{self, Meta, Passage, Range};
use super::*;
use crate::idempotency::PostKey;

/// A resolved selection: everything the preview shows and the draft stores.
struct Resolved {
    company: String,
    project: String,
    mode: String,
    key: String,
    base: Option<Base>,
    messages: Vec<(Message, Vec<Range>, String)>,
    name: String,
    description: String,
    version: String,
    publisher: String,
    tools: Vec<String>,
    files: Vec<(String, String, String)>,
    digest: String,
}

/// Validates `{mode, key, messages}` (plus `extra` keys) and resolves it under the caller's access.
async fn resolve(
    tx: &mut Tx,
    session: &str,
    obj: &Map<String, Value>,
    extra: &[&str],
) -> Result<Resolved, Problem> {
    let mut errors = vec![];
    let mut keys = vec!["mode", "key", "messages"];
    keys.extend_from_slice(extra);
    input::check_keys(obj, &keys, &mut errors);
    let mode = obj.get("mode").and_then(Value::as_str).unwrap_or("");
    if !matches!(mode, "new" | "revise") {
        errors.push(issue(
            "mode",
            "Invalid option: expected one of \"new\"|\"revise\"",
        ));
    }
    let key = obj.get("key").and_then(Value::as_str).unwrap_or("");
    if !manifest::valid_key(key) {
        errors.push(issue(
            "key",
            "must be 2-63 chars: lowercase letters, digits, hyphen; starting with a letter",
        ));
    }
    let selected = selection(obj, &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let (company, project) = session_scope(tx, session).await?;
    let ids: Vec<String> = selected.iter().map(|(id, _)| id.clone()).collect();
    let found = messages(tx, session, &ids).await?;
    let mut resolved: Vec<(Message, Vec<Range>, String)> = vec![];
    for (i, (m, (_, ranges))) in found.into_iter().zip(selected).enumerate() {
        match package::redact(&m.body, &ranges) {
            Ok(excerpt) => resolved.push((m, ranges, excerpt)),
            Err(why) => errors.push(issue(&format!("messages.{i}.redactions"), why)),
        }
    }
    let base = installed_base(tx, &company, key).await?;
    match (mode, &base) {
        ("revise", None) => errors.push(issue(
            "key",
            "has no installed, active version in this company to revise",
        )),
        ("new", Some(_)) => errors.push(issue(
            "key",
            "is already installed in this company; revise it instead",
        )),
        _ => {}
    }
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    // The conversation's order, not the order of selection.
    resolved.sort_by_key(|(m, _, _)| m.sequence);
    let passages: Vec<Passage> = resolved
        .iter()
        .map(|(m, _, excerpt)| Passage {
            sequence: m.sequence,
            text: excerpt.clone(),
        })
        .collect();
    let company_name = company_name(tx, &company).await?;
    let (name, description, version, publisher, tools) = match &base {
        Some(b) => (
            b.name.clone(),
            b.description.clone(),
            package::bump(&b.version),
            if b.source == "company" {
                b.publisher.clone()
            } else {
                company_name.clone()
            },
            b.tools.clone(),
        ),
        None => (
            key.to_owned(),
            format!(
                "Drafted from {} selected conversation message{}.",
                passages.len(),
                if passages.len() == 1 { "" } else { "s" }
            ),
            "1.0.0".to_owned(),
            company_name.clone(),
            vec![],
        ),
    };
    let files = package::seed(&name, base.as_ref().map(|b| b.files.as_slice()), &passages);
    let digest = package::selection_digest(
        session,
        mode,
        key,
        base.as_ref()
            .map(|b| (b.version_id.as_str(), b.digest.as_str())),
        &resolved
            .iter()
            .map(|(m, r, _)| (m.id.clone(), m.digest.clone(), r.clone()))
            .collect::<Vec<_>>(),
    );
    Ok(Resolved {
        company,
        project,
        mode: mode.to_owned(),
        key: key.to_owned(),
        base,
        messages: resolved,
        name,
        description,
        version,
        publisher,
        tools,
        files,
        digest,
    })
}

impl Resolved {
    fn meta(&self) -> Meta<'_> {
        let null = &Value::Null;
        Meta {
            key: &self.key,
            name: &self.name,
            version: &self.version,
            description: &self.description,
            publisher: &self.publisher,
            tools: &self.tools,
            inputs: self.base.as_ref().map_or(null, |b| &b.inputs),
            outputs: self.base.as_ref().map_or(null, |b| &b.outputs),
        }
    }

    fn base_json(&self) -> Value {
        self.base.as_ref().map_or(Value::Null, |b| {
            json!({"versionId": b.version_id, "version": b.version, "packageDigest": b.digest,
                   "installationRevision": b.revision})
        })
    }
}

/// `POST /v1/cowork-sessions/{session_id}/skill-drafts/preview`: what a draft from this selection
/// would start with — each passage before and after redaction, the seeded files and their diff
/// against the installed version. Writes nothing.
pub(super) async fn preview(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(session): Path<String>,
    req: Request,
) -> Response {
    async move {
        let mut ctx = scope(&app, req.headers(), None, "run.start").await?;
        let session = uuid_param("sessionId", &session)?;
        let obj = input::object(&req)?;
        let r = resolve(&mut ctx.tx, &session, obj, &[]).await?;
        draft::within_limits(&r.files)?;
        let (candidate, issues) = match package::candidate(&r.meta(), &r.files) {
            Ok(p) => (json!(p.digest), json!([])),
            Err(e) => (Value::Null, package::problems(&e)),
        };
        let body = json!({
            "sessionId": session, "companyId": r.company, "projectId": r.project,
            "mode": r.mode, "key": r.key, "name": r.name, "description": r.description,
            "version": r.version, "requiredTools": r.tools,
            "base": r.base_json(),
            "sources": r.messages.iter().map(|(m, ranges, excerpt)| json!({
                "messageId": m.id, "sequence": m.sequence, "authorId": m.author, "you": m.you,
                "contentDigest": m.digest, "redactions": package::ranges_json(ranges),
                "text": m.body, "excerpt": excerpt,
            })).collect::<Vec<_>>(),
            "files": package::files_json(&r.files),
            "changes": package::changes(r.base.as_ref().map(|b| b.files.as_slice()), &r.files),
            "candidateDigest": candidate,
            "issues": issues,
            "selectionDigest": r.digest,
        });
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(body).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// `POST /v1/cowork-sessions/{session_id}/skill-drafts` (Idempotency-Key required): stores the
/// author-private draft from exactly the selection they previewed (`selectionDigest`).
pub(super) async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(session): Path<String>,
    req: Request,
) -> Response {
    async move {
        let mut ctx = scope(&app, req.headers(), None, "run.start").await?;
        let session = uuid_param("sessionId", &session)?;
        versions::idempotency_key(req.headers())?;
        let obj = input::object(&req)?;
        let reviewed = match obj.get("selectionDigest").and_then(Value::as_str) {
            Some(d) if input::content_digest(d) => d.to_owned(),
            _ => {
                return Err(input::invalid(vec![issue(
                    "selectionDigest",
                    "must be sha256:<64 lowercase hex>",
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
            return Ok((status, Entity(body)).into_response());
        }
        let r = resolve(&mut ctx.tx, &session, obj, &["selectionDigest"]).await?;
        if r.digest != reviewed {
            return Err(versions::stale(
                "The selection changed since you previewed it (a message or the installed version moved). Nothing was saved. Preview it again.".into(),
            ));
        }
        draft::within_limits(&r.files)?;
        let files = package::files_json(&r.files).to_string();
        let draft: String = sqlx::query_scalar(
            "INSERT INTO skill_chat_drafts (tenant_id,company_id,project_id,session_id,author_id,mode,
               skill_key,base_version_id,base_digest,base_installation_revision,name,description,
               version,required_tools,files,selection_digest)
             VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,$6,
               $7,$8::text::uuid,$9,$10,$11,$12,$13,$14,$15::text::jsonb,$16)
             RETURNING id::text",
        )
        .bind(&ctx.tenant)
        .bind(&r.company)
        .bind(&r.project)
        .bind(&session)
        .bind(&ctx.user)
        .bind(&r.mode)
        .bind(&r.key)
        .bind(r.base.as_ref().map(|b| &b.version_id))
        .bind(r.base.as_ref().map(|b| &b.digest))
        .bind(r.base.as_ref().map_or(0, |b| b.revision))
        .bind(&r.name)
        .bind(&r.description)
        .bind(&r.version)
        .bind(&r.tools)
        .bind(&files)
        .bind(&r.digest)
        .fetch_one(&mut *ctx.tx)
        .await?;
        for (position, (m, ranges, _)) in r.messages.iter().enumerate() {
            sqlx::query(
                "INSERT INTO skill_chat_draft_sources (tenant_id,draft_id,position,session_id,message_id,
                   message_sequence,content_digest,redactions)
                 VALUES ($1::text::uuid,$2::text::uuid,$3,$4::text::uuid,$5::text::uuid,$6,$7,$8::text::jsonb)",
            )
            .bind(&ctx.tenant)
            .bind(&draft)
            .bind(position as i16)
            .bind(&session)
            .bind(&m.id)
            .bind(m.sequence)
            .bind(&m.digest)
            .bind(package::ranges_json(ranges).to_string())
            .execute(&mut *ctx.tx)
            .await?;
        }
        sqlx::query(
            "INSERT INTO skill_chat_draft_revisions (tenant_id,draft_id,revision,files,created_by)
             VALUES ($1::text::uuid,$2::text::uuid,1,$3::text::jsonb,$4::text::uuid)",
        )
        .bind(&ctx.tenant)
        .bind(&draft)
        .bind(&files)
        .bind(&ctx.user)
        .execute(&mut *ctx.tx)
        .await?;
        let body = draft::view(&mut ctx.tx, &r.company, &draft, &ctx.role).await?;
        idem.store_status(&mut ctx.tx, StatusCode::CREATED, &body)
            .await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(respond(StatusCode::CREATED, body))
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}
