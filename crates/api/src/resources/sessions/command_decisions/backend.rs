//! The run's side of 14e. Every route takes the run's signed envelope as `Authorization: Bearer`
//! (verified with the deployment's envelope key, bound to the path's run) and then acts as the
//! tenant's service principal, scoped to that run's own turn. A forged, expired or foreign
//! envelope is 401; a run that is not a session turn's run is 404.
use super::super::records::{self, parse};
use super::shape;
use super::{conflict, fence, policy_violation, refused};
use crate::resources::{TenantScope, input, service_scope, uuid_param};
use crate::{
    App,
    http::{Entity, Problem, RequestId, parsed_uuid},
    tenants::issue,
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};

fn envelope(app: &App, headers: &HeaderMap, run: &str) -> Result<String, Problem> {
    let key = app.work_key.as_deref().ok_or_else(|| {
        Problem::NotReadyDetail(
            "The worker envelope signing key is not configured on this deployment.".into(),
        )
    })?;
    let token = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .ok_or(Problem::UnauthorizedDetail(
            "A valid run envelope is required.",
        ))?;
    let now = chrono::Utc::now().timestamp_millis() as f64;
    let scope = aicos_api_core::envelope::verify(token, key.as_bytes(), now)
        .map_err(|_| Problem::UnauthorizedDetail("A valid run envelope is required."))?;
    if parsed_uuid(run).map(|u| u.to_string()).as_deref() != Some(scope.run_id.as_str()) {
        return Err(Problem::UnauthorizedDetail(
            "The run envelope is for another run.",
        ));
    }
    Ok(scope.tenant_id)
}

struct Run {
    ctx: TenantScope,
    run: String,
    turn: Value,
}

async fn open(app: &App, headers: &HeaderMap, run: &str) -> Result<Run, Problem> {
    let tenant = envelope(app, headers, run)?;
    let run = run.to_ascii_lowercase();
    let tx = app.db.begin().await?;
    let mut ctx = service_scope(tx, tenant).await?;
    let raw: Option<String> =
        sqlx::query_scalar("SELECT auth.cowork_turn_of_run($1::text::uuid)::text")
            .bind(&run)
            .fetch_one(&mut *ctx.tx)
            .await?;
    let turn = parse(&raw.ok_or(Problem::MissingDetail(
        "This run is not the run of a session turn.",
    ))?)?;
    Ok(Run { ctx, run, turn })
}

fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or_default()
}

async fn grants(
    tx: &mut crate::resources::Tx,
    run: &str,
) -> Result<(Vec<String>, Vec<String>, Vec<String>, String), Problem> {
    sqlx::query_as(
        "SELECT r.effective_tools,a.allowed_tools,coalesce(p.allowed_tools,'{}'::text[]),a.status
           FROM agent_runs r JOIN agents a ON a.tenant_id=r.tenant_id AND a.id=r.agent_id
           LEFT JOIN execution_policies p ON p.tenant_id=r.tenant_id AND p.company_id=r.company_id
          WHERE r.id=$1::text::uuid",
    )
    .bind(run)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(Problem::Missing)
}

const STATUS: &str = "SELECT json_build_object('id',r.id,'kind',r.kind,'requestDigest',r.request_digest,
      'authorityRevision',r.authority_revision,'expiresAt',to_char(r.expires_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),
      'status',CASE WHEN p.request_id IS NOT NULL THEN p.disposition
                    WHEN $3 NOT IN ('queued','running') THEN 'closed'
                    WHEN r.expires_at <= clock_timestamp() THEN 'expired' ELSE 'pending' END,
      'answer',p.answer,'used',s.request_id IS NOT NULL)::text
     FROM cowork_turn_decision_requests r
     LEFT JOIN cowork_turn_decision_responses p ON p.tenant_id=r.tenant_id AND p.request_id=r.id
     LEFT JOIN cowork_turn_invocation_uses s ON s.tenant_id=r.tenant_id AND s.request_id=r.id
    WHERE r.id=$1::text::uuid AND r.run_id=$2::text::uuid";

async fn status_of(
    tx: &mut crate::resources::Tx,
    id: &str,
    run: &str,
    turn_state: &str,
) -> Result<Value, Problem> {
    let raw: String = sqlx::query_scalar(STATUS)
        .bind(id)
        .bind(run)
        .bind(turn_state)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)?;
    parse(&raw)
}

