//! Import preview, confirmed install/update, approval and revocation. An install or approval is
//! bound to the reviewed package digest, the installation revision it was reviewed against, the
//! destination company and the actor; anything else that moved refuses it with nothing written.
use super::manifest::Package;
use super::*;
use crate::idempotency::PostKey;
use crate::resources::change::Change;

/// `SkillImport`: a built-in by key, or a company/third-party package. `extra` names the fields
/// the caller's body may add.
fn import(obj: &Map<String, Value>, extra: &[&str]) -> Result<(String, Package), Problem> {
    let mut errors = vec![];
    let source = obj.get("source").and_then(Value::as_str).unwrap_or("");
    let mut keys = vec!["source"];
    keys.extend_from_slice(extra);
    let package = match source {
        "builtin" => {
            keys.push("key");
            input::check_keys(obj, &keys, &mut errors);
            let key = obj.get("key").and_then(Value::as_str).unwrap_or("");
            let found = builtin::find(key);
            if found.is_none() {
                errors.push(issue("key", "names no built-in skill"));
            }
            found
        }
        "company" | "thirdParty" => {
            keys.push("package");
            input::check_keys(obj, &keys, &mut errors);
            if errors.is_empty() {
                Some(manifest::parse(obj.get("package"), source)?)
            } else {
                None
            }
        }
        _ => {
            errors.push(issue(
                "source",
                "Invalid option: expected one of \"builtin\"|\"company\"|\"thirdParty\"",
            ));
            None
        }
    };
    match package {
        Some(p) if errors.is_empty() => Ok((source.to_owned(), p)),
        _ => Err(input::invalid(errors)),
    }
}

/// The visible version of `key`@`version` in `company`: (id, digest, revoked).
pub(in crate::resources::skills) async fn existing(
    tx: &mut Tx,
    company: &str,
    p: &Package,
) -> Result<Option<(String, String, bool)>, Problem> {
    Ok(sqlx::query_as(
        "SELECT v.id::text,v.package_digest,
                EXISTS (SELECT 1 FROM skill_revocations r WHERE r.tenant_id=v.tenant_id AND r.version_id=v.id)
           FROM skill_versions v
          WHERE v.company_id=$1::text::uuid AND v.skill_key=$2 AND v.version=$3",
    )
    .bind(company)
    .bind(p.key())
    .bind(p.version())
    .fetch_optional(&mut **tx)
    .await?)
}

pub(in crate::resources::skills) fn version_taken(p: &Package) -> Problem {
    Problem::CodedConflict(
        "conflict",
        format!(
            "Version {} of {} already exists in this company with different bytes. Nothing was installed. Give the changed package a new version.",
            p.version(),
            p.key()
        ),
        Some(json!([{"path":"package.manifest.version","message":"already used for other bytes"}])),
    )
}

pub(in crate::resources::skills) fn revoked(key: &str, version: &str) -> Problem {
    Problem::CodedConflict(
        "skill_revoked",
        format!(
            "Version {version} of {key} was revoked; a revoked version is never installed again. Nothing changed."
        ),
        None,
    )
}

/// `POST /v1/companies/{company_id}/skill-previews`: validates and verifies a package and shows
/// what installing it would change. Writes nothing.
pub(super) async fn preview(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    req: Request,
) -> Response {
    let rid = id.clone();
    async move {
        let mut ctx = scope(&app, req.headers(), None, "run.start").await?;
        let company = uuid_param("companyId", &company)?;
        let (source, p) = import(input::object(&req)?, &[])?;
        ensure_company(&mut ctx.tx, &company).await?;
        let current = installation(&mut ctx.tx, &company, p.key()).await?;
        let diff = match &current {
            Some(i) => {
                let old = version(&mut ctx.tx, i["versionId"].as_str().unwrap_or(""), true).await?;
                Some(manifest::diff(
                    &old["manifest"],
                    old["packageDigest"].as_str().unwrap_or(""),
                    &p.manifest,
                    &p.digest,
                ))
            }
            None => None,
        };
        let found = existing(&mut ctx.tx, &company, &p).await?;
        let assigned = catalog::assignments(&mut ctx.tx, &company, p.key(), &p.tools()).await?;
        let (kind, name) = p.publisher();
        let body = json!({
            "companyId": company, "source": source, "key": p.key(), "version": p.version(),
            "name": p.name(), "publisher": {"kind": kind, "name": name},
            "packageDigest": p.digest, "manifest": p.manifest, "files": p.stored()["files"],
            "requiredTools": p.tools(),
            "installation": current,
            "priorRevision": current.as_ref().map_or(json!(0), |i| i["revision"].clone()),
            "existingVersion": found.as_ref().map(|(id, d, r)| json!({
                "id": id, "sameBytes": *d == p.digest, "revoked": r })),
            "diff": diff,
            "assignments": assigned,
            "canApprove": manager(&ctx.role),
        });
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(body).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&rid))
}

