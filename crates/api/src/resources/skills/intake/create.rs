//! `POST CO/skill-intakes` (bounded intake, one result per candidate) and its reads.
use super::archive::{self, Entry, Kind, LIMITS, Refusal};
use super::normalize::{self, Claim, Mode};
use super::*;
use crate::idempotency::PostKey;
use crate::resources::{change::Change, ensure_company};
use base64::{Engine, engine::general_purpose::STANDARD};

fn refusal(r: Refusal, path: &str) -> Problem {
    match r {
        Refusal::TooLarge(detail) => {
            Problem::Refused(StatusCode::PAYLOAD_TOO_LARGE, "payload_too_large", detail)
        }
        Refusal::Unreadable(detail) => {
            Problem::ValidationDetail(detail.clone(), json!([{"path": path, "message": detail}]))
        }
    }
}

/// Base64 text decoded, after checking that it cannot exceed `max` bytes.
fn decode(s: &str, path: &str, max: usize) -> Result<Vec<u8>, Problem> {
    if s.len() / 4 * 3 > max + 2 {
        return Err(refusal(
            Refusal::TooLarge(format!(
                "The upload exceeds its size limit of {max} bytes. Nothing was imported."
            )),
            path,
        ));
    }
    STANDARD.decode(s).map_err(|_| {
        Problem::ValidationDetail(
            format!("{path} is not base64"),
            json!([{"path": path, "message": "must be base64"}]),
        )
    })
}

