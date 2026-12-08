//! Read, list and edit an author-private chat draft. Every read re-resolves its source excerpts
//! under the reader's current access and recomputes the candidate digest and per-file diff.
use super::package::{self, Meta};
use super::*;

/// The stored draft row (author-private by RLS), as the editor needs it.
pub(super) struct Row {
    pub id: String,
    pub company: String,
    pub project: String,
    pub session: String,
    pub mode: String,
    pub key: String,
    pub base_id: Option<String>,
    pub base_digest: Option<String>,
    pub base_revision: i32,
    pub name: String,
    pub description: String,
    pub version: String,
    pub tools: Vec<String>,
    pub files: Vec<(String, String, String)>,
    pub revision: i32,
    pub state: String,
    pub created_at: String,
    pub updated_at: String,
}

macro_rules! row_sql {
    () => {
        concat!(
            "SELECT json_build_object('id',d.id,'company',d.company_id,'project',d.project_id,
               'session',d.session_id,'mode',d.mode,'key',d.skill_key,'baseId',d.base_version_id,
               'baseDigest',d.base_digest,'baseRevision',d.base_installation_revision,'name',d.name,
               'description',d.description,'version',d.version,'tools',d.required_tools,
               'files',d.files,'revision',d.revision,'state',d.state,'createdAt',",
            iso!("d.created_at"),
            ",'updatedAt',",
            iso!("d.updated_at"),
            ")::text FROM skill_chat_drafts d WHERE d.id=$1::text::uuid AND d.company_id=$2::text::uuid"
        )
    };
}
const ROW: &str = row_sql!();
const ROW_LOCKED: &str = concat!(row_sql!(), " FOR UPDATE OF d");

/// The caller's draft `id` in `company` (404 for anyone else's, another company's or none),
/// optionally locked for an edit or submit.
pub(super) async fn row(tx: &mut Tx, company: &str, id: &str, lock: bool) -> Result<Row, Problem> {
    let raw: String = sqlx::query_scalar(if lock { ROW_LOCKED } else { ROW })
        .bind(id)
        .bind(company)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)?;
    let v = parse(&raw)?;
    let s = |k: &str| v[k].as_str().unwrap_or("").to_owned();
    let o = |k: &str| v[k].as_str().map(str::to_owned);
    let n = |k: &str| v[k].as_i64().unwrap_or(0) as i32;
    Ok(Row {
        id: s("id"),
        company: s("company"),
        project: s("project"),
        session: s("session"),
        mode: s("mode"),
        key: s("key"),
        base_id: o("baseId"),
        base_digest: o("baseDigest"),
        base_revision: n("baseRevision"),
        name: s("name"),
        description: s("description"),
        version: s("version"),
        tools: manifest::strings(&v["tools"]),
        files: package::files_from(&v["files"]),
        revision: n("revision"),
        state: s("state"),
        created_at: s("createdAt"),
        updated_at: s("updatedAt"),
    })
}

/// A draft's ordered sources: (position, message, sequence, content digest, redactions, body when
/// the reader can still read it).
pub(super) async fn sources(
    tx: &mut Tx,
    draft: &str,
) -> Result<
    Vec<(
        i16,
        String,
        i32,
        String,
        Vec<package::Range>,
        Option<String>,
    )>,
    Problem,
> {
    let rows: Vec<(i16, String, i32, String, String, Option<String>)> = sqlx::query_as(
        "SELECT s.position,s.message_id::text,s.message_sequence,s.content_digest,s.redactions::text,
                m.body
           FROM skill_chat_draft_sources s
           LEFT JOIN cowork_session_messages m
             ON m.tenant_id=s.tenant_id AND m.session_id=s.session_id AND m.id=s.message_id
                AND m.content_digest=s.content_digest
          WHERE s.draft_id=$1::text::uuid ORDER BY s.position",
    )
    .bind(draft)
    .fetch_all(&mut **tx)
    .await?;
    rows.into_iter()
        .map(|(p, m, q, d, r, b)| Ok((p, m, q, d, package::ranges_from(&parse(&r)?), b)))
        .collect()
}