/// Pins `version_id` (with `digest`) as installation revision `prior + 1`.
pub(in crate::resources::skills) async fn pin(
    ctx: &mut TenantScope,
    company: &str,
    key: &str,
    version_id: &str,
    digest: &str,
    prior: i32,
) -> Result<(), Problem> {
    sqlx::query(
        "INSERT INTO skill_approvals (tenant_id,company_id,skill_key,version_id,package_digest,
           installation_revision,approved_by)
         VALUES ($1::text::uuid,$2::text::uuid,$3,$4::text::uuid,$5,$6,$7::text::uuid)",
    )
    .bind(&ctx.tenant)
    .bind(company)
    .bind(key)
    .bind(version_id)
    .bind(digest)
    .bind(prior + 1)
    .bind(&ctx.user)
    .execute(&mut *ctx.tx)
    .await?;
    if prior == 0 {
        sqlx::query(
            "INSERT INTO skill_installations (tenant_id,company_id,skill_key,version_id,state,revision,updated_by)
             VALUES ($1::text::uuid,$2::text::uuid,$3,$4::text::uuid,'active',1,$5::text::uuid)",
        )
        .bind(&ctx.tenant)
        .bind(company)
        .bind(key)
        .bind(version_id)
        .bind(&ctx.user)
        .execute(&mut *ctx.tx)
        .await?;
    } else {
        sqlx::query(
            "UPDATE skill_installations SET version_id=$3::text::uuid,state='active',revision=$4,
                    updated_by=$5::text::uuid
              WHERE company_id=$1::text::uuid AND skill_key=$2",
        )
        .bind(company)
        .bind(key)
        .bind(version_id)
        .bind(prior + 1)
        .bind(&ctx.user)
        .execute(&mut *ctx.tx)
        .await?;
    }
    Ok(())
}

/// The installation precondition: the revision reviewed is still current.
pub(in crate::resources::skills) async fn current_revision(
    tx: &mut Tx,
    company: &str,
    key: &str,
    reviewed: i64,
) -> Result<(i32, Option<(String, String)>), Problem> {
    // Writers of one key are serialized by `lock_key`; a plain read is current.
    let row = installed(tx, company, key).await?;
    let revision = row.as_ref().map_or(0, |r| r.2);
    if i64::from(revision) != reviewed {
        return Err(stale(format!(
            "The installation of {key} changed since you reviewed it (now revision {revision}, you reviewed {reviewed}). Nothing was installed. Review the current installation and try again."
        )));
    }
    Ok((revision, row.map(|r| (r.0, r.1))))
}