/// `SkillIntakeCreate` → (source, claim, entries, mode, received bytes).
#[allow(clippy::type_complexity)]
fn body(obj: &Map<String, Value>) -> Result<(String, Claim, Vec<Entry>, Mode, usize), Problem> {
    let mut errors = vec![];
    let source = obj
        .get("source")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let payload = match source.as_str() {
        "folder" | "parent" => "entries",
        "zip" => "archiveBase64",
        "skillMd" => "content",
        _ => {
            errors.push(issue(
                "source",
                "Invalid option: expected one of \"folder\"|\"parent\"|\"zip\"|\"skillMd\"",
            ));
            ""
        }
    };
    let mut keys = vec!["source", "publisher", "sourceRef"];
    if !payload.is_empty() {
        keys.push(payload);
    }
    input::check_keys(obj, &keys, &mut errors);
    let mut claim = Claim {
        kind: String::new(),
        name: String::new(),
        source_ref: None,
    };
    match obj.get("publisher").and_then(Value::as_object) {
        Some(p) => {
            input::check_keys(p, &["kind", "name"], &mut errors);
            match p.get("kind").and_then(Value::as_str) {
                Some(k @ ("company" | "thirdParty")) => claim.kind = k.to_owned(),
                _ => errors.push(issue(
                    "publisher.kind",
                    "Invalid option: expected one of \"company\"|\"thirdParty\"",
                )),
            }
            if let Some(n) = input::text(p.get("name"), "publisher.name", 1, 120, &mut errors) {
                claim.name = n.to_owned();
            }
        }
        None => errors.push(issue(
            "publisher",
            "Invalid input: expected object, received undefined",
        )),
    }
    match obj.get("sourceRef") {
        Some(Value::Null) if claim.kind != "thirdParty" => {}
        Some(Value::String(_)) => {
            claim.source_ref = input::text(obj.get("sourceRef"), "sourceRef", 1, 500, &mut errors)
                .map(str::to_owned);
        }
        _ => errors.push(issue(
            "sourceRef",
            if claim.kind == "thirdParty" {
                "a third-party package names where it came from"
            } else {
                "Invalid input: expected string or null"
            },
        )),
    }
    if claim.kind == "company" && claim.source_ref.is_some() {
        errors.push(issue(
            "sourceRef",
            "a company package has no outside source",
        ));
    }
    let mut entries = vec![];
    let mut received = 0usize;
    match source.as_str() {
        "folder" | "parent" => match obj.get("entries").and_then(Value::as_array) {
            Some(list) if list.len() > LIMITS.entries => {
                return Err(refusal(
                    Refusal::TooLarge(format!(
                        "The upload exceeds its entry count limit of {}. Nothing was imported.",
                        LIMITS.entries
                    )),
                    "entries",
                ));
            }
            Some(list) if list.is_empty() => errors.push(issue("entries", "lists no files")),
            Some(list) => {
                for (i, e) in list.iter().enumerate() {
                    let at = format!("entries.{i}");
                    let Some(e) = e.as_object() else {
                        errors.push(issue(&at, "Invalid input: expected object"));
                        continue;
                    };
                    input::check_keys(
                        e,
                        &["path", "type", "executable", "contentBase64"],
                        &mut errors,
                    );
                    let path = match e.get("path").and_then(Value::as_str) {
                        Some(p) if !p.is_empty() && p.len() <= LIMITS.path_bytes => p.to_owned(),
                        _ => {
                            errors.push(issue(&format!("{at}.path"), "must be 1-600 bytes"));
                            continue;
                        }
                    };
                    let Some(kind) = e.get("type").and_then(Value::as_str).and_then(Kind::parse)
                    else {
                        errors.push(issue(
                            &format!("{at}.type"),
                            "Invalid option: expected one of \"file\"|\"directory\"|\"symlink\"|\"special\"",
                        ));
                        continue;
                    };
                    let Some(executable) = e.get("executable").and_then(Value::as_bool) else {
                        errors.push(issue(
                            &format!("{at}.executable"),
                            "Invalid input: expected boolean",
                        ));
                        continue;
                    };
                    let Some(raw) = e.get("contentBase64").and_then(Value::as_str) else {
                        errors.push(issue(
                            &format!("{at}.contentBase64"),
                            "Invalid input: expected string",
                        ));
                        continue;
                    };
                    let bytes = decode(raw, &format!("{at}.contentBase64"), LIMITS.input_bytes)?;
                    received += bytes.len();
                    if received > LIMITS.input_bytes {
                        return Err(refusal(
                            Refusal::TooLarge(format!(
                                "The upload exceeds its size limit of {} bytes. Nothing was imported.",
                                LIMITS.input_bytes
                            )),
                            "entries",
                        ));
                    }
                    entries.push(Entry {
                        path,
                        kind,
                        executable,
                        bytes,
                    });
                }
            }
            None => errors.push(issue("entries", "Invalid input: expected array")),
        },
        "zip" => match obj.get("archiveBase64").and_then(Value::as_str) {
            Some(raw) if errors.is_empty() => {
                let bytes = decode(raw, "archiveBase64", LIMITS.input_bytes)?;
                received = bytes.len();
                entries =
                    archive::unzip(&bytes, &LIMITS).map_err(|r| refusal(r, "archiveBase64"))?;
            }
            Some(_) => {}
            None => errors.push(issue("archiveBase64", "Invalid input: expected string")),
        },
        "skillMd" => match obj.get("content").and_then(Value::as_str) {
            Some("") => errors.push(issue("content", "is empty")),
            Some(c) => {
                if c.len() > LIMITS.input_bytes {
                    return Err(refusal(
                        Refusal::TooLarge(format!(
                            "The upload exceeds its size limit of {} bytes. Nothing was imported.",
                            LIMITS.input_bytes
                        )),
                        "content",
                    ));
                }
                received = c.len();
                entries.push(Entry {
                    path: normalize::INSTRUCTIONS.into(),
                    kind: Kind::File,
                    executable: false,
                    bytes: c.as_bytes().to_vec(),
                });
            }
            None => errors.push(issue("content", "Invalid input: expected string")),
        },
        _ => {}
    }
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    archive::check_entries(&entries, &LIMITS).map_err(|r| refusal(r, payload))?;
    let mode = match source.as_str() {
        "parent" => Mode::Parent,
        "zip" => Mode::Detect,
        _ => Mode::Single,
    };
    Ok((source, claim, entries, mode, received))
}

