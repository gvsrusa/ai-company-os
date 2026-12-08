//! `POST CO/skill-intakes/{intake_id}/installations`: install exactly the selected, reviewed
//! candidates. Each selection names the item, the package digest the person reviewed and the
//! installation revision they reviewed it against; the staged package is verified again and then
//! follows the 0204 flow (an owner/admin pins it, any other author records a private draft).
//! Nothing is installed unless every selected item still matches what was reviewed.
use super::create::{dispose, intake_json, intake_row, items};
use super::*;
use crate::idempotency::PostKey;
use crate::resources::{change::Change, ensure_company};

const SELECT_MAX: usize = 16;

struct Pick {
    item: String,
    digest: String,
    prior: i64,
}

fn picks(obj: &Map<String, Value>) -> Result<Vec<Pick>, Problem> {
    let mut errors = vec![];
    input::check_keys(obj, &["items"], &mut errors);
    let list = obj.get("items").and_then(Value::as_array);
    let mut out: Vec<Pick> = vec![];
    match list {
        Some(l) if !l.is_empty() && l.len() <= SELECT_MAX => {
            for (i, v) in l.iter().enumerate() {
                let at = format!("items.{i}");
                let Some(o) = v.as_object() else {
                    errors.push(issue(&at, "Invalid input: expected object"));
                    continue;
                };
                let mut local = vec![];
                input::check_keys(o, &["itemId", "packageDigest", "priorRevision"], &mut local);
                let item = match o.get("itemId").and_then(Value::as_str) {
                    Some(s) if valid_dto_uuid(s) => s.to_ascii_lowercase(),
                    _ => {
                        local.push(issue(&format!("{at}.itemId"), "Invalid UUID"));
                        String::new()
                    }
                };
                let digest = versions::digest_field(o, &mut local);
                let prior = versions::revision(o, "priorRevision", &mut local);
                for e in &mut local {
                    let p = e["path"].as_str().unwrap_or("").to_owned();
                    if !p.starts_with("items.") {
                        e["path"] = json!(if p == "(body)" {
                            at.clone()
                        } else {
                            format!("{at}.{p}")
                        });
                    }
                }
                errors.extend(local);
                if out.iter().any(|p| p.item == item) {
                    errors.push(issue(&format!("{at}.itemId"), "listed twice"));
                }
                out.push(Pick {
                    item,
                    digest,
                    prior,
                });
            }
        }
        _ => errors.push(issue(
            "items",
            &format!("must list 1 to {SELECT_MAX} selected packages"),
        )),
    }
    if errors.is_empty() {
        Ok(out)
    } else {
        Err(input::invalid(errors))
    }
}