/// The base version's package (files, manifest fields, source and publisher), when revising.
pub(super) async fn base_package(tx: &mut Tx, r: &Row) -> Result<Option<Value>, Problem> {
    match &r.base_id {
        Some(id) => Ok(Some(versions::version(tx, id, true).await?)),
        None => Ok(None),
    }
}

/// The candidate's manifest fields for draft `r`.
pub(super) fn meta<'a>(r: &'a Row, base: Option<&'a Value>, company_name: &'a str) -> Meta<'a> {
    let publisher = match base {
        Some(b) if b["source"] == "company" => b["manifest"]["publisher"]["name"]
            .as_str()
            .unwrap_or(company_name),
        _ => company_name,
    };
    Meta {
        key: &r.key,
        name: &r.name,
        version: &r.version,
        description: &r.description,
        publisher,
        tools: &r.tools,
        inputs: base.map_or(&Value::Null, |b| &b["manifest"]["inputs"]),
        outputs: base.map_or(&Value::Null, |b| &b["manifest"]["outputs"]),
    }
}

/// The full draft as its author sees it now.
pub(super) async fn view(
    tx: &mut Tx,
    company: &str,
    id: &str,
    role: &str,
) -> Result<Value, Problem> {
    let r = row(tx, company, id, false).await?;
    let base = base_package(tx, &r).await?;
    let company_name = company_name(tx, company).await?;
    let base_files = base.as_ref().map(|b| package::files_from(&b["files"]));
    let (candidate_digest, issues) =
        match package::candidate(&meta(&r, base.as_ref(), &company_name), &r.files) {
            Ok(p) => (json!(p.digest), json!([])),
            Err(e) => (Value::Null, package::problems(&e)),
        };
    let current = versions::installed(tx, company, &r.key).await?;
    let base_current = match (&r.base_id, &current) {
        (Some(b), Some((v, s, rev))) => b == v && s == "active" && *rev == r.base_revision,
        (None, None) => true,
        (None, Some((_, s, _))) => s != "active",
        _ => false,
    };
    let sources: Vec<Value> = sources(tx, &r.id)
        .await?
        .into_iter()
        .map(|(position, mid, seq, digest, ranges, body)| {
            let excerpt = body
                .as_deref()
                .and_then(|b| package::redact(b, &ranges).ok());
            json!({
                "position": position, "messageId": mid, "sequence": seq, "contentDigest": digest,
                "redactions": package::ranges_json(&ranges),
                "available": excerpt.is_some(), "excerpt": excerpt,
            })
        })
        .collect();
    let submission: Option<String> = sqlx::query_scalar(concat!(
        "SELECT json_build_object('versionId',s.version_id,'packageDigest',s.package_digest,
           'draftRevision',s.draft_revision,'submittedAt',",
        iso!("s.created_at"),
        ")::text FROM skill_chat_draft_submissions s WHERE s.draft_id=$1::text::uuid"
    ))
    .bind(&r.id)
    .fetch_optional(&mut **tx)
    .await?;
    let submission = match submission {
        Some(raw) => {
            let mut s = parse(&raw)?;
            let vid = s["versionId"].as_str().unwrap_or("").to_owned();
            s["version"] = versions::version(tx, &vid, false).await?;
            Some(s)
        }
        None => None,
    };
    Ok(json!({
        "id": r.id, "companyId": r.company, "projectId": r.project, "sessionId": r.session,
        "mode": r.mode, "key": r.key, "name": r.name, "description": r.description,
        "version": r.version, "requiredTools": r.tools, "revision": r.revision, "state": r.state,
        "base": base.as_ref().map(|b| json!({
            "versionId": b["id"], "version": b["version"], "packageDigest": b["packageDigest"],
            "installationRevision": r.base_revision,
        })),
        "baseCurrent": base_current,
        "installation": current.map(|(v, s, rev)| json!({"versionId": v, "state": s, "revision": rev})),
        "sources": sources,
        "files": package::files_json(&r.files),
        "changes": package::changes(base_files.as_deref(), &r.files),
        "candidateDigest": candidate_digest,
        "issues": issues,
        "submission": submission,
        "canApprove": versions::manager(role),
        "createdAt": r.created_at, "updatedAt": r.updated_at,
    }))
}