/// `POST /v1/companies/{company_id}/skill-installations` (Idempotency-Key required). An
/// owner/admin installs or updates: the version is pinned as the next installation revision. Any
/// other member who directs work records a private draft for an owner/admin to review.
pub(super) async fn install(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    req: Request,
) -> Response {
    install_inner(&app, &id, &company, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn install_inner(
    app: &App,
    id: &RequestId,
    company: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "run.start").await?;
    let company = uuid_param("companyId", company)?;
    idempotency_key(req.headers())?;
    let obj = input::object(&req)?;
    let (source, p) = import(obj, &["packageDigest", "priorRevision"])?;
    let mut errors = vec![];
    let reviewed = digest_field(obj, &mut errors);
    let prior = revision(obj, "priorRevision", &mut errors);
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
    if p.digest != reviewed {
        return Err(manifest::mismatch(format!(
            "The package is not the one you reviewed: you reviewed {reviewed}, these bytes are {}. Nothing was installed. Preview it again.",
            p.digest
        )));
    }
    ensure_company(&mut ctx.tx, &company).await?;
    lock_key(&mut ctx.tx, &company, p.key()).await?;
    let (current, row) = current_revision(&mut ctx.tx, &company, p.key(), prior).await?;
    let version_id = match existing(&mut ctx.tx, &company, &p).await? {
        Some((_, d, _)) if d != p.digest => return Err(version_taken(&p)),
        Some((_, _, true)) => return Err(revoked(p.key(), p.version())),
        Some((vid, _, false)) => vid,
        None => {
            let (kind, name) = p.publisher();
            sqlx::query_scalar(
                "INSERT INTO skill_versions (tenant_id,company_id,skill_key,version,name,source,
                   publisher_kind,publisher_name,package,package_digest,required_tools,created_by)
                 VALUES ($1::text::uuid,$2::text::uuid,$3,$4,$5,$6,$7,$8,$9::text::jsonb,$10,$11,$12::text::uuid)
                 RETURNING id::text",
            )
            .bind(&ctx.tenant)
            .bind(&company)
            .bind(p.key())
            .bind(p.version())
            .bind(p.name())
            .bind(&source)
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
                    version_taken(&p)
                } else {
                    e.into()
                }
            })?
        }
    };
    let approve = manager(&ctx.role);
    if approve {
        if row
            .as_ref()
            .is_some_and(|(v, s)| *v == version_id && s == "active")
        {
            return Err(Problem::CodedConflict(
                "conflict",
                format!(
                    "Version {} of {} is already installed. Nothing changed.",
                    p.version(),
                    p.key()
                ),
                None,
            ));
        }
        pin(&mut ctx, &company, p.key(), &version_id, &p.digest, current).await?;
    }
    let change = Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &version_id,
        kind: "skill_version",
        version: if approve { current + 1 } else { current.max(1) },
    };
    change
        .record(
            &mut ctx.tx,
            if approve {
                "skill.installed"
            } else {
                "skill.drafted"
            },
            if approve {
                "SkillInstalled"
            } else {
                "SkillDrafted"
            },
            json!({"companyId":company,"key":p.key(),"version":p.version(),"source":source,
                   "packageDigest":p.digest,"priorRevision":current,
                   "installationRevision": if approve { json!(current + 1) } else { Value::Null }}),
            json!({"companyId":company,"key":p.key(),"versionId":version_id}),
        )
        .await?;
    let body = json!({
        "approved": approve,
        "version": version(&mut ctx.tx, &version_id, true).await?,
        "installation": installation(&mut ctx.tx, &company, p.key()).await?,
    });
    idem.store_status(&mut ctx.tx, StatusCode::CREATED, &body)
        .await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(body)).into_response())
}

/// `POST /v1/companies/{company_id}/skills/{key}/approvals` (agent.manage): pin a reviewed draft.
pub(super) async fn approve(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((company, key)): Path<(String, String)>,
    req: Request,
) -> Response {
    let rid = id.clone();
    async move {
        let mut ctx = scope(&app, req.headers(), None, "agent.manage").await?;
        let company = uuid_param("companyId", &company)?;
        let key = key_param(&key)?;
        let obj = input::object(&req)?;
        let mut errors = vec![];
        input::check_keys(
            obj,
            &["versionId", "packageDigest", "priorRevision"],
            &mut errors,
        );
        let vid = match obj.get("versionId").and_then(Value::as_str) {
            Some(s) if valid_dto_uuid(s) => s.to_ascii_lowercase(),
            _ => {
                errors.push(issue("versionId", "Invalid UUID"));
                String::new()
            }
        };
        let reviewed = digest_field(obj, &mut errors);
        let prior = revision(obj, "priorRevision", &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        ensure_company(&mut ctx.tx, &company).await?;
        lock_key(&mut ctx.tx, &company, &key).await?;
        let v = version(&mut ctx.tx, &vid, false).await?;
        if v["companyId"] != company.as_str() || v["key"] != key.as_str() {
            return Err(Problem::Missing);
        }
        if v["packageDigest"] != reviewed.as_str() {
            return Err(manifest::mismatch(format!(
                "Version {} has digest {}, not the {reviewed} you reviewed. Nothing was approved.",
                v["version"].as_str().unwrap_or(""),
                v["packageDigest"].as_str().unwrap_or("")
            )));
        }
        if v["status"] == "revoked" {
            return Err(revoked(&key, v["version"].as_str().unwrap_or("")));
        }
        let (current, row) = current_revision(&mut ctx.tx, &company, &key, prior).await?;
        if row
            .as_ref()
            .is_some_and(|(cur, s)| *cur == vid && s == "active")
        {
            return Err(Problem::CodedConflict(
                "conflict",
                "This version is already the installed one. Nothing changed.".into(),
                None,
            ));
        }
        pin(&mut ctx, &company, &key, &vid, &reviewed, current).await?;
        Change {
            tenant: &ctx.tenant,
            user: &ctx.user,
            id: &id,
            key: &vid,
            kind: "skill_version",
            version: current + 1,
        }
        .record(
            &mut ctx.tx,
            "skill.approved",
            "SkillApproved",
            json!({"companyId":company,"key":key,"version":v["version"],"packageDigest":reviewed,
                   "priorRevision":current,"installationRevision":current + 1}),
            json!({"companyId":company,"key":key,"versionId":vid}),
        )
        .await?;
        let body = json!({
            "approved": true,
            "version": version(&mut ctx.tx, &vid, true).await?,
            "installation": installation(&mut ctx.tx, &company, &key).await?,
        });
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(body).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&rid))
}

