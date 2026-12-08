//! Proposal create, read, reject and refresh. Applying is the destination writer's job.
use super::targets::{Current, Kind, Target, current, diff, moved, proposed};
use super::*;
use crate::http::Entity;
use crate::idempotency::PostKey;
use axum::response::IntoResponse;

macro_rules! iso {
    ($c:literal) => {
        concat!(
            "to_char(",
            $c,
            " AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')"
        )
    };
}

const ROW: &str = concat!(
    "SELECT json_build_object('id',p.id,'companyId',p.company_id,'status',p.status,
       'expired',p.status='pending' AND p.expires_at<=now(),
       'proposer',json_build_object('userId',p.proposed_by,'agentId',p.proposer_agent_id,
                                    'turnId',p.origin_turn_id),
       'target',json_build_object('type',p.target_type,'agentId',p.agent_id,
                                  'projectId',p.project_id,'ownerUserId',p.owner_user_id),
       'affectedScope',CASE WHEN p.owner_user_id IS NULL THEN 'company' ELSE 'personal' END,
       'originField',p.origin_field,'baseRevision',p.base_revision,'changes',p.changes,
       'dependencies',p.dependencies,'digest',p.digest,'expiresAt',",
    iso!("p.expires_at"),
    ",'createdAt',",
    iso!("p.created_at"),
    ",'supersedesId',p.supersedes_id,
       'disposition',CASE WHEN p.status='pending' THEN NULL ELSE json_build_object(
         'status',p.status,'by',p.disposed_by,'at',",
    iso!("p.disposed_at"),
    ",'appliedRevision',p.applied_revision,'reason',p.reject_reason,
         'supersededBy',p.superseded_by) END)::text
     FROM assistant_proposals p WHERE p.id=$1::text::uuid AND p.company_id=$2::text::uuid"
);

fn target_of(p: &Value) -> Result<Target, Problem> {
    let t = &p["target"];
    Ok(Target {
        kind: t["type"]
            .as_str()
            .and_then(Kind::parse)
            .ok_or(Problem::Internal)?,
        agent: t["agentId"].as_str().ok_or(Problem::Internal)?.to_owned(),
        project: t["projectId"].as_str().map(str::to_owned),
        owner: t["ownerUserId"].as_str().map(str::to_owned),
    })
}

fn is_admin(role: &str) -> bool {
    matches!(role, "owner" | "admin")
}

/// Who may apply and reject a proposal of this kind.
fn can_apply(kind: Kind, p: &Value, role: &str, user: &str) -> bool {
    match kind {
        Kind::Settings => is_admin(role),
        Kind::Defaults => p["target"]["ownerUserId"] == user && aicos_authz::can(role, "run.start"),
    }
}
fn can_reject(kind: Kind, p: &Value, role: &str, user: &str) -> bool {
    match kind {
        Kind::Settings => is_admin(role) || p["proposer"]["userId"] == user,
        Kind::Defaults => p["target"]["ownerUserId"] == user,
    }
}

/// The stored proposal and its live review: current revision, what moved, who may apply.
async fn view(
    tx: &mut Tx,
    company: &str,
    id: &str,
    role: &str,
    user: &str,
) -> Result<Value, Problem> {
    let raw: String = sqlx::query_scalar(ROW)
        .bind(id)
        .bind(company)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::MissingDetail(
            "The proposal was not found in this company, or it is not visible to you.",
        ))?;
    let mut p = parse(&raw)?;
    let target = target_of(&p)?;
    let now = current(tx, company, &target).await?;
    let mut reasons = Vec::new();
    if now.revision != p["baseRevision"].as_i64().unwrap_or(-1) {
        reasons.push(format!(
            "The record is now revision {}; this proposal was made from revision {}.",
            now.revision, p["baseRevision"]
        ));
    }
    for k in moved(&p["dependencies"], &now.dependencies) {
        reasons.push(format!("{k} changed since this proposal was made."));
    }
    let pending = p["status"] == "pending" && p["expired"] == false;
    let stale = !reasons.is_empty();
    p["review"] = json!({
        "assistantName": now.name,
        "currentRevision": now.revision,
        "currentValues": now.values,
        "stale": stale,
        "staleReasons": reasons,
        "appliers": if target.kind == Kind::Settings { "ownersAndAdmins" } else { "owner" },
        "canApply": pending && !stale && can_apply(target.kind, &p, role, user),
        "canReject": p["status"] == "pending" && can_reject(target.kind, &p, role, user),
    });
    Ok(p)
}

