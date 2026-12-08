//! The turn's backend: fetch and acknowledge interjections, authenticated by the run's signed
//! envelope. The run, its turn and its tenant come from the envelope, never from the body.
use super::*;
use crate::resources::team_assignments::run_envelope;

async fn run_scope(
    app: &App,
    headers: &HeaderMap,
    run: &str,
) -> Result<(crate::resources::TenantScope, String), Problem> {
    let (tenant, run) = run_envelope(app, headers, run)?;
    let ctx = crate::resources::service_scope(app.db.begin().await?, tenant).await?;
    Ok((ctx, run))
}

/// `GET /v1/agent-runs/{run_id}/interjections` (the run's envelope): the interjections submitted
/// to this run's turn and not yet settled. Fetching declares the `interjection.v1` protocol for
/// the turn, so people are offered interjection from then on, and marks each returned one as
/// taken: it can no longer return to its sender's queue. A run with no turn gets an empty list;
/// a turn that ended gets none.
pub(super) async fn fetch(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(run): Path<String>,
    headers: HeaderMap,
) -> Response {
    async {
        let (mut ctx, run) = run_scope(&app, &headers, &run).await?;
        let rows: Vec<String> = sqlx::query_scalar(concat!(
            "SELECT json_build_object('id',f.id,'sessionId',f.session_id,'turnId',f.turn_id,
                'clientSendId',f.client_send_id,'body',f.body,'payloadDigest',f.payload_digest,
                'submittedAt',",
            iso!("f.submitted_at"),
            ")::text
               FROM public.cowork_session_interjections_fetch($1::text::uuid,$2::text::uuid) f
              ORDER BY f.submitted_at, f.id"
        ))
        .bind(&ctx.tenant)
        .bind(&run)
        .fetch_all(&mut *ctx.tx)
        .await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(
            Entity(json!({
                "runId": run,
                "protocol": PROTOCOL,
                "items": rows.iter().map(|r| parse(r)).collect::<Result<Vec<_>, _>>()?,
            }))
            .into_response(),
        )
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// `POST /v1/agent-runs/{run_id}/interjections/{interjection_id}/acknowledgement` (the run's
/// envelope): `{payloadDigest, outcome, reason?}`. `delivered` acknowledges a fetched
/// interjection of this run's turn (a repeat returns the same acknowledgement ID; after the turn
/// ended it settles an `outcome_unknown` one); `rejected` returns it to its sender as failed.
/// Another run's interjection is not found; a different payload digest, one never fetched or one
/// already settled otherwise is refused (409).
pub(super) async fn acknowledge(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((run, interjection)): Path<(String, String)>,
    req: Request,
) -> Response {
    ack(&app, &run, &interjection, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

pub(super) const REASON_MAX: usize = 500;

async fn ack(app: &App, run: &str, interjection: &str, req: Request) -> Result<Response, Problem> {
    let (mut ctx, run) = run_scope(app, req.headers(), run).await?;
    let iid = uuid_param("interjectionId", interjection)?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let digest = digest_field(obj, "payloadDigest", &mut errors);
    let before = errors.len();
    input::choice(
        "outcome",
        obj.get("outcome"),
        &["delivered", "rejected"],
        &mut errors,
    );
    let outcome = (errors.len() == before)
        .then(|| obj.get("outcome").and_then(Value::as_str))
        .flatten();
    let reason = match obj.get("reason") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if s.chars().count() <= REASON_MAX => Some(s.clone()),
        other => {
            errors.push(issue(
                "reason",
                &format!(
                    "Invalid input: expected a string of at most {REASON_MAX} characters, received {}",
                    type_name(other)
                ),
            ));
            None
        }
    };
    if outcome == Some("delivered") && reason.is_some() {
        errors.push(issue("reason", "Only a refusal carries a reason"));
    }
    input::check_keys(obj, &["payloadDigest", "outcome", "reason"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let (Some(digest), Some(outcome)) = (digest, outcome) else {
        return Err(Problem::Internal);
    };
    let (code, state, ack_id, ack_at): (String, Option<String>, Option<String>, Option<String>) =
        sqlx::query_as(concat!(
            "SELECT a.code,a.state,a.acknowledgement_id::text,",
            iso!("a.acknowledged_at"),
            " FROM public.cowork_session_interjection_acknowledge(
                      $1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6) a"
        ))
        .bind(&ctx.tenant)
        .bind(&run)
        .bind(&iid)
        .bind(&digest)
        .bind(outcome)
        .bind(reason.as_deref())
        .fetch_one(&mut *ctx.tx)
        .await?;
    let refused = |code: &'static str, detail: &str| {
        Problem::Refused(StatusCode::CONFLICT, code, detail.to_owned())
    };
    match code.as_str() {
        "ok" => {}
        "missing" => return Err(Problem::Missing),
        "digest" => {
            return Err(refused(
                "session_interjection_digest_mismatch",
                "The payload digest is not the one this interjection was sent with. Nothing changed.",
            ));
        }
        "unfetched" => {
            return Err(refused(
                "session_interjection_unfetched",
                "This interjection was not fetched by this run. Fetch it before acknowledging it. Nothing changed.",
            ));
        }
        _ => {
            return Err(refused(
                "session_interjection_decided",
                "This interjection is already settled otherwise. Nothing changed.",
            ));
        }
    }
    ctx.tx.commit().await?;
    Ok(Entity(json!({
        "id": iid,
        "runId": run,
        "state": state,
        "acknowledgementId": ack_id,
        "acknowledgedAt": ack_at,
    }))
    .into_response())
}