/// `POST /v1/companies/{company_id}/skills/{key}/revocations` (agent.manage): revoke the installed
/// version. Future runs are not given it; a running run that was given it is refused its next
/// effect; receipts of earlier runs stay as they were.
pub(super) async fn revoke(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((company, key)): Path<(String, String)>,
    req: Request,
) -> Response {
    let rid = id.clone();
    async move {
        let mut ctx = scope(&app, req.headers(), None, "agent.manage").await?;
        let company = uuid_param("companyId", &company)?;
        let key = key_param(&key)?;
        let obj = input::object(&req)?;
        let mut errors = vec![];
        input::check_keys(obj, &["versionId", "priorRevision", "reason"], &mut errors);
        let vid = match obj.get("versionId").and_then(Value::as_str) {
            Some(s) if valid_dto_uuid(s) => s.to_ascii_lowercase(),
            _ => {
                errors.push(issue("versionId", "Invalid UUID"));
                String::new()
            }
        };
        let prior = revision(obj, "priorRevision", &mut errors);
        let reason = input::text(obj.get("reason"), "reason", 1, 500, &mut errors)
            .unwrap_or("")
            .to_owned();
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        ensure_company(&mut ctx.tx, &company).await?;
        lock_activation(&mut ctx.tx, &ctx.tenant).await?;
        lock_key(&mut ctx.tx, &company, &key).await?;
        let (current, row) = current_revision(&mut ctx.tx, &company, &key, prior).await?;
        let Some((installed_id, state)) = row else {
            return Err(Problem::Missing);
        };
        if installed_id != vid || state != "active" {
            return Err(Problem::CodedConflict(
                "conflict",
                "Only the installed, active version can be revoked. Nothing changed.".into(),
                Some(json!([{"path":"versionId","message":"not the installed active version"}])),
            ));
        }
        sqlx::query(
            "INSERT INTO skill_revocations (tenant_id,company_id,skill_key,version_id,installation_revision,reason,revoked_by)
             VALUES ($1::text::uuid,$2::text::uuid,$3,$4::text::uuid,$5,$6,$7::text::uuid)",
        )
        .bind(&ctx.tenant)
        .bind(&company)
        .bind(&key)
        .bind(&vid)
        .bind(current + 1)
        .bind(&reason)
        .bind(&ctx.user)
        .execute(&mut *ctx.tx)
        .await?;
        sqlx::query(
            "UPDATE skill_installations SET state='revoked',revision=$3,updated_by=$4::text::uuid
              WHERE company_id=$1::text::uuid AND skill_key=$2",
        )
        .bind(&company)
        .bind(&key)
        .bind(current + 1)
        .bind(&ctx.user)
        .execute(&mut *ctx.tx)
        .await?;
        let running: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM skill_run_receipts r JOIN agent_runs a ON a.id=r.run_id
              WHERE r.version_id=$1::text::uuid AND r.state='active' AND a.state IN ('queued','running')",
        )
        .bind(&vid)
        .fetch_one(&mut *ctx.tx)
        .await?;
        Change {
            tenant: &ctx.tenant,
            user: &ctx.user,
            id: &id,
            key: &vid,
            kind: "skill_version",
            version: current + 1,
        }
        .record(
            &mut ctx.tx,
            "skill.revoked",
            "SkillRevoked",
            json!({"companyId":company,"key":key,"reason":reason,"installationRevision":current + 1,
                   "fencedRuns":running}),
            json!({"companyId":company,"key":key,"versionId":vid}),
        )
        .await?;
        let body = json!({
            "version": version(&mut ctx.tx, &vid, false).await?,
            "installation": installation(&mut ctx.tx, &company, &key).await?,
            "fencedRuns": running,
        });
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(body).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&rid))
}