/// `POST /v1/companies/{company_id}/skill-intakes` (Idempotency-Key required): bounds the input,
/// evaluates each candidate and stages the accepted ones for review. Installs nothing.
pub(super) async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    req: Request,
) -> Response {
    create_inner(&app, &id, &company, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn create_inner(
    app: &App,
    id: &RequestId,
    company: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "run.start").await?;
    let company = uuid_param("companyId", company)?;
    versions::idempotency_key(req.headers())?;
    let obj = input::object(&req)?;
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
    let (source, claim, entries, mode, received) = body(obj)?;
    ensure_company(&mut ctx.tx, &company).await?;
    dispose(&mut ctx.tx).await?;
    let started = std::time::Instant::now();
    let outcome = normalize::candidates(&entries, mode, &claim, &LIMITS)
        .map_err(|r| refusal(r, "entries"))?;
    if started.elapsed() > LIMITS.time {
        return Err(refusal(
            Refusal::TooLarge(format!(
                "The upload took longer than {} s to evaluate. Nothing was imported.",
                LIMITS.time.as_secs()
            )),
            "entries",
        ));
    }
    let expanded: usize = entries.iter().map(|e| e.bytes.len()).sum();
    let intake: String = sqlx::query_scalar(
        "INSERT INTO skill_intakes (tenant_id,company_id,source_kind,publisher_kind,publisher_name,
           source_ref,received_bytes,expanded_bytes,entry_count,ignored_paths,created_by)
         VALUES ($1::text::uuid,$2::text::uuid,$3,$4,$5,$6,$7,$8,$9,$10,$11::text::uuid)
         RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(&company)
    .bind(&source)
    .bind(&claim.kind)
    .bind(&claim.name)
    .bind(&claim.source_ref)
    .bind(received as i32)
    .bind(expanded as i32)
    .bind(entries.len() as i32)
    .bind(&outcome.ignored)
    .bind(&ctx.user)
    .fetch_one(&mut *ctx.tx)
    .await?;
    for (ordinal, c) in outcome.candidates.iter().enumerate() {
        let p = c.package.as_ref();
        sqlx::query(
            "INSERT INTO skill_intake_items (tenant_id,company_id,intake_id,ordinal,root,disposition,
               issues,skill_key,version,package_digest,file_count,total_bytes,package)
             VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6,$7::text::jsonb,$8,$9,$10,
                     $11,$12,$13::text::jsonb)",
        )
        .bind(&ctx.tenant)
        .bind(&company)
        .bind(&intake)
        .bind(ordinal as i16)
        .bind(&c.root)
        .bind(if p.is_some() { "accepted" } else { "rejected" })
        .bind(Value::Array(c.issues.clone()).to_string())
        .bind(p.map(|p| p.key().to_owned()))
        .bind(p.map(|p| p.version().to_owned()))
        .bind(p.map(|p| p.digest.clone()))
        .bind(c.file_count as i32)
        .bind(c.total_bytes as i32)
        .bind(p.map(|p| p.stored().to_string()))
        .execute(&mut *ctx.tx)
        .await?;
    }
    let accepted = outcome
        .candidates
        .iter()
        .filter(|c| c.package.is_some())
        .count();
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &intake,
        kind: "skill_intake",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "skill.intake_created",
        "SkillIntakeCreated",
        json!({"companyId":company,"source":source,"publisherKind":claim.kind,
               "candidates":outcome.candidates.len(),"accepted":accepted,
               "receivedBytes":received,"expandedBytes":expanded}),
        json!({"companyId":company,"intakeId":intake}),
    )
    .await?;
    let body = intake_json(&mut ctx.tx, &ctx.role, &company, &intake).await?;
    idem.store_status(&mut ctx.tx, StatusCode::CREATED, &body)
        .await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(body)).into_response())
}

/// Removes the tenant's expired staged packages (ADR-0223 addendum: within 24 h).
pub(in crate::resources::skills) async fn dispose(tx: &mut Tx) -> Result<(), Problem> {
    sqlx::query("SELECT skill_intake_dispose()")
        .execute(&mut **tx)
        .await?;
    Ok(())
}

