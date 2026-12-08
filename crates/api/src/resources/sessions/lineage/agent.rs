//! Sponsored agent-created conversations: a turn's sponsor grants its run a bounded allowance;
//! the run, authenticated by its signed envelope, creates empty conversations under it.
use super::*;
use crate::resources::team_assignments::run_envelope;

pub(super) const MAX_SESSIONS: i64 = 5;
pub(super) const TTL_HOURS: i64 = 24;

static ALLOWANCE_JSON: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
    format!(
        "json_build_object('id',a.id,'sessionId',a.session_id,'turnId',a.turn_id,'runId',a.run_id,
           'agentId',a.agent_id,'sponsorId',a.sponsor_id,'mandateId',a.mandate_id,
           'maxSessions',a.max_sessions,'used',a.used,
           'state',CASE WHEN a.revoked_at IS NOT NULL THEN 'revoked'
                        WHEN a.used >= a.max_sessions THEN 'exhausted'
                        WHEN a.expires_at <= now() THEN 'expired' ELSE 'active' END,
           'expiresAt',{},'revokedAt',{},'createdAt',{})::text",
        iso!("a.expires_at"),
        iso!("a.revoked_at"),
        iso!("a.created_at"),
    )
});

static ALLOWANCE_ONE: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
    format!(
        "SELECT {} FROM cowork_session_creation_allowances a WHERE a.turn_id=$1::text::uuid",
        *ALLOWANCE_JSON
    )
});

async fn allowance_view(tx: &mut Tx, turn: &str) -> Result<Value, Problem> {
    let raw: Option<String> = sqlx::query_scalar(ALLOWANCE_ONE.as_str())
        .bind(turn)
        .fetch_optional(&mut **tx)
        .await?;
    Ok(json!({"turnId": turn, "allowance": raw.as_deref().map(parse).transpose()?}))
}

/// The visible turn of this session: `(run, agent, actor, state, project, company)`.
async fn turn_of(
    tx: &mut Tx,
    sid: &str,
    turn: &str,
) -> Result<(String, String, String, String, String, String), Problem> {
    sqlx::query_as(
        "SELECT run_id::text,agent_id::text,actor_id::text,state,project_id::text,company_id::text
           FROM cowork_session_turns WHERE session_id=$1::text::uuid AND id=$2::text::uuid",
    )
    .bind(sid)
    .bind(turn)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(Problem::Missing)
}

