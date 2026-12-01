//! Protected merge evidence for a pull request or for the exact impact check bound to an approval.
mod snapshot;
use super::*;
use axum::{
    Router,
    extract::Request,
    http::StatusCode,
    routing::{get, post},
};
pub(super) use snapshot::version_rows;

#[derive(Clone, Copy, PartialEq)]
enum View {
    Pull,
    Approval,
    Latest,
}
pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/pull-requests/{pull_request_id}/contract-evidence",
            get(read).layer(Extension(View::Pull)),
        )
        .route(
            "/v1/approval-requests/{request_id}/contract-evidence",
            get(read).layer(Extension(View::Approval)),
        )
        .route(
            "/v1/pull-requests/{pull_request_id}/impact-checks/latest",
            get(read).layer(Extension(View::Latest)),
        )
        .route(
            "/v1/pull-requests/{pull_request_id}/impact-checks/{check_id}/exception",
            post(record_exception),
        )
}
fn parse(raw: &str) -> Result<Value, Problem> {
    serde_json::from_str(raw).map_err(|_| Problem::Internal)
}

struct Pull {
    id: String,
    company: String,
    repository: String,
    head: String,
    required: bool,
}
async fn pull(tx: &mut Tx, id: &str) -> Result<Pull, Problem> {
    let r=sqlx::query("SELECT p.id::text,p.company_id::text,p.repository_id::text,p.head_sha,coalesce(m.require_contract_evidence,false) AS required FROM pull_requests p
            LEFT JOIN repository_merge_policies m ON m.repository_id=p.repository_id WHERE p.id=$1::text::uuid")
        .bind(id).fetch_optional(&mut **tx).await?.ok_or(Problem::Missing)?;
    Ok(Pull {
        id: r.try_get("id")?,
        company: r.try_get("company_id")?,
        repository: r.try_get("repository_id")?,
        head: r.try_get("head_sha")?,
        required: r.try_get("required")?,
    })
}

struct Check {
    dto: Value,
    versions: Option<Vec<Value>>,
    reasons: Vec<&'static str>,
}
impl Check {
    async fn load(
        tx: &mut Tx,
        pr: &Pull,
        key: Option<&str>,
        bound_digest: Option<&str>,
    ) -> Result<Option<Self>, Problem> {
        let raw: Option<String> = sqlx::query_scalar(include_str!("contract_evidence/check.sql"))
            .bind(&pr.id)
            .bind(key)
            .fetch_optional(&mut **tx)
            .await?;
        let Some(raw) = raw else {
            return Ok(None);
        };
        let mut dto = parse(&raw)?;
        let versions = snapshot::version_rows(&dto["versions"])?;
        dto.as_object_mut()
            .ok_or(Problem::Internal)?
            .shift_remove("versions");
        let reasons = snapshot::stale(tx, pr, &dto, versions.as_deref(), bound_digest).await?;
        Ok(Some(Self {
            dto,
            versions,
            reasons,
        }))
    }
    fn clean(&self) -> bool {
        self.dto["status"] == "no_interfaces"
            || (self.dto["status"] == "complete" && self.dto["compatibility"] == "compatible")
    }
    fn latest(mut self) -> Result<Value, Problem> {
        for i in self.dto["interfaces"]
            .as_array_mut()
            .ok_or(Problem::Internal)?
        {
            let versions = self.versions.as_ref().map(|rows| {
                rows.iter()
                    .filter(|v| v["interfaceId"] == i["interfaceId"])
                    .map(|v| {
                        let mut v = v.clone();
                        if let Some(obj) = v.as_object_mut() {
                            obj.shift_remove("interfaceId");
                        }
                        v
                    })
                    .collect::<Vec<_>>()
            });
            i["versions"] = json!(versions);
        }
        self.dto["stale"] = json!(!self.reasons.is_empty());
        self.dto["staleReasons"] = json!(self.reasons);
        Ok(self.dto)
    }
    fn summary(&self) -> Value {
        let mut versions = self.versions.clone();
        if let Some(versions) = versions.as_mut() {
            for v in versions {
                let name = self.dto["interfaces"]
                    .as_array()
                    .and_then(|items| items.iter().find(|i| i["interfaceId"] == v["interfaceId"]))
                    .and_then(|i| i["interfaceName"].as_str())
                    .unwrap_or("");
                v["interfaceName"] = json!(name);
            }
        }
        json!({"id":self.dto["id"],"headSha":self.dto["headSha"],"status":self.dto["status"],
            "compatibility":self.dto["compatibility"],"createdAt":self.dto["createdAt"],"versions":versions})
    }
}
pub(super) async fn check_view(
    tx: &mut Tx,
    pull_id: &str,
    check_id: &str,
) -> Result<Value, Problem> {
    let pr = pull(tx, pull_id).await?;
    Check::load(tx, &pr, Some(check_id), None)
        .await?
        .ok_or(Problem::Missing)?
        .latest()
}

async fn read(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Extension(view): Extension<View>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result=async {
        let approval=view==View::Approval;
        let mut ctx=scope(&app,&headers,None,if approval{"approval.read"}else{"project.read"}).await?;
        let key=uuid_param(if approval{"requestId"}else{"pullRequestId"},&key)?;
        let target=if approval {
            let (action,target):(String,String)=sqlx::query_as("SELECT action,target::text FROM approval_requests WHERE id=$1::text::uuid").bind(&key).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
            if action!="pull_request.merge" {return Err(Problem::ResourceConflict("Only a pull request merge carries contract evidence."));}
            parse(&target)?
        }else{Value::Null};
        let pull_id=if approval{target["pullRequestId"].as_str().ok_or(Problem::Internal)?}else{&key};
        let pr=pull(&mut ctx.tx,pull_id).await?;
        let binding=&target["contractEvidence"];
        let check=if approval && binding.is_null(){None}else{
            let key=if approval {Some(binding["checkId"].as_str().ok_or(Problem::Internal)?)}else{None};
            Check::load(&mut ctx.tx,&pr,key,binding["evidenceDigest"].as_str()).await?
        };
        let body=if view==View::Latest {
            json!({"pullRequestId":pr.id,"headSha":pr.head,"check":check.map(Check::latest).transpose()?})
        }else{
            let mut exception=None;
            if let Some(c)=&check{
                let raw:Option<String>=sqlx::query_scalar(concat!("SELECT ",include_str!("contract_evidence/exception.sql")," FROM contract_evidence_exceptions WHERE check_id=$1::text::uuid")).bind(c.dto["id"].as_str().ok_or(Problem::Internal)?).fetch_optional(&mut *ctx.tx).await?;
                exception=raw.as_deref().map(parse).transpose()?;
            }
            let state=match &check {
                _ if !pr.required=>"not_required",None=>"missing",Some(c) if !c.reasons.is_empty()=>"stale",
                Some(c) if c.clean()=>"clean",Some(_) if exception.is_some()=>"excepted",_=>"exception_required"
            };
            let can=matches!(ctx.role.as_str(),"owner"|"admin") && exception.is_none() && check.as_ref().is_some_and(|c|!c.clean() && c.reasons.is_empty());
            json!({"pullRequestId":pr.id,"repositoryId":pr.repository,"required":pr.required,"state":state,"check":check.as_ref().map(Check::summary),
                "staleReasons":check.as_ref().map(|c|c.reasons.as_slice()).unwrap_or_default(),"exception":exception,"canRecordException":can})
        };
        ctx.tx.commit().await?;
        Ok(Entity(body).into_response())
    }.await;
    result.unwrap_or_else(|p: Problem| p.response(&id))
}

async fn record_exception(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((pr, key)): Path<(String, String)>,
    req: Request,
) -> Response {
    store_exception(&app, &id, pr, key, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}

async fn store_exception(
    app: &App,
    id: &RequestId,
    pr: String,
    key: String,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "policy.manage").await?;
    let pr = uuid_param("pullRequestId", &pr)?;
    let key = uuid_param("checkId", &key)?;
    let body = input::object(&req)?;
    let mut issues = vec![];
    let reason = input::text(body.get("reason"), "reason", 1, 2000, &mut issues);
    input::check_keys(body, &["reason"], &mut issues);
    if !issues.is_empty() {
        return Err(input::invalid(issues));
    }
    let reason = reason.ok_or(Problem::Internal)?;
    if !matches!(ctx.role.as_str(), "owner" | "admin") {
        return Err(Problem::ForbiddenDetail(
            "Only an owner or admin can record a contract exception.",
        ));
    }
    let pr = pull(&mut ctx.tx, &pr).await?;
    let c = Check::load(&mut ctx.tx, &pr, Some(&key), None)
        .await?
        .ok_or(Problem::Missing)?;
    if c.clean() {
        return Err(Problem::ResourceConflict(
            "This impact check is clean; it needs no exception.",
        ));
    }
    if !c.reasons.is_empty() {
        return Err(Problem::ContractEvidenceStale(format!(
            "This impact check no longer describes the pull request ({}). Run the check again and record the exception for the new result.",
            c.reasons.join(", ").replace('_', " ")
        )));
    }
    let raw:Option<String>=sqlx::query_scalar(concat!("INSERT INTO contract_evidence_exceptions(tenant_id,company_id,pull_request_id,check_id,reason,recorded_by)
            VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6::text::uuid) ON CONFLICT (tenant_id,check_id) DO NOTHING RETURNING ",include_str!("contract_evidence/exception.sql")))
            .bind(&ctx.tenant).bind(&pr.company).bind(&pr.id).bind(&key).bind(reason).bind(&ctx.user).fetch_optional(&mut *ctx.tx).await?;
    let exception = parse(&raw.ok_or(Problem::ResourceConflict(
        "An exception is already recorded for this impact check.",
    ))?)?;
    change::Change{tenant:&ctx.tenant,user:&ctx.user,id,key:&pr.id,kind:"pull_request",version:1}.record(&mut ctx.tx,
            "pull_request.contract_exception_recorded","ContractEvidenceExceptionRecorded",json!({"exceptionId":exception["id"],"checkId":key,"headSha":exception["headSha"],"status":c.dto["status"],"compatibility":exception["compatibility"],"reason":reason}),
            json!({"pullRequestId":pr.id,"checkId":key,"exceptionId":exception["id"]})).await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(exception)).into_response())
}

