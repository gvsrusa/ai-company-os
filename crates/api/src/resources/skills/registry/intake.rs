//! `POST CO/skill-registry/intakes` (Idempotency-Key required): download exactly one listed
//! version, verify it against the digest the person reviewed and the registry lists, and stage it
//! as a 06b intake with immutable provenance. Installs nothing. `GET …/intakes/{intake_id}`
//! returns the provenance with the intake and whether the registry has since served other bytes.
//! [`fresh`] is the selection-time check 06b's installation calls for registry items.
use super::adapter::{self, Fault};
use super::*;
use crate::idempotency::PostKey;
use crate::resources::skills::intake::{
    archive::{self, LIMITS, Refusal},
    create::{dispose, intake_json},
    normalize::{self, Claim, Mode},
};
use crate::resources::skills::versions::manifest;
use crate::resources::{change::Change, ensure_company};

struct Locator {
    package: String,
    version: String,
    digest: String,
}

/// `SkillRegistryIntakeCreate`.
fn body(obj: &serde_json::Map<String, Value>) -> Result<Locator, Problem> {
    let mut errors = vec![];
    input::check_keys(obj, &["package", "version", "downloadDigest"], &mut errors);
    let s = |k: &str| obj.get(k).and_then(Value::as_str).unwrap_or("").to_owned();
    let (package, version, digest) = (s("package"), s("version"), s("downloadDigest"));
    if !adapter::valid_package(&package) {
        errors.push(issue(
            "package",
            "must be a registry package name: 1-100 lowercase letters, digits, '.', '_' or '-'",
        ));
    }
    if !adapter::valid_version(&version) {
        errors.push(issue(
            "version",
            "must be a registry version (1-64 characters)",
        ));
    }
    if !adapter::valid_digest(&digest) {
        errors.push(issue("downloadDigest", "must be sha256:<64 lowercase hex>"));
    }
    if errors.is_empty() {
        Ok(Locator {
            package,
            version,
            digest,
        })
    } else {
        Err(input::invalid(errors))
    }
}

/// Serializes imports and selections of one registry version in one company.
async fn lock(
    tx: &mut Tx,
    company: &str,
    registry: &str,
    package: &str,
    version: &str,
) -> Result<(), Problem> {
    sqlx::query(
        "SELECT pg_advisory_xact_lock(hashtextextended(
           'skill_registry:'||auth.current_tenant_id()::text||':'||$1||':'||$2||':'||$3||'@'||$4,0))",
    )
    .bind(company)
    .bind(registry)
    .bind(package)
    .bind(version)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

fn version_unavailable(detail: String) -> Problem {
    Problem::CodedConflict("skill_registry_version_unavailable", detail, None)
}

fn upstream_changed(detail: String) -> Problem {
    Problem::CodedConflict(
        "skill_upstream_changed",
        detail,
        Some(json!([{"path": "downloadDigest", "message": "the registry now lists other bytes"}])),
    )
}

fn archive_invalid(detail: String) -> Problem {
    Problem::Refused(
        StatusCode::UNPROCESSABLE_ENTITY,
        "skill_registry_archive_invalid",
        detail,
    )
}

fn refusal(r: Refusal) -> Problem {
    match r {
        Refusal::TooLarge(detail) => {
            Problem::Refused(StatusCode::PAYLOAD_TOO_LARGE, "payload_too_large", detail)
        }
        Refusal::Unreadable(detail) => archive_invalid(format!(
            "The registry's archive is not a readable ZIP: {detail} Nothing was imported."
        )),
    }
}

