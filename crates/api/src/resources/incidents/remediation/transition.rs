use super::*;
use axum::routing::MethodRouter;
use axum::routing::post;

#[derive(Clone, Copy)]
enum Transition {
    Approve,
    Implement,
    Verify,
    Rollback,
}

pub(in crate::resources::incidents) fn routes() -> Router<App> {
    Router::new()
        .route(
            "/v1/change-records/{change_record_id}/approve",
            handler(Transition::Approve),
        )
        .route(
            "/v1/change-records/{change_record_id}/implement",
            handler(Transition::Implement),
        )
        .route(
            "/v1/change-records/{change_record_id}/verify",
            handler(Transition::Verify),
        )
        .route(
            "/v1/change-records/{change_record_id}/rollback",
            handler(Transition::Rollback),
        )
}

fn handler(action: Transition) -> MethodRouter<App> {
    post(
        move |State(app): State<App>,
              Extension(id): Extension<RequestId>,
              Path(key): Path<String>,
              req: Request| async move {
            apply(action, &app, &id, &key, req)
                .await
                .unwrap_or_else(|e| e.response(&id))
        },
    )
}

enum Command<'a> {
    Approve,
    Implement,
    Verify {
        summary: &'a str,
        artifact: Option<&'a str>,
    },
    Rollback {
        reason: &'a str,
        deployment: Option<&'a str>,
    },
}
impl Transition {
    fn input(self, req: &Request) -> Result<Command<'_>, Problem> {
        match self {
            Self::Approve => Ok(Command::Approve),
            Self::Implement => Ok(Command::Implement),
            Self::Verify => {
                let obj = input::object(req)?;
                let mut errors = Vec::new();
                let summary = input::text(obj.get("summary"), "summary", 1, 2000, &mut errors);
                let artifact = obj
                    .get("artifactUri")
                    .and_then(|v| input::text(Some(v), "artifactUri", 1, 500, &mut errors));
                if artifact.is_some_and(|s| {
                    s.chars()
                        .any(|c| input::js_whitespace(c) || c < ' ' || c == '\u{7f}')
                }) {
                    errors.push(issue(
                        "artifactUri",
                        "must not contain whitespace or control characters",
                    ));
                }
                input::check_keys(obj, &["summary", "artifactUri"], &mut errors);
                if !errors.is_empty() {
                    return Err(input::invalid(errors));
                }
                Ok(Command::Verify {
                    summary: summary.ok_or(Problem::Internal)?,
                    artifact,
                })
            }
            Self::Rollback => {
                let obj = input::object(req)?;
                let mut errors = Vec::new();
                let reason = input::text(obj.get("reason"), "reason", 1, 2000, &mut errors);
                let deployment = optional_uuid(obj, "deploymentId", &mut errors);
                input::check_keys(obj, &["reason", "deploymentId"], &mut errors);
                if !errors.is_empty() {
                    return Err(input::invalid(errors));
                }
                Ok(Command::Rollback {
                    reason: reason.ok_or(Problem::Internal)?,
                    deployment,
                })
            }
        }
    }
    fn target(self) -> &'static str {
        match self {
            Self::Approve => "approved",
            Self::Implement => "implemented",
            Self::Verify => "verified",
            Self::Rollback => "rolled_back",
        }
    }
    fn allows(self, from: &str) -> bool {
        matches!(
            (self, from),
            (Self::Approve, "draft")
                | (Self::Implement, "approved")
                | (Self::Verify, "implemented")
                | (Self::Rollback, "implemented" | "verified")
        )
    }
}

use sqlx::Row;
struct Locked {
    version: i32,
    status: String,
    company: String,
    author: String,
    risk: String,
    plan: String,
}

async fn apply(
    action: Transition,
    app: &App,
    id: &RequestId,
    key: &str,
    req: Request,
) -> Result<Response, Problem> {
    let permission = if matches!(action, Transition::Approve) {
        "approval.decide"
    } else {
        "signal.write"
    };
    let mut ctx = scope(app, req.headers(), None, permission).await?;
    let key = uuid_param("changeRecordId", key)?;
    let expected = write::expected(req.headers())?;
    let command = action.input(&req)?;
    let result=sqlx::query("SELECT version,status,company_id::text AS company,created_by::text AS author,risk,verification_plan AS plan FROM change_records WHERE id=$1::text::uuid FOR UPDATE")
        .bind(&key).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
    let row = Locked {
        version: result.try_get("version")?,
        status: result.try_get("status")?,
        company: result.try_get("company")?,
        author: result.try_get("author")?,
        risk: result.try_get("risk")?,
        plan: result.try_get("plan")?,
    };
    if i64::from(row.version) != expected {
        return Err(STALE);
    }
    if !action.allows(&row.status) {
        return Err(Problem::LifecycleConflict(format!(
            "A {} change record cannot become {}.",
            row.status,
            action.target()
        )));
    }
    let change = command.execute(&mut ctx, &key, &row).await?;
    let dto = record(&mut ctx, id, &key, change.0, change.1).await?;
    ctx.tx.commit().await?;
    Ok(write::versioned(dto))
}