pub(super) async fn install(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((company, intake)): Path<(String, String)>,
    req: Request,
) -> Response {
    install_inner(&app, &id, &company, &intake, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn install_inner(
    app: &App,
    id: &RequestId,
    company: &str,
    intake: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "run.start").await?;
    let company = uuid_param("companyId", company)?;
    let intake = uuid_param("intakeId", intake)?;
    versions::idempotency_key(req.headers())?;
    let obj = input::object(&req)?;
    let picks = picks(obj)?;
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
    ensure_company(&mut ctx.tx, &company).await?;
    dispose(&mut ctx.tx).await?;
    intake_row(&mut ctx.tx, &company, &intake).await?;
    let source: String =
        sqlx::query_scalar("SELECT publisher_kind FROM skill_intakes WHERE id=$1::text::uuid")
            .bind(&intake)
            .fetch_one(&mut *ctx.tx)
            .await?;
    let stored = items(&mut ctx.tx, &intake).await?;
    // Verify every selection against the staged, reviewed bytes before writing anything.
    let mut chosen: Vec<(String, manifest::Package, i64)> = vec![];
    for (n, pick) in picks.iter().enumerate() {
        let at = format!("items.{n}.itemId");
        let Some((row, package)) = stored.iter().find(|(i, _)| i["id"] == pick.item.as_str())
        else {
            return Err(Problem::CodedConflict(
                "conflict",
                "A selected package is not part of this intake. Nothing was installed.".into(),
                Some(json!([{"path": at, "message": "not in this intake"}])),
            ));
        };
        let root = row["root"].as_str().unwrap_or("");
        let shown = if root.is_empty() {
            "The package".to_owned()
        } else {
            format!("Package {root}")
        };
        if row["disposition"] != "accepted" {
            return Err(Problem::CodedConflict(
                "conflict",
                format!(
                    "{shown} was rejected at intake and cannot be installed. Nothing was installed."
                ),
                Some(json!([{"path": at, "message": "rejected at intake"}])),
            ));
        }
        if !row["selection"].is_null() {
            return Err(Problem::CodedConflict(
                "conflict",
                format!("{shown} was already installed from this intake. Nothing changed."),
                Some(json!([{"path": at, "message": "already selected"}])),
            ));
        }
        let Some(package) = package else {
            return Err(Problem::CodedConflict(
                "conflict",
                format!(
                    "{shown}'s staged bytes were disposed of (intakes keep them 24 hours). Nothing was installed. Upload it again."
                ),
                Some(json!([{"path": at, "message": "staged bytes disposed of"}])),
            ));
        };
        crate::resources::skills::registry::fresh(&mut ctx.tx, &pick.item, &at).await?; // Cowork 25
        if row["packageDigest"] != pick.digest.as_str() {
            return Err(manifest::mismatch(format!(
                "{shown} is not the one you reviewed: you reviewed {}, its bytes are {}. Nothing was installed. Review it again.",
                pick.digest,
                row["packageDigest"].as_str().unwrap_or("")
            )));
        }
        let p = manifest::parse(Some(&import_form(package)), &source)?;
        if p.digest != pick.digest {
            return Err(manifest::mismatch(format!(
                "{shown}'s staged bytes no longer verify against {}. Nothing was installed.",
                pick.digest
            )));
        }
        if chosen.iter().any(|(_, q, _)| q.key() == p.key()) {
            return Err(input::invalid(vec![issue(
                &at,
                &format!(
                    "selects a second package with the skill key {}; install one version of a skill at a time",
                    p.key()
                ),
            )]));
        }
        chosen.push((pick.item.clone(), p, pick.prior));
    }
    // Lock skill keys in a deterministic order.
    chosen.sort_by(|a, b| a.1.key().cmp(b.1.key()));
    let approve = versions::manager(&ctx.role);
    let mut results = vec![];
    for (item, p, prior) in &chosen {
        versions::lock_key(&mut ctx.tx, &company, p.key()).await?;
        let (current, row) =
            versions::current_revision(&mut ctx.tx, &company, p.key(), *prior).await?;
        let version_id = match versions::existing(&mut ctx.tx, &company, p).await? {
            Some((_, d, _)) if d != p.digest => return Err(versions::version_taken(p)),
            Some((_, _, true)) => return Err(versions::revoked(p.key(), p.version())),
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
                        versions::version_taken(p)
                    } else {
                        e.into()
                    }
                })?
            }
        };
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
            versions::pin(&mut ctx, &company, p.key(), &version_id, &p.digest, current).await?;
        }
        sqlx::query(
            "INSERT INTO skill_intake_selections (tenant_id,company_id,intake_id,item_id,skill_key,
               version_id,package_digest,approved,selected_by)
             VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6::text::uuid,$7,$8,
                     $9::text::uuid)",
        )
        .bind(&ctx.tenant)
        .bind(&company)
        .bind(&intake)
        .bind(item)
        .bind(p.key())
        .bind(&version_id)
        .bind(&p.digest)
        .bind(approve)
        .bind(&ctx.user)
        .execute(&mut *ctx.tx)
        .await?;
        Change {
            tenant: &ctx.tenant,
            user: &ctx.user,
            id,
            key: &version_id,
            kind: "skill_version",
            version: if approve { current + 1 } else { current.max(1) },
        }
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
                   "packageDigest":p.digest,"priorRevision":current,"intakeId":intake,"itemId":item,
                   "installationRevision": if approve { json!(current + 1) } else { Value::Null }}),
            json!({"companyId":company,"key":p.key(),"versionId":version_id}),
        )
        .await?;
        results.push(json!({
            "itemId": item,
            "version": versions::version(&mut ctx.tx, &version_id, true).await?,
            "installation": versions::installation(&mut ctx.tx, &company, p.key()).await?,
        }));
    }
    let body = json!({
        "intakeId": intake,
        "approved": approve,
        "items": results,
        "intake": intake_json(&mut ctx.tx, &ctx.role, &company, &intake).await?,
    });
    idem.store_status(&mut ctx.tx, StatusCode::CREATED, &body)
        .await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(body)).into_response())
}