/// `AssistantProposalCreate` (strict).
struct Create {
    kind: Kind,
    agent: String,
    project: Option<String>,
    base: i64,
    field: String,
    turn: Option<String>,
    changes: Value,
}

fn create_body(obj: &Map<String, Value>) -> Result<Create, Problem> {
    let mut errors = Vec::new();
    input::check_keys(
        obj,
        &[
            "target",
            "baseRevision",
            "changes",
            "originField",
            "originTurnId",
        ],
        &mut errors,
    );
    let mut kind = None;
    let mut agent = None;
    let mut project = None;
    match obj.get("target").and_then(Value::as_object) {
        Some(t) => {
            kind = t.get("type").and_then(Value::as_str).and_then(Kind::parse);
            if kind.is_none() {
                errors.push(issue(
                    "target.type",
                    "Invalid option: expected one of \"assistantSettings\"|\"pickerDefaults\"",
                ));
            }
            let mut inner = Vec::new();
            agent =
                crate::resources::assistant_settings::uuid_field(t, "agentId", false, &mut inner);
            match kind {
                Some(Kind::Defaults) => {
                    if t.contains_key("projectId") {
                        project = crate::resources::assistant_settings::uuid_field(
                            t,
                            "projectId",
                            true,
                            &mut inner,
                        );
                    } else {
                        inner.push(issue(
                            "projectId",
                            "Invalid input: expected string, received undefined",
                        ));
                    }
                    input::check_keys(t, &["type", "agentId", "projectId"], &mut inner);
                }
                _ => input::check_keys(t, &["type", "agentId"], &mut inner),
            }
            errors.extend(inner.into_iter().map(|mut e| {
                let p = e["path"].as_str().unwrap_or("").to_owned();
                e["path"] = json!(if p == "(body)" {
                    "target".to_owned()
                } else {
                    format!("target.{p}")
                });
                e
            }));
        }
        None => errors.push(issue(
            "target",
            &format!(
                "Invalid input: expected object, received {}",
                type_name(obj.get("target"))
            ),
        )),
    }
    let base = input::integer_at_least(
        obj.get("baseRevision"),
        "baseRevision",
        0,
        "Too small: expected number to be >=0",
        &mut errors,
    );
    let field = obj.get("originField").and_then(Value::as_str);
    match (kind, field) {
        (Some(k), Some(f)) if k.fields().contains(&f) => {}
        (Some(k), _) => errors.push(issue(
            "originField",
            &format!(
                "Invalid option: expected one of {}",
                k.fields()
                    .iter()
                    .map(|s| json!(s).to_string())
                    .collect::<Vec<_>>()
                    .join("|")
            ),
        )),
        (None, _) => {}
    }
    let turn = match obj.get("originTurnId") {
        None | Some(Value::Null) => None,
        Some(_) => {
            crate::resources::assistant_settings::uuid_field(obj, "originTurnId", true, &mut errors)
        }
    };
    if !obj.contains_key("changes") {
        errors.push(issue(
            "changes",
            "Invalid input: expected object, received undefined",
        ));
    }
    match (kind, agent, base, errors.is_empty()) {
        (Some(kind), Some(agent), Some(base), true) => Ok(Create {
            kind,
            agent,
            project,
            base,
            field: field.unwrap_or_default().to_owned(),
            turn,
            changes: obj.get("changes").cloned().unwrap_or(Value::Null),
        }),
        _ => Err(input::invalid(errors)),
    }
}

/// An `expiresAt` the digest can cover: now + the review window, to the millisecond.
fn expiry() -> String {
    (chrono::Utc::now() + chrono::Duration::hours(REVIEW_HOURS))
        .format("%Y-%m-%dT%H:%M:%S%.3fZ")
        .to_string()
}

