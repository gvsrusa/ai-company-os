//! Lease due GitHub status reads and refresh them as the tenant service principal.
use super::*;

#[derive(Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Pass {
    pub claimed: usize,
    finished: usize,
    pending: usize,
    already_finished: usize,
    failed: usize,
    skipped: usize,
}

struct Claim {
    tenant: String,
    deployment: String,
    token: String,
    prompted: bool,
}
struct Outcome {
    result: &'static str,
    detail: String,
}

impl Claim {
    async fn scope(&self, app: &App) -> Result<TenantScope, Problem> {
        service_scope(app.db.begin().await?, self.tenant.clone()).await
    }

    async fn read(&self, app: &App) -> Result<Option<Outcome>, Problem> {
        let mut ctx = self.scope(app).await?;
        let ours: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM deployment_status_reads
            WHERE deployment_id=$1::text::uuid AND claim_token=$2::text::uuid)",
        )
        .bind(&self.deployment)
        .bind(&self.token)
        .fetch_one(&mut *ctx.tx)
        .await?;
        ctx.tx.commit().await?;
        if !ours {
            return Ok(None);
        }
        let id = RequestId(uuid::Uuid::new_v4().to_string());
        let current = match refresh::refresh(
            app,
            &id,
            refresh::Reader::Service(&self.tenant),
            &self.deployment,
        )
        .await
        {
            Ok(current) => current,
            Err(error) => {
                let mut ctx = self.scope(app).await?;
                let current: Option<String> =
                    sqlx::query_scalar("SELECT status FROM deployments WHERE id=$1::text::uuid")
                        .bind(&self.deployment)
                        .fetch_optional(&mut *ctx.tx)
                        .await?;
                ctx.tx.commit().await?;
                if let Some(status) = current.filter(|s| s != "in_progress") {
                    return Ok(Some(Outcome {
                        result: "already_finished",
                        detail: format!("Already {}.", status.replacen('_', " ", 1)),
                    }));
                }
                let detail = if matches!(error, Problem::Internal) {
                    "The status read failed unexpectedly."
                } else {
                    error.description().2
                };
                return Ok(Some(Outcome {
                    result: "failed",
                    detail: workflow_runs::clip(detail, 1000),
                }));
            }
        };
        let status = current["status"].as_str().ok_or(Problem::Internal)?;
        let detail = current["statusDetail"].as_str();
        let outcome = if matches!(status, "succeeded" | "failed") {
            Outcome {
                result: "finished",
                detail: detail
                    .map(str::to_owned)
                    .unwrap_or_else(|| format!("GitHub reports {status}.")),
            }
        } else {
            Outcome {
                result: "in_progress",
                detail: detail
                    .filter(|s| s.starts_with("GitHub reports "))
                    .unwrap_or("GitHub lists no status for this deployment yet.")
                    .into(),
            }
        };
        Ok(Some(outcome))
    }

    async fn release(&self, app: &App, outcome: Outcome) -> Result<(), Problem> {
        let mut ctx = self.scope(app).await?;
        sqlx::query(include_str!("deployment_status_release.sql"))
            .bind(&self.deployment)
            .bind(&self.token)
            .bind(if self.prompted { "webhook" } else { "catch_up" })
            .bind(outcome.result)
            .bind(outcome.detail)
            .execute(&mut *ctx.tx)
            .await?;
        ctx.tx.commit().await?;
        Ok(())
    }
}

pub(crate) async fn pass(app: &App) -> Result<Pass, Problem> {
    let mut pass = Pass::default();
    if !aicos_authz::can("service", "integration.reconcile") {
        return Ok(pass);
    }
    let rows = sqlx::query(
        "SELECT tenant_id::text,deployment_id::text,claim_token::text,prompted
        FROM auth.claim_deployment_status_reads(20,120,604800)",
    )
    .fetch_all(&app.db)
    .await?;
    pass.claimed = rows.len();
    for row in rows {
        let claim = Claim {
            tenant: row.try_get("tenant_id")?,
            deployment: row.try_get("deployment_id")?,
            token: row.try_get("claim_token")?,
            prompted: row.try_get("prompted")?,
        };
        let outcome = match claim.read(app).await {
            Ok(Some(outcome)) => outcome,
            Ok(None) => {
                pass.skipped += 1;
                continue;
            }
            Err(error) => {
                eprintln!(
                    "deployment {} status read failed: {}",
                    claim.deployment,
                    error.description().1
                );
                Outcome {
                    result: "failed",
                    detail: "The status read failed unexpectedly.".into(),
                }
            }
        };
        match outcome.result {
            "finished" => pass.finished += 1,
            "in_progress" => pass.pending += 1,
            "already_finished" => pass.already_finished += 1,
            _ => pass.failed += 1,
        }
        if let Err(error) = claim.release(app, outcome).await {
            eprintln!(
                "deployment {} status read lease was not released: {}",
                claim.deployment,
                error.description().1
            );
        }
    }
    Ok(pass)
}