/// `GET /v1/cowork-sessions/{session_id}/turns/{turn_id}/session-allowance` (project.read): the
/// allowance this turn's run holds to create conversations, if any.
pub(super) async fn allowance(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((session, turn)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let sid = uuid_param("sessionId", &session)?;
        let tid = uuid_param("turnId", &turn)?;
        must_see(&mut ctx.tx, &ctx.tenant, &sid).await?;
        turn_of(&mut ctx.tx, &sid, &tid).await?;
        let body = allowance_view(&mut ctx.tx, &tid).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(body).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// `POST /v1/cowork-sessions/{session_id}/turns/{turn_id}/session-allowance` (task.write):
/// `{maxSessions, expiresAt}`. Only the person who authorized the turn (the sponsor) grants its
/// run an allowance to create up to `maxSessions` (1–5) conversations before `expiresAt` (at most
/// 24 hours ahead), while the turn has not ended. A repeat with the same terms returns it (200);
/// other terms are refused (409): revoke it first.
pub(super) async fn grant(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((session, turn)): Path<(String, String)>,
    req: Request,
) -> Response {
    grant_inner(&app, &session, &turn, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

/// `maxSessions` and `expiresAt` of a grant, as sent.
fn terms(
    obj: &Map<String, Value>,
    now: chrono::DateTime<chrono::Utc>,
    errors: &mut Vec<Value>,
) -> Option<(i64, chrono::DateTime<chrono::Utc>)> {
    let max = match obj.get("maxSessions").and_then(Value::as_i64) {
        Some(n) if (1..=MAX_SESSIONS).contains(&n) => Some(n),
        _ => {
            errors.push(issue(
                "maxSessions",
                &format!("Expected a whole number from 1 to {MAX_SESSIONS}"),
            ));
            None
        }
    };
    let expires = match obj.get("expiresAt").and_then(Value::as_str) {
        Some(s) => match chrono::DateTime::parse_from_rfc3339(s) {
            Ok(t) => {
                let t = t.with_timezone(&chrono::Utc);
                if t <= now || t > now + chrono::Duration::hours(TTL_HOURS) {
                    errors.push(issue(
                        "expiresAt",
                        &format!("An allowance ends in the future, within {TTL_HOURS} hours"),
                    ));
                    None
                } else {
                    Some(t)
                }
            }
            Err(_) => {
                errors.push(issue("expiresAt", "Invalid ISO datetime"));
                None
            }
        },
        None => {
            errors.push(issue(
                "expiresAt",
                &format!(
                    "Invalid input: expected string, received {}",
                    type_name(obj.get("expiresAt"))
                ),
            ));
            None
        }
    };
    input::check_keys(obj, &["maxSessions", "expiresAt"], errors);
    Some((max?, expires?))
}

async fn grant_inner(
    app: &App,
    session: &str,
    turn: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let sid = uuid_param("sessionId", session)?;
    let tid = uuid_param("turnId", turn)?;
    let obj = input::object(&req)?;
    let now: chrono::DateTime<chrono::Utc> = sqlx::query_scalar("SELECT now()")
        .fetch_one(&mut *ctx.tx)
        .await?;
    let mut errors = Vec::new();
    let t = terms(obj, now, &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let (max, expires) = t.ok_or(Problem::Internal)?;
    must_see(&mut ctx.tx, &ctx.tenant, &sid).await?;
    let (run, agent, actor, state, project, company) = turn_of(&mut ctx.tx, &sid, &tid).await?;
    if actor != ctx.user {
        return Err(refused(
            StatusCode::FORBIDDEN,
            "session_allowance_sponsor_required",
            "Only the person who started this run can let it create conversations. Nothing changed.",
        ));
    }
    let existing: Option<(i16, chrono::DateTime<chrono::Utc>)> = sqlx::query_as(
        "SELECT max_sessions,expires_at FROM cowork_session_creation_allowances
          WHERE turn_id=$1::text::uuid",
    )
    .bind(&tid)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    if let Some((m, e)) = existing {
        if i64::from(m) == max && e.timestamp_millis() == expires.timestamp_millis() {
            let body = allowance_view(&mut ctx.tx, &tid).await?;
            ctx.tx.commit().await?;
            return Ok(Entity(body).into_response());
        }
        return Err(refused(
            StatusCode::CONFLICT,
            "session_allowance_exists",
            "This run already holds an allowance with other terms. Nothing changed: revoke it to grant another.",
        ));
    }
    if matches!(state.as_str(), "completed" | "failed" | "cancelled") {
        return Err(refused(
            StatusCode::CONFLICT,
            "session_allowance_turn_ended",
            "This run has ended; it can no longer create conversations. Nothing changed.",
        ));
    }
    let mandate: Option<String> =
        sqlx::query_scalar("SELECT mandate_id::text FROM agent_runs WHERE id=$1::text::uuid")
            .bind(&run)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .flatten();
    sqlx::query(
        "INSERT INTO cowork_session_creation_allowances
           (tenant_id,company_id,project_id,session_id,turn_id,run_id,agent_id,sponsor_id,mandate_id,
            max_sessions,expires_at)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,
                 $6::text::uuid,$7::text::uuid,$8::text::uuid,$9::text::uuid,$10,$11)",
    )
    .bind(&ctx.tenant)
    .bind(&company)
    .bind(&project)
    .bind(&sid)
    .bind(&tid)
    .bind(&run)
    .bind(&agent)
    .bind(&ctx.user)
    .bind(mandate)
    .bind(max as i16)
    .bind(expires)
    .execute(&mut *ctx.tx)
    .await?;
    let body = allowance_view(&mut ctx.tx, &tid).await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(body)).into_response())
}

/// `DELETE /v1/cowork-sessions/{session_id}/turns/{turn_id}/session-allowance` (task.write): the
/// sponsor revokes the allowance at once; conversations already created stay. Repeatable.
pub(super) async fn revoke(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((session, turn)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "task.write").await?;
        let sid = uuid_param("sessionId", &session)?;
        let tid = uuid_param("turnId", &turn)?;
        must_see(&mut ctx.tx, &ctx.tenant, &sid).await?;
        turn_of(&mut ctx.tx, &sid, &tid).await?;
        let sponsor: Option<String> = sqlx::query_scalar(
            "SELECT sponsor_id::text FROM cowork_session_creation_allowances WHERE turn_id=$1::text::uuid",
        )
        .bind(&tid)
        .fetch_optional(&mut *ctx.tx)
        .await?;
        match sponsor {
            None => return Err(Problem::Missing),
            Some(s) if s != ctx.user => {
                return Err(refused(
                    StatusCode::FORBIDDEN,
                    "session_allowance_sponsor_required",
                    "Only the person who granted this allowance can revoke it. Nothing changed.",
                ));
            }
            Some(_) => {}
        }
        sqlx::query(
            "UPDATE cowork_session_creation_allowances SET revoked_at=now()
              WHERE turn_id=$1::text::uuid AND revoked_at IS NULL",
        )
        .bind(&tid)
        .execute(&mut *ctx.tx)
        .await?;
        let body = allowance_view(&mut ctx.tx, &tid).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(body).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// `POST /v1/agent-runs/{run_id}/cowork-sessions` (the run's signed envelope):
/// `{clientRequestId, title}`. The run creates one empty conversation under its allowance. The
/// tenant, run, employee, sponsor, mandate, project and authority all come from the run; the body
/// names nothing else. The conversation is owned by the sponsor, consumes one slot and starts no
/// run. A retry with the same client request ID returns it (200); another title under it is
/// refused (422).
pub(super) async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(run): Path<String>,
    req: Request,
) -> Response {
    agent_create(&app, &run, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

/// A database refusal from `run_effect_fence()` as a stable code.
fn fenced(e: sqlx::Error) -> Problem {
    match e.as_database_error() {
        Some(d) => refused(
            StatusCode::CONFLICT,
            "session_creation_run_fenced",
            &format!(
                "This run cannot act now ({}). Nothing was created.",
                d.message().chars().take(400).collect::<String>()
            ),
        ),
        None => Problem::Internal,
    }
}

async fn agent_create(app: &App, run: &str, req: Request) -> Result<Response, Problem> {
    let (tenant, run) = run_envelope(app, req.headers(), run)?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let client = records::uuid_field(obj, "clientRequestId", &mut errors);
    let title = title_field(obj, &mut errors).map(str::to_owned);
    input::check_keys(obj, &["clientRequestId", "title"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let (Some(client), Some(title)) = (client, title) else {
        return Err(Problem::Internal);
    };
    let mut ctx = crate::resources::service_scope(app.db.begin().await?, tenant).await?;
    sqlx::query("SAVEPOINT lineage_run_fence")
        .execute(&mut *ctx.tx)
        .await?;
    if let Err(e) = sqlx::query("SELECT run_effect_fence($1::text::uuid, $2::text::uuid)")
        .bind(&ctx.tenant)
        .bind(&run)
        .execute(&mut *ctx.tx)
        .await
    {
        return Err(fenced(e));
    }
    sqlx::query("RELEASE SAVEPOINT lineage_run_fence")
        .execute(&mut *ctx.tx)
        .await?;
    let digest = digest_of("agent session request v1", &json!({"title": title}));
    type Row = (
        String,
        Option<String>,
        bool,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<i32>,
        Option<i32>,
    );
    let (code, session, replayed, company, project, sponsor, agent, used, max): Row =
        sqlx::query_as(
            "SELECT c.code,c.session_id::text,c.replayed,c.company_id::text,c.project_id::text,
                    c.sponsor_id::text,c.agent_id::text,c.used,c.max_sessions
               FROM public.cowork_session_agent_create($1::text::uuid,$2::text::uuid,
                      $3::text::uuid,$4,$5) c",
        )
        .bind(&ctx.tenant)
        .bind(&run)
        .bind(&client)
        .bind(&title)
        .bind(&digest)
        .fetch_one(&mut *ctx.tx)
        .await?;
    let not_allowed = |why: &str| {
        refused(
            StatusCode::FORBIDDEN,
            "session_creation_not_allowed",
            &format!("{why} Nothing was created."),
        )
    };
    match code.as_str() {
        "ok" => {}
        "missing" => {
            return Err(not_allowed(
                "This run holds no allowance to create conversations.",
            ));
        }
        "revoked" => return Err(not_allowed("The sponsor revoked this run's allowance.")),
        "sponsor_inactive" => {
            return Err(not_allowed(
                "The sponsor of this run is no longer an active member.",
            ));
        }
        "sponsor_access" => {
            return Err(not_allowed(
                "The sponsor can no longer read the conversation this run started from.",
            ));
        }
        "expired" => {
            return Err(refused(
                StatusCode::CONFLICT,
                "session_creation_allowance_expired",
                "This run's allowance to create conversations has expired. Nothing was created.",
            ));
        }
        "exhausted" => {
            return Err(refused(
                StatusCode::CONFLICT,
                "session_creation_allowance_exhausted",
                "This run has created every conversation its allowance permits. Nothing was created.",
            ));
        }
        "turn_ended" => {
            return Err(refused(
                StatusCode::CONFLICT,
                "session_creation_run_fenced",
                "The turn this run belongs to has ended. Nothing was created.",
            ));
        }
        "key_reuse" => return Err(key_reuse("conversation")),
        _ => return Err(Problem::Internal),
    }
    ctx.tx.commit().await?;
    let status = if replayed {
        StatusCode::OK
    } else {
        StatusCode::CREATED
    };
    Ok((
        status,
        Entity(json!({
            "sessionId": session,
            "companyId": company,
            "projectId": project,
            "title": title,
            "sponsorId": sponsor,
            "agentId": agent,
            "runId": run,
            "allowance": {"used": used, "maxSessions": max},
            "runsStarted": 0,
            "replayed": replayed,
        })),
    )
        .into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn grant_terms_are_bounded() {
        let now = chrono::Utc::now();
        let soon = iso_ms(now + chrono::Duration::hours(1));
        let obj = |v: Value| v.as_object().unwrap().clone();
        let mut errors = vec![];
        let o = obj(json!({"maxSessions": 2, "expiresAt": soon}));
        assert_eq!(terms(&o, now, &mut errors).map(|t| t.0), Some(2));
        assert!(errors.is_empty(), "{errors:?}");
        for bad in [
            json!({"maxSessions": 0, "expiresAt": soon}),
            json!({"maxSessions": 6, "expiresAt": soon}),
            json!({"maxSessions": 1, "expiresAt": iso_ms(now - chrono::Duration::hours(1))}),
            json!({"maxSessions": 1, "expiresAt": iso_ms(now + chrono::Duration::hours(25))}),
            json!({"maxSessions": 1, "expiresAt": "tomorrow"}),
            json!({"maxSessions": 1, "expiresAt": soon, "sponsorId": "x"}),
        ] {
            let mut errors = vec![];
            let o = obj(bad.clone());
            let _ = terms(&o, now, &mut errors);
            assert!(!errors.is_empty(), "{bad}");
        }
    }
}