/// Validates the proposed values against the record now and stores a pending proposal.
#[allow(clippy::too_many_arguments)]
async fn insert(
    tx: &mut Tx,
    tenant: &str,
    user: &str,
    company: &str,
    target: &Target,
    now: &Current,
    field: &str,
    turn: Option<(&str, &str)>,
    after: &Map<String, Value>,
    supersedes: Option<&str>,
) -> Result<String, Problem> {
    let mut errors = Vec::new();
    let changes = diff(target.kind, after, &now.values, &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let expires = expiry();
    let digest = digest(&json!({
        "target":{"type":target.kind.as_str(),"agentId":target.agent,
                  "projectId":target.project,"ownerUserId":target.owner},
        "baseRevision":now.revision,"changes":changes,"dependencies":now.dependencies,
        "expiresAt":expires,
    }));
    let id: String = sqlx::query_scalar(
        "INSERT INTO assistant_proposals (tenant_id,company_id,proposed_by,origin_turn_id,
           proposer_agent_id,target_type,agent_id,project_id,owner_user_id,origin_field,
           base_revision,changes,dependencies,digest,expires_at,supersedes_id)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,$6,
                 $7::text::uuid,$8::text::uuid,$9::text::uuid,$10,$11,$12::text::jsonb,
                 $13::text::jsonb,$14,$15::text::timestamptz,$16::text::uuid)
         RETURNING id::text",
    )
    .bind(tenant)
    .bind(company)
    .bind(user)
    .bind(turn.map(|t| t.0))
    .bind(turn.map(|t| t.1))
    .bind(target.kind.as_str())
    .bind(&target.agent)
    .bind(&target.project)
    .bind(&target.owner)
    .bind(field)
    .bind(i32::try_from(now.revision).map_err(|_| Problem::Internal)?)
    .bind(Value::Array(changes).to_string())
    .bind(now.dependencies.to_string())
    .bind(&digest)
    .bind(&expires)
    .bind(supersedes)
    .fetch_one(&mut **tx)
    .await?;
    Ok(id)
}

/// `POST /v1/companies/{company_id}/assistant-proposals` (run.start): a proposal against the
/// record's revision the proposer was shown. Anyone who can work with assistants may propose;
/// only the editor's own authority applies.
pub(super) async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    req: Request,
) -> Response {
    post_create(&app, &company, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn post_create(app: &App, company: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "run.start").await?;
    let company = uuid_param("companyId", company)?;
    let raw = Value::Object(input::object(&req)?.clone());
    let body = create_body(input::object(&req)?)?;
    let idem = PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        req.uri().path(),
        &raw,
    )?;
    if let Some((status, body)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return Ok((status, Entity(body)).into_response());
    }
    ensure_company(&mut ctx.tx, &company).await?;
    let target = Target {
        kind: body.kind,
        agent: body.agent,
        project: body.project,
        owner: (body.kind == Kind::Defaults).then(|| ctx.user.clone()),
    };
    let now = current(&mut ctx.tx, &company, &target).await?;
    if now.status == "retired" {
        return Err(Problem::LifecycleConflict(format!(
            "{} is retired; nothing about it can be proposed.",
            now.name
        )));
    }
    if now.revision != body.base {
        return Err(stale(format!(
            "The record changed since it was shown (now revision {}, shown revision {}). Nothing was proposed. Reload and propose again.",
            now.revision, body.base
        )));
    }
    let mut errors = Vec::new();
    let after = proposed(body.kind, Some(&body.changes), &now.routes, &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let turn_agent = match &body.turn {
        Some(turn) => Some(
            sqlx::query_scalar::<_, String>(
                "SELECT agent_id::text FROM cowork_session_turns
                  WHERE id=$1::text::uuid AND company_id=$2::text::uuid AND actor_id=$3::text::uuid",
            )
            .bind(turn)
            .bind(&company)
            .bind(&ctx.user)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .ok_or(Problem::MissingDetail(
                "The originating turn was not found in this company among your own turns.",
            ))?,
        ),
        None => None,
    };
    let turn = body.turn.as_deref().zip(turn_agent.as_deref());
    let pid = insert(
        &mut ctx.tx,
        &ctx.tenant,
        &ctx.user,
        &company,
        &target,
        &now,
        &body.field,
        turn,
        &after,
        None,
    )
    .await?;
    let dto = view(&mut ctx.tx, &company, &pid, &ctx.role, &ctx.user).await?;
    idem.store(&mut ctx.tx, &dto).await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(dto)).into_response())
}