/// `GET /v1/companies/{company_id}/skill-drafts`: the caller's own drafts in the company.
pub(super) async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    req: Request,
) -> Response {
    async move {
        let mut ctx = scope(&app, req.headers(), None, "project.read").await?;
        let company = uuid_param("companyId", &company)?;
        ensure_company(&mut ctx.tx, &company).await?;
        let raw: String = sqlx::query_scalar(concat!(
            "SELECT coalesce(json_agg(json_build_object('id',d.id,'sessionId',d.session_id,
               'projectId',d.project_id,'mode',d.mode,'key',d.skill_key,'name',d.name,
               'version',d.version,'revision',d.revision,'state',d.state,
               'sourceCount',(SELECT count(*)::int FROM skill_chat_draft_sources s
                               WHERE s.tenant_id=d.tenant_id AND s.draft_id=d.id),
               'updatedAt',",
            iso!("d.updated_at"),
            ") ORDER BY d.updated_at DESC, d.id DESC),'[]'::json)::text
               FROM (SELECT * FROM skill_chat_drafts WHERE company_id=$1::text::uuid
                      ORDER BY updated_at DESC, id DESC LIMIT 100) d"
        ))
        .bind(&company)
        .fetch_one(&mut *ctx.tx)
        .await?;
        let body = json!({"items": parse(&raw)?, "canApprove": versions::manager(&ctx.role)});
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(body).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// `GET /v1/companies/{company_id}/skill-drafts/{draft_id}`.
pub(super) async fn read(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((company, draft)): Path<(String, String)>,
    req: Request,
) -> Response {
    async move {
        let mut ctx = scope(&app, req.headers(), None, "project.read").await?;
        let company = uuid_param("companyId", &company)?;
        let draft = uuid_param("draftId", &draft)?;
        let body = view(&mut ctx.tx, &company, &draft, &ctx.role).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(body).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// Total and per-file byte ceilings of a draft's files (the package's own limits).
pub(super) fn within_limits(files: &[(String, String, String)]) -> Result<(), Problem> {
    let too_large =
        |d: String| Problem::Refused(StatusCode::PAYLOAD_TOO_LARGE, "payload_too_large", d);
    if let Some((p, _, c)) = files
        .iter()
        .find(|(_, _, c)| c.len() > manifest::FILE_BYTES_MAX)
    {
        return Err(too_large(format!(
            "{p} would be {} bytes; a skill file holds at most {} bytes. Nothing was saved: select fewer or shorter passages, or shorten the file.",
            c.len(),
            manifest::FILE_BYTES_MAX
        )));
    }
    let total: usize = files.iter().map(|(_, _, c)| c.len()).sum();
    if total > manifest::PACKAGE_BYTES_MAX {
        return Err(too_large(format!(
            "The files would hold {total} bytes; a skill package holds at most {} bytes. Nothing was saved.",
            manifest::PACKAGE_BYTES_MAX
        )));
    }
    Ok(())
}

/// `PATCH /v1/companies/{company_id}/skill-drafts/{draft_id}`: the author edits the manifest
/// fields and/or replaces the file set, against the draft revision they reviewed.
pub(super) async fn edit(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((company, draft)): Path<(String, String)>,
    req: Request,
) -> Response {
    async move {
        let mut ctx = scope(&app, req.headers(), None, "run.start").await?;
        let company = uuid_param("companyId", &company)?;
        let draft = uuid_param("draftId", &draft)?;
        let obj = input::object(&req)?;
        let mut errors = vec![];
        input::check_keys(
            obj,
            &[
                "revision",
                "name",
                "description",
                "version",
                "requiredTools",
                "files",
            ],
            &mut errors,
        );
        let expected = draft_revision(obj, &mut errors);
        let name = obj.get("name").map(|v| {
            input::text(Some(v), "name", 1, 120, &mut errors)
                .unwrap_or("")
                .to_owned()
        });
        let description = obj.get("description").map(|v| {
            input::text(Some(v), "description", 1, 1000, &mut errors)
                .unwrap_or("")
                .to_owned()
        });
        let version = obj.get("version").map(|v| {
            let s = v.as_str().unwrap_or("");
            if s.len() > 20 || !package::valid_version(s) {
                errors.push(issue("version", "must be MAJOR.MINOR.PATCH, e.g. 1.2.0"));
            }
            s.to_owned()
        });
        let tools = obj.get("requiredTools").map(|v| {
            let items = v.as_array().cloned().unwrap_or_default();
            if !v.is_array() || items.len() > manifest::TOOLS_MAX {
                errors.push(issue("requiredTools", "must list at most 30 tools"));
            }
            let mut out: Vec<String> = vec![];
            for (i, t) in items.iter().enumerate() {
                match t.as_str() {
                    Some(s) if manifest::valid_tool(s) && !out.iter().any(|o| o == s) => {
                        out.push(s.to_owned())
                    }
                    _ => errors.push(issue(
                        &format!("requiredTools.{i}"),
                        "must be a distinct built-in tool, http:<alias> or mcp:<alias>:<tool>",
                    )),
                }
            }
            out
        });
        let files = match obj.get("files") {
            Some(v) => package::files(Some(v), &mut errors),
            None => None,
        };
        if name.is_none()
            && description.is_none()
            && version.is_none()
            && tools.is_none()
            && obj.get("files").is_none()
        {
            errors.push(issue(
                "(body)",
                "change at least one of name, description, version, requiredTools, files",
            ));
        }
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        let r = row(&mut ctx.tx, &company, &draft, true).await?;
        if r.state != "open" {
            return Err(Problem::CodedConflict(
                "conflict",
                "This draft was submitted for review; its package is frozen. Nothing was saved."
                    .into(),
                None,
            ));
        }
        if i64::from(r.revision) != expected {
            return Err(stale_draft(r.revision));
        }
        let files = files.unwrap_or_else(|| r.files.clone());
        within_limits(&files)?;
        let next = r.revision + 1;
        sqlx::query(
            "UPDATE skill_chat_drafts SET name=$2,description=$3,version=$4,required_tools=$5,
                    files=$6::text::jsonb,revision=$7,updated_at=now()
              WHERE id=$1::text::uuid",
        )
        .bind(&r.id)
        .bind(name.as_deref().unwrap_or(&r.name))
        .bind(description.as_deref().unwrap_or(&r.description))
        .bind(version.as_deref().unwrap_or(&r.version))
        .bind(tools.as_ref().unwrap_or(&r.tools))
        .bind(package::files_json(&files).to_string())
        .bind(next)
        .execute(&mut *ctx.tx)
        .await?;
        sqlx::query(
            "INSERT INTO skill_chat_draft_revisions (tenant_id,draft_id,revision,files,created_by)
             VALUES ($1::text::uuid,$2::text::uuid,$3,$4::text::jsonb,$5::text::uuid)",
        )
        .bind(&ctx.tenant)
        .bind(&r.id)
        .bind(next)
        .bind(package::files_json(&files).to_string())
        .bind(&ctx.user)
        .execute(&mut *ctx.tx)
        .await?;
        let body = view(&mut ctx.tx, &company, &draft, &ctx.role).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(body).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}
