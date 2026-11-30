use super::*;
use crate::{resources::integration_input::string, tenants::type_name};
use regex::Regex;
use std::{
    sync::LazyLock,
    time::{SystemTime, UNIX_EPOCH},
};

const INVALIDATION_PATTERN: &str = r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:(check|withdrawal|status):[0-9a-z_-]{1,64}$";
static INVALIDATION: LazyLock<Regex> = LazyLock::new(|| Regex::new(INVALIDATION_PATTERN).unwrap());
struct Input<'a> {
    checked: &'a str,
    observed: i64,
    outcome: &'a str,
    ids: Vec<&'a str>,
    urls: Vec<&'a str>,
    corrects: Option<&'a str>,
    addresses: Option<&'a str>,
}
impl<'a> Input<'a> {
    fn parse(req: &'a Request) -> Result<Self, Problem> {
        let obj = input::object(req)?;
        let mut errors = vec![];
        let checked = input::text(obj.get("checked"), "checked", 1, 2000, &mut errors);
        let observed = string("observedAt", obj.get("observedAt"), &mut errors).and_then(|s| {
            let ts = aicos_stop_reports::report_timestamp_millis(s);
            if ts.is_none() {
                errors.push(issue("observedAt", "Invalid ISO datetime"));
            }
            ts
        });
        input::choice(
            "outcome",
            obj.get("outcome"),
            &["verified", "failed"],
            &mut errors,
        );
        let mut ids = vec![];
        let mut urls = vec![];
        for key in ["evidenceIds", "evidenceUrls"] {
            let Some(v) = obj.get(key) else { continue };
            let Some(items) = v.as_array() else {
                errors.push(issue(
                    key,
                    &format!(
                        "Invalid input: expected array, received {}",
                        type_name(Some(v))
                    ),
                ));
                continue;
            };
            for (i, item) in items.iter().enumerate() {
                let field = format!("{key}.{i}");
                if key == "evidenceIds" {
                    if let Some(id) = uuid(&field, Some(item), &mut errors)
                        && !ids.contains(&id)
                    {
                        ids.push(id);
                    }
                } else if let Some(url) = build_input::url_value(&field, Some(item), &mut errors) {
                    urls.push(url);
                }
            }
            if items.len() > 10 {
                errors.push(issue(key, "Too big: expected array to have <=10 items"));
            }
        }
        let corrects = obj
            .get("correctsId")
            .and_then(|v| uuid("correctsId", Some(v), &mut errors));
        let addresses = obj
            .get("addressesStagingInvalidation")
            .and_then(|v| string("addressesStagingInvalidation", Some(v), &mut errors));
        if addresses.is_some_and(|s| !INVALIDATION.is_match(s)) {
            errors.push(issue(
                "addressesStagingInvalidation",
                &format!("Invalid string: must match pattern /{INVALIDATION_PATTERN}/"),
            ));
        }
        input::check_keys(
            obj,
            &[
                "checked",
                "observedAt",
                "outcome",
                "evidenceIds",
                "evidenceUrls",
                "correctsId",
                "addressesStagingInvalidation",
            ],
            &mut errors,
        );
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        Ok(Self {
            checked: checked.ok_or(Problem::Internal)?,
            observed: observed.ok_or(Problem::Internal)?,
            outcome: obj["outcome"].as_str().ok_or(Problem::Internal)?,
            ids,
            urls,
            corrects,
            addresses,
        })
    }
}
pub(in crate::resources::releases) async fn handle(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    create(&app, &id, &key, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}

async fn invalidation(tx: &mut Tx, d: &Value) -> Result<Option<String>, Problem> {
    let (Some(staging), Some(bound)) = (
        d["stagingDeploymentId"].as_str(),
        d["stagingCheckId"].as_str(),
    ) else {
        return Ok(None);
    };
    if d["environment"] != "production" || d["status"] == "requested" {
        return Ok(None);
    }
    let latest = sqlx::query(
        "SELECT check_id::text,problem FROM staging_verified_check($1::text::uuid,true)",
    )
    .bind(staging)
    .fetch_optional(&mut **tx)
    .await?;
    let latest = latest.as_ref();
    let check = latest.and_then(|r| r.get::<Option<&str>, _>("check_id"));
    if latest.is_some_and(|r| r.get::<Option<&str>, _>("problem").is_none()) && check == Some(bound)
    {
        return Ok(None);
    }
    let status: Option<String> =
        sqlx::query_scalar("SELECT status FROM deployments WHERE id=$1::text::uuid")
            .bind(staging)
            .fetch_optional(&mut **tx)
            .await?;
    let Some(status) = status else {
        return Ok(None);
    };
    if status != "succeeded" {
        return Ok(Some(format!("{staging}:status:{status}")));
    }
    if let Some(c) = check.filter(|c| *c != bound) {
        return Ok(Some(format!("{staging}:check:{c}")));
    }
    let link:Option<String>=sqlx::query_scalar("SELECT w.link_id::text FROM deployment_verification_evidence ev JOIN evidence_records r ON r.id=ev.evidence_id
        JOIN deployment_verification_links l ON l.change_record_id=r.subject_id JOIN deployment_verification_link_withdrawals w ON w.link_id=l.id
        WHERE ev.verification_id=$1::text::uuid AND l.deployment_id=$2::text::uuid AND r.subject_type='change_record' ORDER BY w.created_at DESC,w.link_id DESC LIMIT 1")
        .bind(bound).bind(staging).fetch_optional(&mut **tx).await?;
    Ok(Some(match link {
        Some(l) => format!("{staging}:withdrawal:{l}"),
        None => format!("{staging}:check:{}", check.unwrap_or(bound)),
    }))
}

const WITHDRAWN: &str =
    "The evidence’s change record was linked to this deployment, but that link was withdrawn.";
async fn evidence(tx: &mut Tx, d: &Value, ids: &[&str]) -> Result<(), Problem> {
    if ids.is_empty() {
        return Ok(());
    }
    let rows = sqlx::query(include_str!("evidence.sql"))
        .bind(d["id"].as_str())
        .bind(ids)
        .fetch_all(&mut **tx)
        .await?;
    for (i, id) in ids.iter().enumerate() {
        let path = format!("evidenceIds.{i}");
        let r = rows
            .iter()
            .find(|r| {
                r.get::<&str, _>("id") == *id && d["companyId"] == r.get::<&str, _>("company_id")
            })
            .ok_or_else(|| {
                invalid(
                    "The evidence record is not evidence of this company.",
                    &path,
                )
            })?;
        if r.try_get::<&str, _>("subject_type")? != "change_record" {
            return Err(outside(
                "Only evidence of a change record linked to this deployment can be cited.",
                &path,
            ));
        }
        if r.try_get::<bool, _>("linked")? {
            continue;
        }
        if r.try_get::<bool, _>("withdrawn")? {
            return Err(outside(WITHDRAWN, &path));
        }
        if r.try_get::<bool, _>("has_change")?
            && let Some(p) = scope_problem(
                d,
                r.try_get("application_id")?,
                r.try_get("environment")?,
                "The evidence’s change record",
            )
        {
            return Err(outside(p, &path));
        }
        if let Some(other) = r.try_get::<Option<&str>, _>("other_app")? {
            if d["applicationId"] != other {
                return Err(outside(
                    "The evidence is linked to another application’s deployment.",
                    &path,
                ));
            }
            let env: &str = r.try_get("other_environment")?;
            if d["environment"] != env {
                return Err(outside(
                    format!(
                        "The evidence’s change record is linked to a {env} deployment, not this {} one.",
                        d["environment"].as_str().unwrap_or_default()
                    ),
                    &path,
                ));
            }
        }
        return Err(outside(
            "The evidence’s change record is not linked to this deployment; link it first.",
            &path,
        ));
    }
    Ok(())
}

fn constraint(e: sqlx::Error) -> Problem {
    match e.as_database_error() {
        Some(db) if db.is_unique_violation() => {
            Problem::ResourceConflict("That check was already corrected.")
        }
        Some(db)
            if db.is_check_violation() && db.message().contains("withdrawn verification link") =>
        {
            outside(WITHDRAWN, "evidenceIds")
        }
        Some(db) if db.is_check_violation() => {
            Problem::ResourceConflict("The deployment does not allow this check.")
        }
        _ => e.into(),
    }
}

async fn create(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "signal.write").await?;
    let key = uuid_param("deploymentId", key)?;
    let input = Input::parse(&req)?;
    let d = deploy::detail(&mut ctx.tx, &key).await?;
    let status = d["status"].as_str().ok_or(Problem::Internal)?;
    if !matches!(status, "succeeded" | "rolled_back") || d["finishedAt"].is_null() {
        return Err(Problem::LifecycleConflict(format!(
            "A {status} deployment did not go live; only a deployment that went live is verified."
        )));
    }
    let finished = d["finishedAt"].as_str().ok_or(Problem::Internal)?;
    if input.observed
        < aicos_stop_reports::report_timestamp_millis(finished).ok_or(Problem::Internal)?
    {
        return Err(invalid(
            &format!(
                "A post-release check is observed after the deployment finished ({finished})."
            ),
            "observedAt",
        ));
    }
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| Problem::Internal)?
        .as_millis() as i64;
    if input.observed > now + 300_000 {
        return Err(invalid("observedAt is in the future.", "observedAt"));
    }
    if let Some(prior) = input.corrects {
        let corrected:Option<bool>=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM deployment_verifications c WHERE c.corrects_id=v.id)
            FROM deployment_verifications v WHERE v.id=$1::text::uuid AND v.deployment_id=$2::text::uuid")
            .bind(prior).bind(&key).fetch_optional(&mut *ctx.tx).await?;
        match corrected {
            None => {
                return Err(invalid(
                    "correctsId is not a check of this deployment.",
                    "correctsId",
                ));
            }
            Some(true) => {
                return Err(Problem::ResourceConflict(
                    "That check was already corrected.",
                ));
            }
            _ => {}
        }
    }
    if let Some(addresses) = input.addresses {
        let current=invalidation(&mut ctx.tx,&d).await?.ok_or_else(||invalid("The staging evidence of this deployment holds (or it has none); there is no invalidation to address.","addressesStagingInvalidation"))?;
        if current != addresses {
            return Err(Problem::ResourceConflict(
                "The staging evidence changed again: this check would address an invalidation that is no longer the current one. Reload and review the current one.",
            ));
        }
    }
    evidence(&mut ctx.tx, &d, &input.ids).await?;
    let check:String=sqlx::query_scalar("INSERT INTO deployment_verifications(tenant_id,company_id,deployment_id,checked,observed_at,outcome,evidence_urls,corrects_id,addresses_staging_invalidation,recorded_by)
        VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,to_timestamp($5::bigint/1000.0),$6,$7,$8::text::uuid,$9,$10::text::uuid) RETURNING id::text")
        .bind(&ctx.tenant).bind(d["companyId"].as_str()).bind(&key).bind(input.checked).bind(input.observed).bind(input.outcome).bind(&input.urls).bind(input.corrects).bind(input.addresses)
        .bind(&ctx.user).fetch_one(&mut *ctx.tx).await.map_err(constraint)?;
    if !input.ids.is_empty() {
        sqlx::query("INSERT INTO deployment_verification_evidence(tenant_id,company_id,verification_id,evidence_id)
        SELECT $1::text::uuid,$2::text::uuid,$3::text::uuid,id::uuid FROM unnest($4::text[]) id")
        .bind(&ctx.tenant).bind(d["companyId"].as_str()).bind(&check).bind(&input.ids).execute(&mut *ctx.tx).await.map_err(constraint)?;
    }
    let result=record(&mut ctx,id,&d,"deployment.verification_recorded","DeploymentVerificationRecorded",
        json!({"checkId":check,"outcome":input.outcome,"correctsId":input.corrects,"evidenceIds":input.ids,"addressesStagingInvalidation":input.addresses})).await?;
    ctx.tx.commit().await?;
    Ok(result)
}