/// `GET /v1/companies/{company_id}/assistant-proposals/{proposal_id}` (run.read).
pub(super) async fn show(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((company, proposal)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "run.read").await?;
        let company = uuid_param("companyId", &company)?;
        let proposal = uuid_param("proposalId", &proposal)?;
        ensure_company(&mut ctx.tx, &company).await?;
        let dto = view(&mut ctx.tx, &company, &proposal, &ctx.role, &ctx.user).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(dto).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// The proposal for a disposition: visible, with the caller's authority, then locked.
async fn for_disposition(
    ctx: &mut crate::resources::TenantScope,
    company: &str,
    proposal: &str,
    refreshing: bool,
    refused: &'static str,
) -> Result<(Value, Target), Problem> {
    ensure_company(&mut ctx.tx, company).await?;
    let p = view(&mut ctx.tx, company, proposal, &ctx.role, &ctx.user).await?;
    let target = target_of(&p)?;
    let allowed = if refreshing {
        can_refresh(target.kind, &p, &ctx.role, &ctx.user)
    } else {
        can_reject(target.kind, &p, &ctx.role, &ctx.user)
    };
    if !allowed {
        return Err(Problem::ForbiddenDetail(refused));
    }
    let status: String = sqlx::query_scalar(
        "SELECT status FROM assistant_proposals WHERE id=$1::text::uuid AND company_id=$2::text::uuid FOR UPDATE",
    )
    .bind(proposal)
    .bind(company)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::ForbiddenDetail(refused))?;
    if status != "pending" {
        return Err(Problem::LifecycleConflict(format!(
            "This proposal is already {status}; nothing changed."
        )));
    }
    Ok((p, target))
}

