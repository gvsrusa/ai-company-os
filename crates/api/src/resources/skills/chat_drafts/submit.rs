//! Submit a draft for company review: the exact package the author reviewed (draft revision and
//! candidate digest) becomes an unapproved 0204 skill version with its content-free provenance.
//! Approval is the separate, existing owner/admin action.
use super::package;
use super::*;
use crate::idempotency::PostKey;
use crate::resources::change::Change;

/// `POST /v1/companies/{company_id}/skill-drafts/{draft_id}/submit` (Idempotency-Key required).
pub(super) async fn submit(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((company, draft)): Path<(String, String)>,
    req: Request,
) -> Response {
    inner(&app, &id, &company, &draft, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn inner(
    app: &App,
    id: &RequestId,
    company: &str,
    draft_id: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "run.start").await?;
    let company = uuid_param("companyId", company)?;
    let draft_id = uuid_param("draftId", draft_id)?;
    versions::idempotency_key(req.headers())?;
    let obj = input::object(&req)?;
    let mut errors = vec![];
    input::check_keys(obj, &["revision", "candidateDigest"], &mut errors);
    let expected = draft_revision(obj, &mut errors);
    let reviewed = match obj.get("candidateDigest").and_then(Value::as_str) {
        Some(d) if input::content_digest(d) => d.to_owned(),
        _ => {
            errors.push(issue(
                "candidateDigest",
                "must be sha256:<64 lowercase hex>",
            ));
            String::new()
        }
    };
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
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
    let r = draft::row(&mut ctx.tx, &company, &draft_id, true).await?;
    if r.state != "open" {
        return Err(Problem::CodedConflict(
            "conflict",
            "This draft was already submitted for review. Nothing changed; open the submitted version instead.".into(),
            None,
        ));
    }
    if i64::from(r.revision) != expected {
        return Err(stale_draft(r.revision));
    }
    // Disclosure for review: every source must still be one the author can read, unchanged.
    let sources = draft::sources(&mut ctx.tx, &r.id).await?;
    let selected: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM skill_chat_draft_sources WHERE draft_id=$1::text::uuid",
    )
    .bind(&r.id)
    .fetch_one(&mut *ctx.tx)
    .await?;
    if sources.is_empty()
        || sources.iter().any(|s| s.5.is_none())
        || selected != sources.len() as i64
    {
        return Err(Problem::CodedConflict(
            "conflict",
            "A message this draft was made from is no longer available to you. Nothing was submitted. Start a new draft from messages you can read.".into(),
            Some(json!([{"path":"sources","message":"a source message is no longer readable"}])),
        ));
    }
    let base = draft::base_package(&mut ctx.tx, &r).await?;
    let company_name = company_name(&mut ctx.tx, &company).await?;
    let p = package::candidate(&draft::meta(&r, base.as_ref(), &company_name), &r.files)?;
    if p.digest != reviewed {
        return Err(manifest::mismatch(format!(
            "The package is not the one you reviewed: you reviewed {reviewed}, this draft is now {}. Nothing was submitted. Review the draft again.",
            p.digest
        )));
    }
    versions::lock_key(&mut ctx.tx, &company, &r.key).await?;
    let current = versions::installed(&mut ctx.tx, &company, &r.key).await?;
    let base_current = match (&r.base_id, &current) {
        (Some(b), Some((v, s, rev))) => b == v && s == "active" && *rev == r.base_revision,
        (None, None) => true,
        (None, Some((_, s, _))) => s != "active",
        _ => false,
    };
    if !base_current {
        return Err(versions::stale(format!(
            "The installed version of {} changed since this draft was made. Nothing was submitted. Start a fresh draft to see the diff against what is installed now.",
            r.key
        )));
    }
    let version_id = match versions::existing(&mut ctx.tx, &company, &p).await? {
        Some((_, d, _)) if d != p.digest => return Err(versions::version_taken(&p)),
        Some((_, _, true)) => return Err(versions::revoked(p.key(), p.version())),
        Some((vid, _, false)) => vid,
        None => {
            let (kind, name) = p.publisher();
            sqlx::query_scalar(
                "INSERT INTO skill_versions (tenant_id,company_id,skill_key,version,name,source,
                   publisher_kind,publisher_name,package,package_digest,required_tools,created_by)
                 VALUES ($1::text::uuid,$2::text::uuid,$3,$4,$5,'company',$6,$7,$8::text::jsonb,$9,$10,$11::text::uuid)
                 RETURNING id::text",
            )
            .bind(&ctx.tenant)
            .bind(&company)
            .bind(p.key())
            .bind(p.version())
            .bind(p.name())
            .bind(kind)
            .bind(name)
            .bind(p.stored().to_string())
            .bind(&p.digest)
            .bind(p.tools())
            .bind(&ctx.user)
            .fetch_one(&mut *ctx.tx)
            .await
            .map_err(|e| {
                if e.as_database_error().is_some_and(|d| d.is_unique_violation()) {
                    versions::version_taken(&p)
                } else {
                    e.into()
                }
            })?
        }
    };
    let provenance = json!({
        "sessionId": r.session,
        "mode": r.mode,
        "messages": sources.iter().map(|(_, mid, seq, digest, ranges, _)| json!({
            "messageId": mid, "sequence": seq, "contentDigest": digest,
            "redactions": package::ranges_json(ranges),
        })).collect::<Vec<_>>(),
        "base": r.base_id.as_ref().map(|b| json!({"versionId": b, "packageDigest": r.base_digest})),
    });
    sqlx::query(
        "INSERT INTO skill_chat_draft_submissions (tenant_id,company_id,draft_id,skill_key,version_id,
           package_digest,base_version_id,base_digest,draft_revision,provenance,submitted_by)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5::text::uuid,$6,$7::text::uuid,$8,$9,
           $10::text::jsonb,$11::text::uuid)",
    )
    .bind(&ctx.tenant)
    .bind(&company)
    .bind(&r.id)
    .bind(&r.key)
    .bind(&version_id)
    .bind(&p.digest)
    .bind(&r.base_id)
    .bind(&r.base_digest)
    .bind(r.revision)
    .bind(provenance.to_string())
    .bind(&ctx.user)
    .execute(&mut *ctx.tx)
    .await?;
    sqlx::query(
        "UPDATE skill_chat_drafts SET state='submitted',submitted_version_id=$2::text::uuid,
                submitted_digest=$3,updated_at=now()
          WHERE id=$1::text::uuid",
    )
    .bind(&r.id)
    .bind(&version_id)
    .bind(&p.digest)
    .execute(&mut *ctx.tx)
    .await?;
    let installed_revision = current.as_ref().map_or(0, |c| c.2);
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &version_id,
        kind: "skill_version",
        version: installed_revision.max(1),
    }
    .record(
        &mut ctx.tx,
        "skill.drafted",
        "SkillDrafted",
        json!({"companyId":company,"key":p.key(),"version":p.version(),"source":"company",
               "packageDigest":p.digest,"priorRevision":installed_revision,
               "installationRevision":Value::Null,"origin":"chatDraft","draftId":r.id,
               "sourceMessages":sources.len()}),
        json!({"companyId":company,"key":p.key(),"versionId":version_id}),
    )
    .await?;
    let body = json!({
        "draft": draft::view(&mut ctx.tx, &company, &r.id, &ctx.role).await?,
        "version": versions::version(&mut ctx.tx, &version_id, false).await?,
        "priorRevision": installed_revision,
        "canApprove": versions::manager(&ctx.role),
    });
    idem.store_status(&mut ctx.tx, StatusCode::CREATED, &body)
        .await?;
    ctx.tx.commit().await?;
    Ok(respond(StatusCode::CREATED, body))
}