/// `SkillRegistryIntake`: provenance, whether the registry has since served other bytes for the
/// version, and the 06b intake as the caller may see it now.
async fn registry_intake_json(
    tx: &mut Tx,
    role: &str,
    company: &str,
    intake: &str,
) -> Result<Value, Problem> {
    let raw: Option<String> = sqlx::query_scalar(concat!(
        "SELECT json_build_object('intakeId',p.intake_id,'itemId',p.item_id,
           'registry',json_build_object('id',p.registry_id,'origin',p.registry_origin),
           'package',p.package_name,'version',p.version,'publisherClaim',p.publisher_claim,
           'upstreamDigest',p.upstream_digest,'downloadDigest',p.download_digest,
           'downloadBytes',p.download_bytes,'packageDigest',p.package_digest,
           'publishedAt',",
        iso!("p.published_at"),
        ",'reputation',CASE WHEN p.reputation_value IS NULL THEN json_build_object('state','unavailable')
             ELSE json_build_object('state','available','value',p.reputation_value,
                    'source',p.reputation_source,'observedAt',",
        iso!("p.reputation_observed_at"),
        ") END,'observedAt',",
        iso!("p.observed_at"),
        ",'createdBy',json_build_object('id',p.created_by,'you',p.created_by=auth.current_user_id()),
           'latestDigest',skill_registry_latest_digest(p.company_id,p.registry_id,p.package_name,p.version)
         )::text
          FROM skill_registry_provenance p
         WHERE p.intake_id=$1::text::uuid AND p.company_id=$2::text::uuid"
    ))
    .bind(intake)
    .bind(company)
    .fetch_optional(&mut **tx)
    .await?;
    let mut provenance = versions::parse(&raw.ok_or(Problem::Missing)?)?;
    let latest = provenance["latestDigest"].take();
    provenance
        .as_object_mut()
        .expect("object")
        .remove("latestDigest");
    let changed = latest != provenance["downloadDigest"];
    Ok(json!({
        "provenance": provenance,
        "upstream": {"latestDigest": latest, "changed": changed},
        "intake": intake_json(tx, role, company, intake).await?,
    }))
}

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
    let path = req.uri().path().to_owned();
    let idem = PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        &path,
        &Value::Object(obj.clone()),
    )?;
    // The download happens between two commits: hold the key's effect lock until the result is
    // stored, so one key downloads and stages at most once.
    let _held = idem
        .hold(
            &app.db,
            "A registry import with this Idempotency-Key is still in progress. Try again shortly to see its result.",
        )
        .await?;
    if let Some((status, body)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return Ok((status, Entity(body)).into_response());
    }
    let want = body(obj)?;
    ensure_company(&mut ctx.tx, &company).await?;
    dispose(&mut ctx.tx).await?;
    let registry = adapter::registry(app).ok_or_else(adapter::unavailable)?;
    ctx.tx.commit().await?;

    // ------------------------------------------------------------ the registry (no transaction)
    let listing = registry.package(&want.package).await.map_err(|f| match f {
        Fault::NotFound => version_unavailable(format!(
            "The registry no longer lists {}. Nothing was imported.",
            want.package
        )),
        f => f.problem(),
    })?;
    let shown = format!("{} {}", want.package, want.version);
    let listed = listing["versions"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|v| v["version"] == want.version.as_str())
        .cloned()
        .ok_or_else(|| {
            version_unavailable(format!(
                "The registry no longer lists {shown}. Nothing was imported. Choose a listed version."
            ))
        })?;
    if listed["yanked"] == true {
        return Err(version_unavailable(format!(
            "The registry withdrew {shown}. Nothing was imported. Choose another version."
        )));
    }
    let upstream = listed["upstreamDigest"].as_str().unwrap_or("").to_owned();
    if upstream != want.digest {
        return Err(upstream_changed(format!(
            "The registry now lists other bytes for {shown} than the ones you reviewed ({} → {}). Nothing was imported. Review the version again.",
            want.digest, upstream
        )));
    }
    if listed["tooLarge"] == true {
        return Err(Problem::Refused(
            StatusCode::PAYLOAD_TOO_LARGE,
            "payload_too_large",
            format!(
                "{shown} is larger than an intake accepts ({} bytes). Nothing was downloaded.",
                adapter::ARCHIVE_BYTES
            ),
        ));
    }
    // A duplicate import of the same reviewed bytes, still listed, still staged for this person
    // and still the latest observed for this version, is that intake: nothing is downloaded again.
    let mut ctx = scope(app, req.headers(), None, "run.start").await?;
    if let Some((status, body)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return Ok((status, Entity(body)).into_response());
    }
    ensure_company(&mut ctx.tx, &company).await?;
    lock(
        &mut ctx.tx,
        &company,
        &registry.id,
        &want.package,
        &want.version,
    )
    .await?;
    let staged: Option<String> = sqlx::query_scalar(
        "SELECT p.intake_id::text
           FROM skill_registry_provenance p
           JOIN skill_intakes s ON s.tenant_id=p.tenant_id AND s.id=p.intake_id
          WHERE p.company_id=$1::text::uuid AND p.registry_id=$2 AND p.package_name=$3
            AND p.version=$4 AND p.download_digest=$5 AND s.created_by=auth.current_user_id()
            AND s.discard_after > now()
            AND skill_registry_latest_digest(p.company_id,p.registry_id,p.package_name,p.version)=$5
          ORDER BY p.observed_at DESC LIMIT 1",
    )
    .bind(&company)
    .bind(&registry.id)
    .bind(&want.package)
    .bind(&want.version)
    .bind(&want.digest)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    if let Some(intake) = staged {
        let body = registry_intake_json(&mut ctx.tx, &ctx.role, &company, &intake).await?;
        idem.store_status(&mut ctx.tx, StatusCode::OK, &body)
            .await?;
        ctx.tx.commit().await?;
        return Ok((StatusCode::OK, Entity(body)).into_response());
    }
    ctx.tx.commit().await?;

    let bytes = registry
        .archive(&want.package, &want.version)
        .await
        .map_err(|f| match f {
            Fault::NotFound => version_unavailable(format!(
                "The registry no longer serves {shown}. Nothing was imported."
            )),
            f => f.problem(),
        })?;
    let computed = manifest::digest(&bytes);
    if computed != upstream {
        return Err(Problem::Refused(
            StatusCode::BAD_GATEWAY,
            "skill_registry_digest_mismatch",
            format!(
                "The bytes downloaded for {shown} are {computed}, not {upstream} as the registry lists. Nothing was imported."
            ),
        ));
    }
    let started = std::time::Instant::now();
    let entries = archive::unzip(&bytes, &LIMITS).map_err(refusal)?;
    archive::check_entries(&entries, &LIMITS).map_err(refusal)?;
    let claim = Claim {
        kind: "thirdParty".into(),
        name: listing["publisherClaim"].as_str().unwrap_or("").to_owned(),
        source_ref: Some(format!(
            "registry:{}/{}@{}",
            registry.id, want.package, want.version
        )),
    };
    let outcome =
        normalize::candidates(&entries, Mode::Detect, &claim, &LIMITS).map_err(refusal)?;
    if started.elapsed() > LIMITS.time {
        return Err(refusal(Refusal::TooLarge(format!(
            "The archive took longer than {} s to evaluate. Nothing was imported.",
            LIMITS.time.as_secs()
        ))));
    }
    if outcome.candidates.len() != 1 {
        return Err(archive_invalid(format!(
            "The registry's archive for {shown} holds {} packages; a registry version imports as exactly one. Nothing was imported.",
            outcome.candidates.len()
        )));
    }
    let candidate = &outcome.candidates[0];
    let p = candidate.package.as_ref();
    let expanded: usize = entries.iter().map(|e| e.bytes.len()).sum();

    // ------------------------------------------------------------ stage (a fresh transaction)
    let mut ctx = scope(app, req.headers(), None, "run.start").await?;
    if let Some((status, body)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return Ok((status, Entity(body)).into_response());
    }
    ensure_company(&mut ctx.tx, &company).await?;
    lock(
        &mut ctx.tx,
        &company,
        &registry.id,
        &want.package,
        &want.version,
    )
    .await?;
    let intake: String = sqlx::query_scalar(
        "INSERT INTO skill_intakes (tenant_id,company_id,source_kind,publisher_kind,publisher_name,
           source_ref,received_bytes,expanded_bytes,entry_count,ignored_paths,created_by)
         VALUES ($1::text::uuid,$2::text::uuid,'registry','thirdParty',$3,$4,$5,$6,$7,$8,$9::text::uuid)
         RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(&company)
    .bind(&claim.name)
    .bind(&claim.source_ref)
    .bind(bytes.len() as i32)
    .bind(expanded as i32)
    .bind(entries.len() as i32)
    .bind(&outcome.ignored)
    .bind(&ctx.user)
    .fetch_one(&mut *ctx.tx)
    .await?;
    let item: String = sqlx::query_scalar(
        "INSERT INTO skill_intake_items (tenant_id,company_id,intake_id,ordinal,root,disposition,
           issues,skill_key,version,package_digest,file_count,total_bytes,package)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,0,$4,$5,$6::text::jsonb,$7,$8,$9,
                 $10,$11,$12::text::jsonb)
         RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(&company)
    .bind(&intake)
    .bind(&candidate.root)
    .bind(if p.is_some() { "accepted" } else { "rejected" })
    .bind(Value::Array(candidate.issues.clone()).to_string())
    .bind(p.map(|p| p.key().to_owned()))
    .bind(p.map(|p| p.version().to_owned()))
    .bind(p.map(|p| p.digest.clone()))
    .bind(candidate.file_count as i32)
    .bind(candidate.total_bytes as i32)
    .bind(p.map(|p| p.stored().to_string()))
    .fetch_one(&mut *ctx.tx)
    .await?;
    let rep = &listing["reputation"];
    let available = rep["state"] == "available";
    sqlx::query(
        "INSERT INTO skill_registry_provenance (tenant_id,company_id,intake_id,item_id,registry_id,
           registry_origin,package_name,version,publisher_claim,upstream_digest,download_digest,
           download_bytes,package_digest,published_at,reputation_value,reputation_source,
           reputation_observed_at,created_by)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6,$7,$8,$9,$10,$11,
                 $12,$13,$14::text::timestamptz,$15::text::numeric,$16,$17::text::timestamptz,
                 $18::text::uuid)",
    )
    .bind(&ctx.tenant)
    .bind(&company)
    .bind(&intake)
    .bind(&item)
    .bind(&registry.id)
    .bind(registry.origin())
    .bind(&want.package)
    .bind(&want.version)
    .bind(&claim.name)
    .bind(&upstream)
    .bind(&computed)
    .bind(bytes.len() as i32)
    .bind(p.map(|p| p.digest.clone()))
    .bind(listed["publishedAt"].as_str())
    .bind(available.then(|| rep["value"].to_string()))
    .bind(available.then(|| rep["source"].as_str().unwrap_or("").to_owned()))
    .bind(available.then(|| rep["observedAt"].as_str().unwrap_or("").to_owned()))
    .bind(&ctx.user)
    .execute(&mut *ctx.tx)
    .await?;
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
        "skill.registry_imported",
        "SkillRegistryImported",
        json!({"companyId":company,"registryId":registry.id,"package":want.package,
               "version":want.version,"downloadDigest":computed,
               "packageDigest":p.map(|p| p.digest.clone()),"accepted":p.is_some(),
               "receivedBytes":bytes.len(),"expandedBytes":expanded}),
        json!({"companyId":company,"intakeId":intake}),
    )
    .await?;
    let body = registry_intake_json(&mut ctx.tx, &ctx.role, &company, &intake).await?;
    idem.store_status(&mut ctx.tx, StatusCode::CREATED, &body)
        .await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(body)).into_response())
}