/// `POST …/{proposal_id}/reject`: for shared settings an owner or admin, or the proposer
/// withdrawing it; for personal defaults their owner. The target record is not touched.
pub(super) async fn reject(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((company, proposal)): Path<(String, String)>,
    req: Request,
) -> Response {
    async move {
        let mut ctx = scope(&app, req.headers(), None, "run.read").await?;
        let company = uuid_param("companyId", &company)?;
        let proposal = uuid_param("proposalId", &proposal)?;
        let obj = input::object(&req)?;
        let mut errors = Vec::new();
        input::check_keys(obj, &["reason"], &mut errors);
        let reason = match obj.get("reason") {
            None | Some(Value::Null) => None,
            v => input::text(v, "reason", 1, 500, &mut errors).map(str::to_owned),
        };
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        for_disposition(
            &mut ctx,
            &company,
            &proposal,
            false,
            "Only an owner or admin, or the person who proposed it, can reject this proposal.",
        )
        .await?;
        sqlx::query(
            "UPDATE assistant_proposals SET status='rejected',reject_reason=$2,
                    disposed_by=$3::text::uuid,disposed_at=now()
              WHERE id=$1::text::uuid AND status='pending'",
        )
        .bind(&proposal)
        .bind(reason)
        .bind(&ctx.user)
        .execute(&mut *ctx.tx)
        .await?;
        let dto = view(&mut ctx.tx, &company, &proposal, &ctx.role, &ctx.user).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(dto).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

fn can_refresh(kind: Kind, p: &Value, role: &str, user: &str) -> bool {
    aicos_authz::can(role, "run.start") && can_reject(kind, p, role, user)
}

/// `POST …/{proposal_id}/refresh` (run.start): re-base a pending (or expired) proposal's values
/// on the record as it is now. The old proposal stays for inspection as `superseded`; the new
/// one is a fresh review with its own digest and expiry.
pub(super) async fn refresh(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((company, proposal)): Path<(String, String)>,
    req: Request,
) -> Response {
    async move {
        let mut ctx = scope(&app, req.headers(), None, "run.start").await?;
        let company = uuid_param("companyId", &company)?;
        let proposal = uuid_param("proposalId", &proposal)?;
        let obj = input::object(&req)?;
        let mut errors = Vec::new();
        input::check_keys(obj, &[], &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        let (old, target) = for_disposition(
            &mut ctx,
            &company,
            &proposal,
            true,
            "Only an owner or admin, or the person who proposed it, can refresh this proposal.",
        )
        .await?;
        let now = current(&mut ctx.tx, &company, &target).await?;
        if now.status == "retired" {
            return Err(Problem::LifecycleConflict(format!(
                "{} is retired; this proposal can only be rejected.",
                now.name
            )));
        }
        // The reviewed values, minus any the record already holds.
        let mut wanted = Map::new();
        for c in old["changes"].as_array().into_iter().flatten() {
            if let Some(f) = c["field"].as_str()
                && now.values[f] != c["after"]
            {
                wanted.insert(f.to_owned(), c["after"].clone());
            }
        }
        if wanted.is_empty() {
            return Err(Problem::LifecycleConflict(
                "The record already holds every value this proposal would set; nothing is left to review. Reject it to close it.".into(),
            ));
        }
        let mut errors = Vec::new();
        let after = proposed(
            target.kind,
            Some(&Value::Object(wanted)),
            &now.routes,
            &mut errors,
        );
        if !errors.is_empty() {
            return Err(Problem::ConflictFields(
                "A proposed value is no longer allowed for this record; it cannot be refreshed. Reject it and propose again.".into(),
                Value::Array(errors),
            ));
        }
        // The originating turn stays only with its own proposer.
        let turn = (old["proposer"]["userId"] == ctx.user.as_str())
            .then(|| {
                old["proposer"]["turnId"]
                    .as_str()
                    .zip(old["proposer"]["agentId"].as_str())
            })
            .flatten();
        let field = old["originField"].as_str().unwrap_or("").to_owned();
        let next = insert(
            &mut ctx.tx,
            &ctx.tenant,
            &ctx.user,
            &company,
            &target,
            &now,
            &field,
            turn,
            &after,
            Some(&proposal),
        )
        .await?;
        sqlx::query(
            "UPDATE assistant_proposals SET status='superseded',superseded_by=$2::text::uuid,
                    disposed_by=$3::text::uuid,disposed_at=now()
              WHERE id=$1::text::uuid AND status='pending'",
        )
        .bind(&proposal)
        .bind(&next)
        .bind(&ctx.user)
        .execute(&mut *ctx.tx)
        .await?;
        let dto = view(&mut ctx.tx, &company, &next, &ctx.role, &ctx.user).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>((StatusCode::CREATED, Entity(dto)).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: &str = "00000000-0000-4000-8000-000000000001";

    fn ok() -> Value {
        json!({"target":{"type":"assistantSettings","agentId":A},"baseRevision":0,
               "changes":{"avatar":"chip"},"originField":"avatar"})
    }

    #[test]
    fn the_create_body_is_strict() {
        assert!(create_body(ok().as_object().unwrap()).is_ok());
        let d = json!({"target":{"type":"pickerDefaults","agentId":A,"projectId":null},
                       "baseRevision":2,"changes":{"reasoning":{"mode":"lastUsed"}},
                       "originField":"reasoning","originTurnId":null});
        assert!(create_body(d.as_object().unwrap()).is_ok());
        for (k, v) in [
            ("target", json!({"type":"skill","agentId":A})),
            ("target", json!({"type":"assistantSettings","agentId":"x"})),
            (
                "target",
                json!({"type":"assistantSettings","agentId":A,"projectId":null}),
            ),
            ("target", json!({"type":"pickerDefaults","agentId":A})),
            ("baseRevision", json!(-1)),
            ("originField", json!("enabled")),
            ("originTurnId", json!("nope")),
            ("surplus", json!(1)),
        ] {
            let mut bad = ok();
            bad[k] = v;
            assert!(create_body(bad.as_object().unwrap()).is_err(), "{k}");
        }
        let mut missing = ok();
        missing.as_object_mut().unwrap().remove("changes");
        assert!(create_body(missing.as_object().unwrap()).is_err());
    }

    #[test]
    fn authority_follows_the_editor() {
        let settings = json!({"proposer":{"userId":"u1"},"target":{"ownerUserId":null}});
        assert!(can_apply(Kind::Settings, &settings, "admin", "u2"));
        assert!(!can_apply(Kind::Settings, &settings, "member", "u1"));
        assert!(can_reject(Kind::Settings, &settings, "member", "u1"));
        assert!(!can_reject(Kind::Settings, &settings, "member", "u2"));
        let mine = json!({"proposer":{"userId":"u1"},"target":{"ownerUserId":"u1"}});
        assert!(can_apply(Kind::Defaults, &mine, "member", "u1"));
        assert!(!can_apply(Kind::Defaults, &mine, "owner", "u2"));
        assert!(!can_apply(Kind::Defaults, &mine, "auditor", "u1"));
        assert!(!can_refresh(Kind::Settings, &settings, "auditor", "u1"));
    }
}
