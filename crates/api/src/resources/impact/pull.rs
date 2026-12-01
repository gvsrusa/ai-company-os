//! Record the contracts visible at a pull request's exact head. Finish all provider reads
//! before opening the write transaction so a slow or unavailable repository cannot hold locks.
use super::{COVERAGE_NOTE, simulation, uncompared_versions, validate_contract};
use crate::resources::{repositories::file, *};
use crate::tenants::{issue, type_name};
use aicos_catalog::impact::Budget;
use axum::{extract::Request, http::StatusCode};
use zeroize::Zeroizing;

const STALE: Problem = Problem::PreconditionFailed(
    "The pull request head changed since you loaded it. Reload and run the check again.",
    None,
);
const INTERFACE_LIMIT: i64 = 25;
const COVERAGE: &str = " Interfaces are checked when their registered source file is in this pull request's repository; a spec that is missing, unreadable or invalid at the head is reported as unknown, never as compatible.";

struct Plan {
    company: String,
    application: String,
    repository: String,
    owner: String,
    name: String,
    head: String,
    token: Option<Zeroizing<String>>,
    interfaces: Vec<Interface>,
}

struct Interface {
    id: String,
    name: String,
    source_path: String,
    protocol: String,
}

fn expected_head(req: &Request) -> Result<&str, Problem> {
    let body = input::object(req)?;
    let field = "expectedHeadSha";
    let value = body.get(field);
    let sha = value.and_then(Value::as_str);
    let mut errors = Vec::new();
    match sha {
        None => errors.push(issue(
            field,
            &format!(
                "Invalid input: expected string, received {}",
                type_name(value)
            ),
        )),
        Some(s) if !repositories::valid_sha(s) => {
            errors.push(issue(field, "must be a 40-character lowercase commit SHA"))
        }
        _ => (),
    }
    input::check_keys(body, &[field], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    sha.ok_or(Problem::Internal)
}

async fn eligible_interfaces(
    tx: &mut Tx,
    application: &str,
    repository: &str,
) -> Result<Vec<Interface>, Problem> {
    let rows = sqlx::query(
        "SELECT id::text,name,source_path,protocol FROM interfaces WHERE application_id=$1::text::uuid
         AND source_repository_id=$2::text::uuid AND source_path IS NOT NULL ORDER BY created_at,id LIMIT $3 FOR SHARE")
        .bind(application).bind(repository).bind(INTERFACE_LIMIT+1)
        .fetch_all(&mut **tx).await?;
    Ok(rows
        .iter()
        .map(|row| {
            Ok::<_, sqlx::Error>(Interface {
                id: row.try_get("id")?,
                name: row.try_get("name")?,
                source_path: row.try_get("source_path")?,
                protocol: row.try_get("protocol")?,
            })
        })
        .collect::<Result<Vec<_>, _>>()?)
}

async fn plan(
    app: &App,
    ctx: &mut TenantScope,
    key: &str,
    expected: &str,
) -> Result<Plan, Problem> {
    let row = sqlx::query("SELECT p.company_id::text, p.head_sha, r.id::text, r.application_id::text,
            r.owner_name,r.repo_name,r.provider,c.credential_ref
        FROM pull_requests p JOIN repositories r ON r.id=p.repository_id
        LEFT JOIN connections c ON c.id=r.connection_id AND c.company_id=r.company_id AND c.provider='github' AND c.status='active'
        WHERE p.id=$1::text::uuid")
        .bind(key).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
    let head: String = row.try_get("head_sha")?;
    if head != expected {
        return Err(STALE);
    }
    let application: String = row.try_get("application_id")?;
    let repository: String = row.try_get("id")?;
    let interfaces = eligible_interfaces(&mut ctx.tx, &application, &repository).await?;
    if interfaces.len() as i64 > INTERFACE_LIMIT {
        return Err(Problem::LifecycleConflict(format!(
            "The application has more than {INTERFACE_LIMIT} interfaces with a source in this repository; an impact check reads at most {INTERFACE_LIMIT}."
        )));
    }
    let company: String = row.try_get("company_id")?;
    let token = if interfaces.is_empty() {
        None
    } else if row.try_get::<&str, _>("provider")? == "local_git" {
        app.local_git_root.as_ref().ok_or(Problem::ResourceConflict("Local git repositories are disabled on this deployment (ALLOW_LOCAL_GIT_REPOSITORIES, LOCAL_GIT_ROOT)."))?;
        None
    } else {
        let reference = row
            .try_get::<Option<&str>, _>("credential_ref")?
            .filter(|s| !s.is_empty())
            .ok_or(Problem::ResourceConflict(
                "The repository has no active connection.",
            ))?;
        secrets::credential(app, ctx, &company, Some(reference), "the API").await?
    };
    Ok(Plan {
        company,
        application,
        repository,
        head,
        owner: row.try_get("owner_name")?,
        name: row.try_get("repo_name")?,
        token,
        interfaces,
    })
}

struct Candidate {
    sha: Option<String>,
    digest: Option<String>,
    contract: Result<Value, &'static str>,
}
impl Candidate {
    fn unavailable(reason: &'static str) -> Self {
        Self {
            sha: None,
            digest: None,
            contract: Err(reason),
        }
    }
    async fn checked(file: file::Blob, protocol: &str) -> Result<Self, Problem> {
        let mut digest = None;
        let contract = match serde_json::from_str::<Value>(&String::from_utf8_lossy(&file.content))
        {
            Err(_) => Err("unparseable"),
            Ok(doc) if !doc.is_object() => Err("invalid"),
            Ok(doc) => {
                digest = Some(aicos_catalog::digest(&doc));
                if validate_contract(protocol, &doc).await?["ok"] == true {
                    Ok(doc)
                } else {
                    Err("invalid")
                }
            }
        };
        Ok(Self {
            sha: Some(file.sha),
            digest,
            contract,
        })
    }
}
async fn read_files(app: &App, plan: &Plan) -> Result<Vec<Candidate>, Problem> {
    let mut files = Vec::with_capacity(plan.interfaces.len());
    for interface in &plan.interfaces {
        let item = match file::read_detailed(
            app,
            &plan.owner,
            &plan.name,
            &interface.source_path,
            &plan.head,
            plan.token.as_ref().map(|t| t.as_str()),
        )
        .await
        {
            Ok(Some(file)) => Candidate::checked(file, &interface.protocol).await?,
            Ok(None) => Candidate::unavailable("missing"),
            Err(file::Error::TooLarge(_)) => Candidate::unavailable("too_large"),
            Err(file::Error::Unreadable(_)) => Candidate::unavailable("unreadable"),
            Err(file::Error::Unavailable(_)) => {
                return Err(Problem::NotReadyDetail(
                    if plan.token.is_some() {
                        "GitHub is unavailable right now. Try again shortly."
                    } else {
                        "The local git repository is unavailable right now. Try again shortly."
                    }
                    .into(),
                ));
            }
        };
        files.push(item);
    }
    Ok(files)
}

async fn compare(
    tx: &mut Tx,
    interface: &str,
    file: Candidate,
    budget: &mut Budget,
    dto: &mut Value,
) -> Result<Option<Vec<Value>>, Problem> {
    dto["blobSha"] = json!(file.sha);
    dto["candidateDigest"] = json!(file.digest);
    let contract = match file.contract {
        Ok(v) => v,
        Err(reason) => {
            dto["reason"] = json!(reason);
            return Ok(None);
        }
    };
    let sim = match simulation(tx, interface, &contract, None, budget).await {
        Ok(v) => v,
        Err(e) if matches!(e.description().1, "validation_failed" | "conflict") => {
            dto["reason"] = json!(if e.description().1 == "conflict" {
                "no_baseline"
            } else {
                "invalid"
            });
            return Ok(None);
        }
        Err(e) => return Err(e),
    };
    let findings = sim["findings"].as_array().ok_or(Problem::Internal)?;
    dto["findings"] = json!(
        findings
            .iter()
            .filter(|f| f["severity"] != "info")
            .take(50)
            .collect::<Vec<_>>()
    );
    dto["findingCount"] = json!(findings.len());
    dto["indirectConsumerCount"] = json!(
        sim["indirectConsumers"]
            .as_array()
            .ok_or(Problem::Internal)?
            .len()
    );
    dto["compatibility"] = sim["worstAcrossVersions"].clone();
    dto["baselineVersionId"] = sim["baselineVersionId"].clone();
    Ok(Some(
        sim["versionComparisons"]
            .as_array()
            .ok_or(Problem::Internal)?
            .clone(),
    ))
}

async fn assess(
    tx: &mut Tx,
    item: &Interface,
    file: Candidate,
    budget: &mut Budget,
) -> Result<(Value, Vec<Value>), Problem> {
    let interface = &item.id;
    let mut dto = json!({"interfaceId":interface,"interfaceName":item.name,"sourcePath":item.source_path,"baselineVersionId":null,"baselineSemanticVersion":null,
        "baselineDigest":null,"candidateDigest":null,"blobSha":null,"findings":[],"findingCount":0,"consumers":[],"indirectConsumerCount":0,
        "compatibility":"unknown","reason":null});
    let compared = compare(tx, interface, file, budget, &mut dto).await?;
    let base: Option<(String,String,String)> = sqlx::query_as("SELECT id::text,semantic_version,contract_digest FROM interface_versions
        WHERE interface_id=$1::text::uuid AND ($2::text IS NULL OR id=$2::text::uuid) ORDER BY published_at DESC,id DESC LIMIT 1")
        .bind(interface).bind(dto["baselineVersionId"].as_str()).fetch_optional(&mut **tx).await?;
    if let Some((id, version, digest)) = base {
        dto["baselineVersionId"] = json!(id);
        dto["baselineSemanticVersion"] = json!(version);
        dto["baselineDigest"] = json!(digest);
    }
    let consumers: String = sqlx::query_scalar(include_str!("pull_consumers.sql"))
        .bind(interface)
        .fetch_one(&mut **tx)
        .await?;
    dto["consumers"] = serde_json::from_str(&consumers).map_err(|_| Problem::Internal)?;
    let mut versions = match compared {
        Some(v) => v,
        None => {
            uncompared_versions(
                tx,
                interface,
                dto["baselineVersionId"].as_str(),
                "not_compared",
            )
            .await?
        }
    };
    for version in &mut versions {
        version["interfaceId"] = json!(interface);
    }
    Ok((dto, versions))
}

pub(super) async fn handler(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    run(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn run(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let key = uuid_param("pullRequestId", key)?;
    let head = expected_head(&req)?;
    let plan = plan(app, &mut ctx, &key, head).await?;
    ctx.tx.commit().await?;
    let files = read_files(app, &plan).await?;
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    // A refresh while the provider was serving content must not create evidence for the new head.
    let current: String =
        sqlx::query_scalar("SELECT head_sha FROM pull_requests WHERE id=$1::text::uuid FOR SHARE")
            .bind(&key)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .ok_or(Problem::Missing)?;
    if current != plan.head {
        return Err(STALE);
    }
    // A source registration can change without a new commit. Hold the current rows through
    // the write so a check never substitutes one registered spec file for another.
    let current_sources =
        eligible_interfaces(&mut ctx.tx, &plan.application, &plan.repository).await?;
    fn binding(i: &Interface) -> (&str, &str) {
        (&i.id, &i.source_path)
    }
    if current_sources
        .iter()
        .map(binding)
        .ne(plan.interfaces.iter().map(binding))
    {
        return Err(Problem::PreconditionFailed(
            "The registered interface sources changed while the check was running. Reload and run the check again.",
            None,
        ));
    }
    let mut results = Vec::with_capacity(files.len());
    let mut versions = Vec::new();
    let mut budget = Budget::default();
    for (interface, file) in plan.interfaces.iter().zip(files) {
        let (dto, rows) = assess(&mut ctx.tx, interface, file, &mut budget).await?;
        results.push(dto);
        versions.extend(rows);
    }
    let compatibility = ["breaking", "unknown", "potentially_breaking", "compatible"]
        .into_iter()
        .find(|&c| results.iter().any(|r| r["compatibility"] == c));
    let unknown = versions.iter().filter(|v| !v["reason"].is_null()).count();
    let status = if results.is_empty() {
        "no_interfaces"
    } else if unknown > 0 || results.iter().any(|r| !r["reason"].is_null()) {
        "partial"
    } else {
        "complete"
    };
    let environments: Vec<_> = ["development", "staging", "production"]
        .into_iter()
        .filter(|&env| {
            versions.iter().any(|v| {
                v["compatibility"] != "compatible"
                    && v["consumers"]
                        .as_array()
                        .is_some_and(|pins| pins.iter().any(|p| p["environment"] == env))
            })
        })
        .collect();
    let check: String = sqlx::query_scalar(include_str!("pull_insert.sql"))
        .bind(&ctx.tenant)
        .bind(&plan.company)
        .bind(&key)
        .bind(&plan.application)
        .bind(&plan.head)
        .bind(status)
        .bind(compatibility)
        .bind(json!(results).to_string())
        .bind(json!(versions).to_string())
        .bind(environments)
        .bind(format!("{COVERAGE_NOTE}{COVERAGE}"))
        .bind(&ctx.user)
        .fetch_one(&mut *ctx.tx)
        .await?;
    change::Change { tenant:&ctx.tenant,user:&ctx.user,id,key:&key,kind:"pull_request",version:1 }
        .record(&mut ctx.tx, "pull_request.impact_checked","PullRequestImpactChecked",
            json!({"checkId":check,"headSha":plan.head,"status":status,"compatibility":compatibility,"interfaces":results.len(),
                   "versionsCompared":versions.len()-unknown,"versionsUnknown":unknown}),
            json!({"pullRequestId":key,"checkId":check,"compatibility":compatibility})).await?;
    let view = contract_evidence::check_view(&mut ctx.tx, &key, &check).await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(view)).into_response())
}