/// `GET /v1/agent-runs/{run_id}/session-turn`: the identity of the run's own session turn (what
/// a hosted run binds its questions, invocation requests and interjection fetches to). A run that
/// is not a session turn's run is 404, so the runtime keeps its ordinary behaviour.
pub(super) async fn turn_identity(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(run): Path<String>,
    headers: HeaderMap,
) -> Response {
    async {
        let r = open(&app, &headers, &run).await?;
        let t = &r.turn;
        let out = json!({"runId":r.run,"sessionId":t["sessionId"],"turnId":t["turnId"],
            "toolRevision":t["toolRevision"],"state":t["state"]});
        r.ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(out).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// `POST /v1/agent-runs/{run_id}/session-decisions`: ask a question or an invocation decision.
pub(super) async fn create_request(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(run): Path<String>,
    req: Request,
) -> Response {
    async {
        let headers = req.headers().clone();
        let body = input::object(&req)?.clone();
        drop(req);
        let mut r = open(&app, &headers, &run).await?;
        let spec = shape::request(&body).map_err(input::invalid)?;
        let digest = spec.digest();
        let prior: Option<(String, String)> = sqlx::query_as(
            "SELECT id::text,request_digest FROM cowork_turn_decision_requests
              WHERE run_id=$1::text::uuid AND client_request_id=$2::text::uuid",
        )
        .bind(&r.run)
        .bind(&spec.client)
        .fetch_optional(&mut *r.ctx.tx)
        .await?;
        if let Some((rid, d)) = prior {
            if d != digest {
                return Err(Problem::KeyReuse);
            }
            let out = status_of(&mut r.ctx.tx, &rid, &r.run, s(&r.turn, "state")).await?;
            r.ctx.tx.commit().await?;
            return Ok(Entity(out).into_response());
        }
        fence(&mut r.ctx.tx, &r.run).await?;
        let b = &spec.body;
        let mut authority: Option<String> = None;
        if spec.kind == "invocation" {
            if s(b, "toolRevision") != s(&r.turn, "toolRevision") {
                return Err(conflict(
                    "session_invocation_unavailable",
                    "The effective-tool revision is not the turn's; nothing was asked.",
                ));
            }
            let (run_tools, agent_tools, policy_tools, status) = grants(&mut r.ctx.tx, &r.run).await?;
            let (granted, rev) = shape::authority(
                s(b, "tool"),
                s(b, "toolRevision"),
                &run_tools,
                &agent_tools,
                &policy_tools,
                &status,
            );
            if !granted {
                return Err(conflict(
                    "session_invocation_unavailable",
                    "The tool is not granted to this run, its employee and the company policy; a decision cannot grant it.",
                ));
            }
            authority = Some(rev);
        }
        let t = &r.turn;
        let inserted = sqlx::query_scalar::<_, String>(
            "INSERT INTO cowork_turn_decision_requests (tenant_id,company_id,project_id,session_id,turn_id,
               run_id,kind,client_request_id,request_digest,prompt,mode,options,min_selections,
               max_selections,max_length,tool,tool_seq,arguments_redacted,arguments_digest,tool_revision,
               destination,scope,consequence_allow,consequence_deny,authority_revision,expires_at)
             VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,
               $6::text::uuid,$7,$8::text::uuid,$9,$10,$11,$12::text::jsonb,$13,$14,$15,$16,$17,
               $18::text::jsonb,$19,$20,$21,$22,$23,$24,$25,now()+make_interval(secs=>$26))
             RETURNING id::text",
        )
        .bind(&r.ctx.tenant)
        .bind(s(t, "companyId"))
        .bind(s(t, "projectId"))
        .bind(s(t, "sessionId"))
        .bind(s(t, "turnId"))
        .bind(&r.run)
        .bind(spec.kind)
        .bind(&spec.client)
        .bind(&digest)
        .bind(b["prompt"].as_str())
        .bind(b["mode"].as_str())
        .bind((spec.kind == "question").then(|| b["options"].to_string()))
        .bind(b["minSelections"].as_i64().map(|v| v as i32))
        .bind(b["maxSelections"].as_i64().map(|v| v as i32))
        .bind(b["maxLength"].as_i64().map(|v| v as i32))
        .bind(b["tool"].as_str())
        .bind(b["toolSeq"].as_i64().map(|v| v as i32))
        .bind((spec.kind == "invocation").then(|| b["argumentsRedacted"].to_string()))
        .bind(b["argumentsDigest"].as_str())
        .bind(b["toolRevision"].as_str())
        .bind(b["destination"].as_str())
        .bind(b["scope"].as_str())
        .bind(b["consequences"]["allow"].as_str())
        .bind(b["consequences"]["deny"].as_str())
        .bind(authority.as_deref())
        .bind(f64::from(spec.expires_in))
        .fetch_one(&mut *r.ctx.tx)
        .await;
        let rid = match inserted {
            Ok(rid) => rid,
            Err(e) if policy_violation(&e) => {
                return Err(conflict(
                    "run_effect_refused",
                    "The turn of this run has ended; nothing was asked.",
                ));
            }
            Err(e) => return Err(e.into()),
        };
        let out = status_of(&mut r.ctx.tx, &rid, &r.run, s(&r.turn, "state")).await?;
        r.ctx.tx.commit().await?;
        Ok::<_, Problem>((StatusCode::CREATED, Entity(out)).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// `GET /v1/agent-runs/{run_id}/session-decisions/{request_id}`: how the request stands.
pub(super) async fn request_status(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((run, request)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    async {
        let mut r = open(&app, &headers, &run).await?;
        let rid = uuid_param("requestId", &request)?;
        let out = status_of(&mut r.ctx.tx, &rid, &r.run, s(&r.turn, "state")).await?;
        r.ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(out).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// `POST /v1/agent-runs/{run_id}/session-decisions/{request_id}/use`: consume an allow once, at
/// effect time, after rechecking the arguments, the tool revision, the grants, spend and fence.
pub(super) async fn use_allow(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((run, request)): Path<(String, String)>,
    req: Request,
) -> Response {
    async {
        let headers = req.headers().clone();
        let body = input::object(&req)?.clone();
        drop(req);
        let obj = &body;
        let mut r = open(&app, &headers, &run).await?;
        let rid = uuid_param("requestId", &request)?;
        let mut errors = vec![];
        input::check_keys(obj, &["argumentsDigest", "toolRevision"], &mut errors);
        let args = shape::digest_field(obj, "argumentsDigest", &mut errors);
        let revision = shape::digest_field(obj, "toolRevision", &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        let status = status_of(&mut r.ctx.tx, &rid, &r.run, s(&r.turn, "state")).await?;
        if status["kind"] != "invocation" {
            return Err(Problem::Missing);
        }
        if status["used"] == true {
            return Err(conflict("session_invocation_used", "This allow was already used once."));
        }
        match status["status"].as_str() {
            Some("allowed") => {}
            Some("expired" | "closed") => {
                return Err(conflict(
                    "session_decision_expired",
                    "This decision expired or its turn ended; the invocation is not authorized.",
                ));
            }
            _ => {
                return Err(conflict(
                    "session_invocation_not_allowed",
                    "This invocation was not allowed; it must not run.",
                ));
            }
        }
        let (tool, stored_args, stored_rev, stored_authority): (String, String, String, String) = sqlx::query_as(
            "SELECT tool,arguments_digest,tool_revision,authority_revision FROM cowork_turn_decision_requests
              WHERE id=$1::text::uuid AND run_id=$2::text::uuid",
        )
        .bind(&rid)
        .bind(&r.run)
        .fetch_one(&mut *r.ctx.tx)
        .await?;
        let (run_tools, agent_tools, policy_tools, agent_status) = grants(&mut r.ctx.tx, &r.run).await?;
        let (granted, now_authority) = shape::authority(
            &tool,
            s(&r.turn, "toolRevision"),
            &run_tools,
            &agent_tools,
            &policy_tools,
            &agent_status,
        );
        if args != stored_args
            || revision != stored_rev
            || revision != s(&r.turn, "toolRevision")
            || !granted
            || now_authority != stored_authority
        {
            return Err(conflict(
                "session_invocation_changed",
                "The arguments, tool revision or authority changed since the decision; a new decision is required.",
            ));
        }
        let (exhausted, spent): (bool, i64) = sqlx::query_as(
            "SELECT EXISTS(SELECT 1 FROM run_events WHERE run_id=$1::text::uuid AND type='BUDGET_EXHAUSTED'),
                    coalesce((SELECT sum(CASE WHEN state='settled' THEN settled_micros
                                              WHEN state IN ('held','ambiguous') THEN reserved_micros ELSE 0 END)
                                FROM model_spend_reservations
                               WHERE run_id=$1::text::uuid AND agent_run_id=$1::text::uuid),0)::bigint",
        )
        .bind(&r.run)
        .fetch_one(&mut *r.ctx.tx)
        .await?;
        if exhausted || spent > r.turn["maxChargeMicros"].as_i64().unwrap_or(0) {
            return Err(conflict(
                "session_invocation_spend_exhausted",
                "The turn's reviewed maximum charge is used up; the invocation is not authorized.",
            ));
        }
        fence(&mut r.ctx.tx, &r.run).await?;
        sqlx::query("SAVEPOINT decision_use").execute(&mut *r.ctx.tx).await?;
        let used = sqlx::query(
            "INSERT INTO cowork_turn_invocation_uses (tenant_id,request_id,session_id,turn_id,run_id,arguments_digest)
             VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,$6)",
        )
        .bind(&r.ctx.tenant)
        .bind(&rid)
        .bind(s(&r.turn, "sessionId"))
        .bind(s(&r.turn, "turnId"))
        .bind(&r.run)
        .bind(&args)
        .execute(&mut *r.ctx.tx)
        .await;
        if let Err(e) = used {
            sqlx::query("ROLLBACK TO SAVEPOINT decision_use").execute(&mut *r.ctx.tx).await?;
            if records::unique_violation(&e) {
                return Err(conflict("session_invocation_used", "This allow was already used once."));
            }
            if policy_violation(&e) {
                return Err(conflict(
                    "session_decision_expired",
                    "This decision expired before it was used.",
                ));
            }
            return Err(e.into());
        }
        r.ctx.tx.commit().await?;
        Ok::<_, Problem>(
            Entity(json!({"result":"authorized","requestId":rid,"argumentsDigest":args})).into_response(),
        )
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

const COMMAND: &str = "SELECT json_build_object('id',c.id,'instanceId',c.instance_id,'generation',c.generation,
      'name',c.name,'stopSupported',c.stop_supported,'requestDigest',c.request_digest,
      'stopRequested',EXISTS(SELECT 1 FROM cowork_turn_command_stops s WHERE s.tenant_id=c.tenant_id AND s.command_id=c.id),
      'receipts',coalesce((SELECT json_agg(x.kind ORDER BY x.created_at,x.id) FROM cowork_turn_command_receipts x
                            WHERE x.tenant_id=c.tenant_id AND x.command_id=c.id),'[]'::json))::text
     FROM cowork_turn_commands c WHERE c.id=$1::text::uuid AND c.run_id=$2::text::uuid";

async fn command_of(tx: &mut crate::resources::Tx, id: &str, run: &str) -> Result<Value, Problem> {
    let raw: String = sqlx::query_scalar(COMMAND)
        .bind(id)
        .bind(run)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)?;
    parse(&raw)
}

/// `POST /v1/agent-runs/{run_id}/session-commands`: register a named command instance and the
/// stop capability the backend actually has for it.
pub(super) async fn register_command(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(run): Path<String>,
    req: Request,
) -> Response {
    async {
        let headers = req.headers().clone();
        let body = input::object(&req)?.clone();
        drop(req);
        let obj = &body;
        let mut r = open(&app, &headers, &run).await?;
        let mut errors = vec![];
        input::check_keys(
            obj,
            &["clientRequestId", "instanceId", "generation", "name", "stopSupported"],
            &mut errors,
        );
        let client = records::uuid_field(obj, "clientRequestId", &mut errors).unwrap_or_default();
        let instance = input::text(obj.get("instanceId"), "instanceId", 1, 128, &mut errors)
            .unwrap_or_default()
            .to_owned();
        if !obj.contains_key("generation") {
            errors.push(issue("generation", "Invalid input: expected number, received undefined"));
        }
        let generation = input::bounded_integer(obj, "generation", 1, 1, i32::MAX, &mut errors);
        let name = input::text(obj.get("name"), "name", 1, 200, &mut errors)
            .unwrap_or_default()
            .to_owned();
        let stop = obj.get("stopSupported").and_then(Value::as_bool);
        if stop.is_none() {
            errors.push(issue("stopSupported", "Invalid input: expected boolean"));
        }
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        let digest = crate::resources::sha256(
            &json!({"instanceId":instance,"generation":generation,"name":name,"stopSupported":stop}).to_string(),
        );
        let prior: Option<(String, String)> = sqlx::query_as(
            "SELECT id::text,request_digest FROM cowork_turn_commands
              WHERE run_id=$1::text::uuid AND client_request_id=$2::text::uuid",
        )
        .bind(&r.run)
        .bind(&client)
        .fetch_optional(&mut *r.ctx.tx)
        .await?;
        if let Some((cid, d)) = prior {
            if d != digest {
                return Err(Problem::KeyReuse);
            }
            let out = command_of(&mut r.ctx.tx, &cid, &r.run).await?;
            r.ctx.tx.commit().await?;
            return Ok(Entity(out).into_response());
        }
        fence(&mut r.ctx.tx, &r.run).await?;
        let t = r.turn.clone();
        sqlx::query("SAVEPOINT command_write").execute(&mut *r.ctx.tx).await?;
        let inserted = sqlx::query_scalar::<_, String>(
            "INSERT INTO cowork_turn_commands (tenant_id,company_id,project_id,session_id,turn_id,run_id,
               client_request_id,request_digest,instance_id,generation,name,stop_supported)
             VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,$6::text::uuid,
               $7::text::uuid,$8,$9,$10,$11,$12) RETURNING id::text",
        )
        .bind(&r.ctx.tenant)
        .bind(s(&t, "companyId"))
        .bind(s(&t, "projectId"))
        .bind(s(&t, "sessionId"))
        .bind(s(&t, "turnId"))
        .bind(&r.run)
        .bind(&client)
        .bind(&digest)
        .bind(&instance)
        .bind(generation)
        .bind(&name)
        .bind(stop)
        .fetch_one(&mut *r.ctx.tx)
        .await;
        let cid = match inserted {
            Ok(c) => c,
            Err(e) => {
                sqlx::query("ROLLBACK TO SAVEPOINT command_write").execute(&mut *r.ctx.tx).await?;
                if records::unique_violation(&e) {
                    return Err(conflict(
                        "session_command_instance_taken",
                        "This instance id and generation are already registered for the run; a reused process identifier needs a new generation.",
                    ));
                }
                if policy_violation(&e) {
                    return Err(conflict("run_effect_refused", "The turn of this run has ended."));
                }
                return Err(e.into());
            }
        };
        let out = command_of(&mut r.ctx.tx, &cid, &r.run).await?;
        r.ctx.tx.commit().await?;
        Ok::<_, Problem>((StatusCode::CREATED, Entity(out)).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// `GET /v1/agent-runs/{run_id}/session-command-stops`: the stops this run still has to answer,
/// each naming the exact command instance and generation.
pub(super) async fn pending_stops(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(run): Path<String>,
    headers: HeaderMap,
) -> Response {
    async {
        let mut r = open(&app, &headers, &run).await?;
        let raw: Vec<String> = sqlx::query_scalar(
            "SELECT json_build_object('commandId',c.id,'instanceId',c.instance_id,'generation',s.generation,
                 'requestedAt',to_char(s.created_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'))::text
               FROM cowork_turn_command_stops s
               JOIN cowork_turn_commands c ON c.tenant_id=s.tenant_id AND c.id=s.command_id
              WHERE c.run_id=$1::text::uuid
                AND NOT EXISTS (SELECT 1 FROM cowork_turn_command_receipts x WHERE x.tenant_id=s.tenant_id
                     AND x.command_id=s.command_id AND x.kind IN ('terminated','already_terminal','exited'))
              ORDER BY s.created_at, c.id LIMIT 200",
        )
        .bind(&r.run)
        .fetch_all(&mut *r.ctx.tx)
        .await?;
        let items = raw.iter().map(|x| parse(x)).collect::<Result<Vec<_>, _>>()?;
        r.ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(json!({"items": items})).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// `POST /v1/agent-runs/{run_id}/session-commands/{command_id}/receipts`: what actually happened
/// to the command. Only `terminated` from the run says a stop worked.
pub(super) async fn receipt(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((run, command)): Path<(String, String)>,
    req: Request,
) -> Response {
    async {
        let headers = req.headers().clone();
        let body = input::object(&req)?.clone();
        drop(req);
        let obj = &body;
        let mut r = open(&app, &headers, &run).await?;
        let cid = uuid_param("commandId", &command)?;
        let mut errors = vec![];
        input::check_keys(obj, &["generation", "kind", "exitCode", "detail"], &mut errors);
        if !obj.contains_key("generation") {
            errors.push(issue("generation", "Invalid input: expected number, received undefined"));
        }
        let generation = input::bounded_integer(obj, "generation", 1, 1, i32::MAX, &mut errors);
        let kind = obj.get("kind").and_then(Value::as_str).unwrap_or("");
        if !["acknowledged", "terminated", "already_terminal", "unknown", "exited"].contains(&kind) {
            errors.push(issue(
                "kind",
                "Invalid option: expected one of \"acknowledged\"|\"terminated\"|\"already_terminal\"|\"unknown\"|\"exited\"",
            ));
        }
        let exit = match obj.get("exitCode") {
            None | Some(Value::Null) => None,
            Some(v) => match v.as_i64().and_then(|n| i32::try_from(n).ok()) {
                Some(n) if kind == "exited" => Some(n),
                _ => {
                    errors.push(issue("exitCode", "An exit code is a whole number, only on an exit"));
                    None
                }
            },
        };
        let detail = match obj.get("detail") {
            None | Some(Value::Null) => None,
            Some(v) => input::text(Some(v), "detail", 0, shape::DETAIL_MAX, &mut errors).map(str::to_owned),
        };
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        let c = command_of(&mut r.ctx.tx, &cid, &r.run).await?;
        if c["generation"].as_i64() != Some(i64::from(generation)) {
            return Err(refused(
                StatusCode::PRECONDITION_FAILED,
                "session_command_generation_changed",
                "This receipt names another generation of the command; nothing was recorded.",
            ));
        }
        let receipts: Vec<&str> = c["receipts"].as_array().map(|a| a.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
        if receipts.contains(&kind) {
            r.ctx.tx.commit().await?;
            return Ok(Entity(c).into_response());
        }
        if kind != "exited" && c["stopRequested"] != true {
            return Err(conflict(
                "session_command_stop_not_requested",
                "No stop of this command was requested; only an exit can be reported.",
            ));
        }
        if let Some(t) = receipts
            .iter()
            .find(|k| ["terminated", "already_terminal", "exited"].contains(k))
            .filter(|_| ["terminated", "already_terminal", "exited"].contains(&kind))
        {
            return Err(conflict(
                "session_command_terminal",
                &format!("This command already ended ({t}); a second ending is not recorded."),
            ));
        }
        sqlx::query("SAVEPOINT receipt_write").execute(&mut *r.ctx.tx).await?;
        let written = sqlx::query(
            "INSERT INTO cowork_turn_command_receipts (tenant_id,command_id,generation,session_id,turn_id,run_id,
               kind,exit_code,detail)
             VALUES ($1::text::uuid,$2::text::uuid,$3,$4::text::uuid,$5::text::uuid,$6::text::uuid,$7,$8,$9)",
        )
        .bind(&r.ctx.tenant)
        .bind(&cid)
        .bind(generation)
        .bind(s(&r.turn, "sessionId"))
        .bind(s(&r.turn, "turnId"))
        .bind(&r.run)
        .bind(kind)
        .bind(exit)
        .bind(detail)
        .execute(&mut *r.ctx.tx)
        .await;
        if let Err(e) = written {
            sqlx::query("ROLLBACK TO SAVEPOINT receipt_write").execute(&mut *r.ctx.tx).await?;
            if records::unique_violation(&e) {
                return Err(conflict(
                    "session_command_terminal",
                    "This command already ended; a second ending is not recorded.",
                ));
            }
            return Err(e.into());
        }
        let out = command_of(&mut r.ctx.tx, &cid, &r.run).await?;
        r.ctx.tx.commit().await?;
        Ok::<_, Problem>((StatusCode::CREATED, Entity(out)).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}