/// `GET /v1/companies/{company_id}/skill-registry/intakes/{intake_id}`: the author's or a
/// reviewer's (404 otherwise, as for any intake).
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
        let body = registry_intake_json(&mut ctx.tx, &ctx.role, &company, &intake).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(body).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// For 06b's installation: a registry item installs only while its bytes are still the latest
/// observed for that version in the company (a later import that saw other bytes means the
/// earlier review no longer stands). Items of other intakes pass.
pub(crate) async fn fresh(tx: &mut Tx, item: &str, at: &str) -> Result<(), Problem> {
    let found: Option<(String, String, String, String, String)> = sqlx::query_as(
        "SELECT company_id::text,registry_id,package_name,version,download_digest
           FROM skill_registry_provenance WHERE item_id=$1::text::uuid",
    )
    .bind(item)
    .fetch_optional(&mut **tx)
    .await?;
    let Some((company, registry, package, version, digest)) = found else {
        return Ok(());
    };
    lock(tx, &company, &registry, &package, &version).await?;
    let latest: Option<String> =
        sqlx::query_scalar("SELECT skill_registry_latest_digest($1::text::uuid,$2,$3,$4)")
            .bind(&company)
            .bind(&registry)
            .bind(&package)
            .bind(&version)
            .fetch_one(&mut **tx)
            .await?;
    if latest.as_deref() == Some(digest.as_str()) {
        return Ok(());
    }
    Err(Problem::CodedConflict(
        "skill_upstream_changed",
        format!(
            "The registry has since served other bytes for {package} {version} ({digest} → {}). The bytes you reviewed are no longer what it publishes, so nothing was installed. Import the version again and review the new bytes.",
            latest.as_deref().unwrap_or("unknown")
        ),
        Some(json!([{"path": at, "message": "the registry since served other bytes"}])),
    ))
}
