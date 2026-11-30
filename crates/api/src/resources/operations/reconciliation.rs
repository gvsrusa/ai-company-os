mod evidence;
mod settlement;
use super::*;
use crate::resources::{
    TenantScope, Tx, integration_input, readiness::routes::endpoint_alias, secrets,
};
use axum::http::StatusCode;
use evidence::{Evidence, Receipt};
use sqlx::postgres::PgRow;

pub(super) async fn preview(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((project, hold)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    handle(&app, &id, &project, &hold, headers, None)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
pub(super) async fn settle(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((project, hold)): Path<(String, String)>,
    req: Request,
) -> Response {
    handle(&app, &id, &project, &hold, req.headers().clone(), Some(req))
        .await
        .unwrap_or_else(|e| e.response(&id))
}

fn confirmed(req: &Request) -> Result<String, Problem> {
    let obj = input::object(req)?;
    let mut errors = vec![];
    let rid = integration_input::string(
        "providerResponseId",
        obj.get("providerResponseId"),
        &mut errors,
    );
    if rid.is_some_and(|s| !aicos_models::receipt::valid_id(s)) {
        errors.push(issue(
            "providerResponseId",
            "Invalid string: must match pattern /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/",
        ));
    }
    input::check_keys(obj, &["providerResponseId"], &mut errors);
    if errors.is_empty() {
        Ok(rid.ok_or(Problem::Internal)?.into())
    } else {
        Err(input::invalid(errors))
    }
}

fn conflict(code: &'static str, detail: impl Into<String>) -> Problem {
    Problem::CodedConflict(code, detail.into(), None)
}

async fn handle(
    app: &App,
    id: &RequestId,
    project: &str,
    hold: &str,
    headers: HeaderMap,
    req: Option<Request>,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, &headers, None, "policy.manage").await?;
    let project = uuid_param("projectId", project)?;
    let hold = uuid_param("reservationId", hold)?;
    let confirmed = req.as_ref().map(confirmed).transpose()?;
    let row = sqlx::query(include_str!("reconciliation.sql"))
        .bind(&project)
        .bind(&hold)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
    let mut view = parse(row.try_get("preview")?)?;
    let route = view["route"].as_str().ok_or(Problem::Internal)?;
    if endpoint_alias(route).is_none() {
        view["endpoint"] = Value::Null;
    }
    if let Some(confirmed) = &confirmed {
        if let Some(prior) = settlement::record(&mut ctx.tx, &hold, "already_reconciled").await? {
            if prior["providerResponseId"] != *confirmed {
                return Err(conflict(
                    "spend_reconciliation_conflict",
                    format!(
                        "This hold was already settled from provider response {}.",
                        prior["providerResponseId"]
                            .as_str()
                            .ok_or(Problem::Internal)?
                    ),
                ));
            }
            ctx.tx.commit().await?;
            return Ok(Entity(prior).into_response());
        }
        if view["providerResponseId"]
            .as_str()
            .is_some_and(|s| s != confirmed)
        {
            return Err(conflict(
                "spend_reconciliation_conflict",
                "The confirmed provider response id is not the one recorded for this call. Reload and review the record again.",
            ));
        }
    }
    let request = evidence::prepare(app, &mut ctx, &row, &view).await?;
    ctx.tx.commit().await?;
    let evidence = match request {
        Ok(request) => request.lookup(app).await,
        Err(reason) => Evidence::Unmatched(reason),
    };
    let receipt = match evidence {
        Evidence::Found(receipt) => receipt,
        Evidence::Unmatched(reason) => {
            if confirmed.is_some() {
                return Err(conflict(
                    if reason.code == "not_ambiguous" {
                        "conflict"
                    } else {
                        "spend_reconciliation_unmatched"
                    },
                    reason.message,
                ));
            }
            view["unmatched"] = json!({"code":reason.code,"message":reason.message});
            return Ok(Entity(view).into_response());
        }
    };
    if confirmed.is_some() {
        let change = Change {
            tenant: &ctx.tenant,
            user: &ctx.user,
            id,
            key: &project,
            kind: "project",
            version: 1,
        };
        let body = settlement::settle(app, change, &row, &hold, &receipt).await?;
        return Ok((StatusCode::OK, Entity(body)).into_response());
    }
    receipt.preview(&row, &mut view)?;
    Ok(Entity(view).into_response())
}