pub(super) async fn verify_approval(tx: &mut Tx, t: &Value) -> Result<(), Problem> {
    let required:bool=sqlx::query_scalar("SELECT require_contract_evidence FROM repository_merge_policies WHERE repository_id=$1::text::uuid")
        .bind(t["repositoryId"].as_str()).fetch_optional(&mut **tx).await?.unwrap_or(false);
    if !required {
        return Ok(());
    }
    let b=t.get("contractEvidence").ok_or_else(||Problem::ApprovalConflict("contract_evidence_required","This repository requires contract evidence for merge, and this request was raised without it. Run an impact check and raise a new request.".into()))?;
    let stale = |reasons: &[&str]| {
        Problem::ContractEvidenceStale(format!(
            "The impact check this merge is bound to no longer describes the pull request ({}). Run the check again and raise a new request.",
            reasons.join(", ").replace('_', " ")
        ))
    };
    let pr = match pull(tx, t["pullRequestId"].as_str().ok_or(Problem::Internal)?).await {
        Err(Problem::Missing) => return Err(stale(&["evidence_changed"])),
        other => other?,
    };
    // Registration edits take an UPDATE lock. Keep the recorded source bindings stable from
    // the verification through the approval decision or provider merge in this transaction.
    sqlx::query(
        "SELECT i.id FROM pull_request_impact_checks c
        CROSS JOIN LATERAL jsonb_array_elements(c.results) result
        JOIN interfaces i ON i.id=(result->>'interfaceId')::uuid
        WHERE c.id=$1::text::uuid AND c.pull_request_id=$2::text::uuid
        ORDER BY i.created_at,i.id FOR SHARE OF i",
    )
    .bind(b["checkId"].as_str())
    .bind(&pr.id)
    .fetch_all(&mut **tx)
    .await?;
    let check = Check::load(tx, &pr, b["checkId"].as_str(), None)
        .await?
        .ok_or_else(|| stale(&["evidence_changed"]))?;
    if b["evidenceDigest"] != snapshot::evidence_digest(&check.dto, check.versions.as_deref())? {
        return Err(stale(&["evidence_changed"]));
    }
    if !check.reasons.is_empty() {
        return Err(stale(&check.reasons));
    }
    if check.clean() {
        return Ok(());
    }
    let exception: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM contract_evidence_exceptions WHERE check_id=$1::text::uuid)",
    )
    .bind(b["checkId"].as_str())
    .fetch_one(&mut **tx)
    .await?;
    if !exception {
        let result = check.dto["compatibility"]
            .as_str()
            .unwrap_or("unknown")
            .replace('_', " ");
        return Err(Problem::ApprovalConflict(
            "contract_evidence_required",
            format!(
                "The impact check this merge is bound to is {result}. An owner or admin must record an exception for that check before this merge."
            ),
        ));
    }
    Ok(())
}

pub(super) async fn binding(tx: &mut Tx, key: &str) -> Result<Option<Value>, Problem> {
    let pr = pull(tx, key).await?;
    if !pr.required {
        return Ok(None);
    }
    let check=Check::load(tx,&pr,None,None).await?.ok_or_else(||Problem::ApprovalConflict("contract_evidence_required","This repository requires contract evidence for merge. Run an impact check of the pull request first.".into()))?;
    if !check.reasons.is_empty() {
        return Err(Problem::ContractEvidenceStale(format!(
            "The latest impact check no longer describes the pull request ({}). Run the check again.",
            check.reasons.join(", ").replace('_', " ")
        )));
    }
    Ok(Some(
        json!({"checkId":check.dto["id"],"evidenceDigest":snapshot::evidence_digest(&check.dto,check.versions.as_deref())?}),
    ))
}