/// The intake's row as the caller may see it, or 404.
pub(super) async fn intake_row(tx: &mut Tx, company: &str, intake: &str) -> Result<Value, Problem> {
    let raw: Option<String> = sqlx::query_scalar(concat!(
        "SELECT json_build_object('id',s.id,'companyId',s.company_id,'source',s.source_kind,
           'publisher',json_build_object('kind',s.publisher_kind,'name',s.publisher_name),
           'sourceRef',s.source_ref,'receivedBytes',s.received_bytes,'expandedBytes',s.expanded_bytes,
           'entryCount',s.entry_count,'ignored',s.ignored_paths,
           'createdBy',json_build_object('id',s.created_by,'you',s.created_by=auth.current_user_id()),
           'createdAt',",
        iso!("s.created_at"),
        ",'discardAfter',",
        iso!("s.discard_after"),
        ")::text FROM skill_intakes s WHERE s.id=$1::text::uuid AND s.company_id=$2::text::uuid"
    ))
    .bind(intake)
    .bind(company)
    .fetch_optional(&mut **tx)
    .await?;
    versions::parse(&raw.ok_or(Problem::Missing)?)
}

/// Every item of an intake: its stored summary and its staged package (if any), by ordinal.
pub(super) async fn items(
    tx: &mut Tx,
    intake: &str,
) -> Result<Vec<(Value, Option<Value>)>, Problem> {
    let rows: Vec<(String, Option<String>)> = sqlx::query_as(concat!(
        "SELECT json_build_object('id',i.id,'ordinal',i.ordinal,'root',i.root,
           'disposition',i.disposition,'issues',i.issues,'key',i.skill_key,'version',i.version,
           'packageDigest',i.package_digest,'fileCount',i.file_count,'totalBytes',i.total_bytes,
           'disposed',i.disposed_at IS NOT NULL,
           'selection',(SELECT json_build_object('versionId',x.version_id,'approved',x.approved,
               'selectedBy',json_build_object('id',x.selected_by,'you',x.selected_by=auth.current_user_id()),
               'selectedAt',",
        iso!("x.created_at"),
        ") FROM skill_intake_selections x WHERE x.tenant_id=i.tenant_id AND x.item_id=i.id))::text,
           i.package::text
         FROM skill_intake_items i WHERE i.intake_id=$1::text::uuid ORDER BY i.ordinal"
    ))
    .bind(intake)
    .fetch_all(&mut **tx)
    .await?;
    rows.into_iter()
        .map(|(j, p)| {
            Ok((
                versions::parse(&j)?,
                p.map(|p| versions::parse(&p)).transpose()?,
            ))
        })
        .collect()
}

/// One item as `SkillIntakeItem`: what was derived for review and what selecting it would change
/// in this company now (existing version, installation, diff).
pub(super) async fn item_json(
    tx: &mut Tx,
    company: &str,
    mut item: Value,
    package: Option<&Value>,
) -> Result<Value, Problem> {
    let m = package.map(|p| &p["manifest"]);
    item["name"] = m.map_or(Value::Null, |m| m["name"].clone());
    item["description"] = m.map_or(Value::Null, |m| m["description"].clone());
    item["publisher"] = m.map_or(Value::Null, |m| m["publisher"].clone());
    item["sourceRef"] = m.map_or(Value::Null, |m| m["source"]["ref"].clone());
    item["requiredTools"] = m.map_or(json!([]), |m| m["requiredTools"].clone());
    item["files"] = m.map_or(json!([]), |m| m["files"].clone());
    item["existingVersion"] = Value::Null;
    item["installation"] = Value::Null;
    item["priorRevision"] = json!(0);
    item["diff"] = Value::Null;
    let (Some(key), Some(version), Some(digest)) = (
        item["key"].as_str().map(str::to_owned),
        item["version"].as_str().map(str::to_owned),
        item["packageDigest"].as_str().map(str::to_owned),
    ) else {
        return Ok(item);
    };
    let found: Option<(String, String, bool)> = sqlx::query_as(
        "SELECT v.id::text,v.package_digest,
                EXISTS (SELECT 1 FROM skill_revocations r WHERE r.tenant_id=v.tenant_id AND r.version_id=v.id)
           FROM skill_versions v
          WHERE v.company_id=$1::text::uuid AND v.skill_key=$2 AND v.version=$3",
    )
    .bind(company)
    .bind(&key)
    .bind(&version)
    .fetch_optional(&mut **tx)
    .await?;
    item["existingVersion"] = found.map_or(
        Value::Null,
        |(id, d, r)| json!({"id": id, "sameBytes": d == digest, "revoked": r}),
    );
    if let Some(inst) = versions::installation(tx, company, &key).await? {
        item["priorRevision"] = inst["revision"].clone();
        if let Some(m) = m {
            let old = versions::version(tx, inst["versionId"].as_str().unwrap_or(""), true).await?;
            item["diff"] = manifest::diff(
                &old["manifest"],
                old["packageDigest"].as_str().unwrap_or(""),
                m,
                &digest,
            );
        }
        item["installation"] = inst;
    }
    Ok(item)
}

/// `SkillIntake`: the intake with every item, as the caller may see it now.
pub(in crate::resources::skills) async fn intake_json(
    tx: &mut Tx,
    role: &str,
    company: &str,
    intake: &str,
) -> Result<Value, Problem> {
    let mut body = intake_row(tx, company, intake).await?;
    let mut out = vec![];
    for (item, package) in items(tx, intake).await? {
        out.push(item_json(tx, company, item, package.as_ref()).await?);
    }
    body["items"] = Value::Array(out);
    body["canApprove"] = json!(versions::manager(role));
    Ok(body)
}

/// `GET /v1/companies/{company_id}/skill-intakes/{intake_id}`: the author's or a reviewer's.
pub(super) async fn read(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((company, intake)): Path<(String, String)>,
    headers: axum::http::HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "company.read").await?;
        let company = uuid_param("companyId", &company)?;
        let intake = uuid_param("intakeId", &intake)?;
        ensure_company(&mut ctx.tx, &company).await?;
        dispose(&mut ctx.tx).await?;
        let body = intake_json(&mut ctx.tx, &ctx.role, &company, &intake).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(body).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// `GET .../skill-intakes/{intake_id}/items/{item_id}`: one candidate with its manifest and the
/// exact text of each staged file (inert: shown, never run). Empty once disposed of.
pub(super) async fn item(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((company, intake, item)): Path<(String, String, String)>,
    headers: axum::http::HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "company.read").await?;
        let company = uuid_param("companyId", &company)?;
        let intake = uuid_param("intakeId", &intake)?;
        let item = uuid_param("itemId", &item)?;
        ensure_company(&mut ctx.tx, &company).await?;
        dispose(&mut ctx.tx).await?;
        intake_row(&mut ctx.tx, &company, &intake).await?;
        let (row, package) = items(&mut ctx.tx, &intake)
            .await?
            .into_iter()
            .find(|(i, _)| i["id"] == item.as_str())
            .ok_or(Problem::Missing)?;
        let files: Vec<Value> = match &package {
            Some(p) => p["manifest"]["files"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|f| {
                    let content = p["files"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .find(|c| c["path"] == f["path"])
                        .map_or(Value::Null, |c| c["content"].clone());
                    json!({"path":f["path"],"kind":f["kind"],"bytes":f["bytes"],"digest":f["digest"],
                           "content":content})
                })
                .collect(),
            None => vec![],
        };
        let manifest = package
            .as_ref()
            .map_or(Value::Null, |p| p["manifest"].clone());
        let summary = item_json(&mut ctx.tx, &company, row, package.as_ref()).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(
            Entity(json!({"intakeId":intake,"companyId":company,"item":summary,
                          "manifest":manifest,"files":files}))
            .into_response(),
        )
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}