fn transition_error(error: sqlx::Error) -> Problem {
    if error
        .as_database_error()
        .is_some_and(|e| e.code().as_deref() == Some("23514"))
    {
        Problem::ResourceConflict("The change record does not allow this transition.")
    } else {
        error.into()
    }
}

impl Command<'_> {
    async fn execute(
        self,
        ctx: &mut TenantScope,
        key: &str,
        row: &Locked,
    ) -> Result<((&'static str, &'static str), Value), Problem> {
        let (sql, names, extra) = match self {
            Self::Approve => {
                if row.risk == "high" {
                    return Err(Problem::ResourceConflict(
                        "A high-risk change needs an approved change.implement request; ask for one in the approval center.",
                    ));
                }
                if row.author == ctx.user {
                    return Err(Problem::ForbiddenDetail(
                        "The author of a change record cannot approve it.",
                    ));
                }
                (
                    "UPDATE change_records SET status='approved', approved_by=$2::text::uuid, approved_at=now() WHERE id=$1::text::uuid",
                    ("change_record.approved", "ChangeRecordApproved"),
                    json!({}),
                )
            }
            Self::Implement => (
                "UPDATE change_records SET status='implemented', implemented_by=$2::text::uuid, implemented_at=now() WHERE id=$1::text::uuid",
                ("change_record.implemented", "ChangeRecordImplemented"),
                json!({}),
            ),
            Self::Verify { summary, artifact } => {
                let evidence = json!({"observed":summary,"verificationPlan":row.plan}).to_string();
                let ev:String=sqlx::query_scalar("INSERT INTO evidence_records(tenant_id,company_id,subject_type,subject_id,evidence_type,origin,artifact_uri,summary,verifier_id) VALUES ($1::text::uuid,$2::text::uuid,'change_record',$3::text::uuid,'verification','platform:change-verification',$4,$5::text::jsonb,$6::text::uuid) RETURNING id::text")
                    .bind(&ctx.tenant).bind(&row.company).bind(key).bind(artifact).bind(evidence).bind(&ctx.user).fetch_one(&mut *ctx.tx).await.map_err(transition_error)?;
                (
                    "UPDATE change_records SET status='verified', verified_by=$2::text::uuid, verified_at=now() WHERE id=$1::text::uuid",
                    ("change_record.verified", "ChangeRecordVerified"),
                    json!({"evidenceId":ev}),
                )
            }
            Self::Rollback { reason, deployment } => {
                if let Some(deployment) = deployment {
                    let previous:Option<bool>=sqlx::query_scalar("SELECT rolls_back_deployment_id IS NOT NULL FROM deployments WHERE id=$1::text::uuid AND company_id=$2::text::uuid")
                        .bind(deployment).bind(&row.company).fetch_optional(&mut *ctx.tx).await?;
                    match previous {
                        None => {
                            return Err(company_reference_error(
                                "deploymentId is not a deployment here.",
                                "deploymentId",
                            ));
                        }
                        Some(false) => {
                            return Err(Problem::ResourceConflict(
                                "The deployment named by a rollback must be a rollback deployment.",
                            ));
                        }
                        Some(true) => {}
                    }
                }
                sqlx::query("UPDATE change_records SET status='rolled_back', rolled_back_by=$2::text::uuid, rolled_back_at=now(), rollback_reason=$3,rollback_deployment_id=$4::text::uuid WHERE id=$1::text::uuid")
                    .bind(key).bind(&ctx.user).bind(reason).bind(deployment).execute(&mut *ctx.tx).await.map_err(transition_error)?;
                return Ok((
                    ("change_record.rolled_back", "ChangeRecordRolledBack"),
                    json!({"deploymentId":deployment}),
                ));
            }
        };
        sqlx::query(sql)
            .bind(key)
            .bind(&ctx.user)
            .execute(&mut *ctx.tx)
            .await
            .map_err(transition_error)?;
        Ok((names, extra))
    }
}
