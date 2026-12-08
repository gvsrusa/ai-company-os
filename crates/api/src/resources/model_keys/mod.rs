//! ADR-0225 addendum (Cowork 08b): discover named models and rotate a bounded provider key group.
//!
//! `GET  /v1/companies/{company_id}/model-key-groups` (`run.read`) — per configured endpoint: its
//!   destination and storage terms, the ordered key group (references only) with each member's
//!   reference state, selection eligibility and latest health, the latest discovery, the named
//!   models with discovered/declared/qualified/eligible kept apart, the quote of a check and recent
//!   batches.
//! `PUT  /v1/companies/{company_id}/model-key-groups/{endpoint_id}` (`policy.manage`) — add,
//!   remove, reorder, enable or disable company vault references as a new group revision.
//! `POST /v1/companies/{company_id}/model-key-groups/{endpoint_id}/batches` (`policy.manage`,
//!   Idempotency-Key) — discovery, test one, test all (≤ 2 concurrent probes) or a rotating call,
//!   against the reviewed revisions and the approved total charge.
//! `GET  /v1/companies/{company_id}/model-key-batches/{batch_id}` and
//!   `GET  /v1/companies/{company_id}/model-key-attempts/{attempt_id}` (`run.read`).
//!
//! `ordered_references` selects for a rotating batch; run and planning calls select the same way in
//! the worker (`crates/workflows` `key_rotation`, ADR-0225 item 7). Backoffs count run attempts too.
use super::*;
use crate::tenants::{issue, type_name};
use aicos_models::key_group;
use axum::{
    Router,
    extract::Request,
    routing::{get, post, put},
};

pub fn router() -> Router<App> {
    Router::new()
        .route("/v1/companies/{company_id}/model-key-groups", get(list))
        .route(
            "/v1/companies/{company_id}/model-key-groups/{endpoint_id}",
            put(write::put),
        )
        .route(
            "/v1/companies/{company_id}/model-key-groups/{endpoint_id}/batches",
            post(send::create),
        )
        .route(
            "/v1/companies/{company_id}/model-key-batches/{batch_id}",
            get(batch_read),
        )
        .route(
            "/v1/companies/{company_id}/model-key-attempts/{attempt_id}",
            get(attempt_read),
        )
}

// Windows used below: a claimed attempt younger than 60 s is in flight; an older one lost its
// sender (outcome unknown, reservation awaiting reconciliation; one send is bounded at 20 s). An
// unfinished batch younger than 240 s (8 members × 20 s, plus margin) is in flight; an older one
// was interrupted.
macro_rules! ts {
    ($col:literal) => {
        concat!(
            "to_char(",
            $col,
            " AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')"
        )
    };
}

macro_rules! attempt_json {
    () => {
        concat!(
            "json_build_object('id',a.id,'batchId',a.batch_id,'groupId',a.group_id,'groupRevision',a.group_revision,
  'sequence',a.sequence,'position',a.position,'credentialRef',a.credential_ref,'credentialRevision',a.credential_revision,
  'endpointVersion',a.endpoint_version,'operation',a.operation,'route',a.route,'destination',a.destination,
  'state',a.state,
  'pending',CASE WHEN a.state='finished' THEN NULL
    WHEN a.claimed_at > now() - make_interval(secs => 60) THEN 'inFlight' ELSE 'awaitingReconciliation' END,
  'disposition',a.disposition,'code',a.code,'reason',a.reason,'requestsSent',a.requests_sent,
  'httpStatus',a.http_status,'latencyMs',a.latency_ms,'retryAfterUntil',",
            ts!("a.retry_after_until"),
            ",
  'observedModels',a.observed_models,
  'cost',json_build_object('unit','microdollars','reservedMaxMicros',a.reserved_max_micros,
    'settlement',a.settlement,'settledMicros',a.settled_micros),
  'usage',CASE WHEN a.prompt_tokens IS NULL THEN NULL
    ELSE json_build_object('promptTokens',a.prompt_tokens,'completionTokens',a.completion_tokens) END,
  'evidenceRef',a.request_id,'claimedBy',a.claimed_by,'claimedAt',",
            ts!("a.claimed_at"),
            ",'finishedAt',",
            ts!("a.finished_at"),
            ")::text"
        )
    };
}

macro_rules! batch_json {
    () => {
        concat!(
            "json_build_object('id',b.id,'companyId',b.company_id,'groupId',b.group_id,'groupRevision',b.group_revision,
  'endpointId',b.endpoint_id,'endpointVersion',b.endpoint_version,'policyVersion',b.policy_version,
  'kind',b.kind,'operation',b.operation,'route',b.route,'destination',b.destination,
  'location',json_build_object('kind','platform'),'storeRequested',b.store_requested,
  'maxConcurrency',b.max_concurrency,'approvedTotalMicros',b.approved_total_micros,
  'result',b.result,
  'pending',CASE WHEN b.finished_at IS NOT NULL THEN NULL
    WHEN b.created_at > now() - make_interval(secs => 240) THEN 'inFlight' ELSE 'interrupted' END,
  'evidenceRef',b.request_id,'createdBy',b.created_by,'createdAt',",
            ts!("b.created_at"),
            ",'finishedAt',",
            ts!("b.finished_at"),
            ")::text"
        )
    };
}
mod send;
mod write;

fn parse_json(raw: String) -> Result<Value, Problem> {
    serde_json::from_str(&raw).map_err(|_| Problem::Internal)
}

#[derive(Clone)]
struct Endpoint {
    id: String,
    alias: String,
    version: i32,
    base_url: String,
    credential_ref: Option<String>,
    prompt_rate: i32,
    completion_rate: i32,
    store: bool,
    marker: Option<String>,
}

impl Endpoint {
    /// Stored completions are on and acknowledged for exactly this destination.
    fn consented(&self) -> bool {
        self.marker.as_deref() == Some(self.base_url.as_str())
    }
    fn storage(&self) -> &'static str {
        match (self.store, self.consented()) {
            (false, _) => "off",
            (true, true) => "acknowledged",
            (true, false) => "unacknowledged",
        }
    }
    fn rates(&self) -> (u64, u64) {
        (self.prompt_rate as u64, self.completion_rate as u64)
    }
    fn route(&self, model: &str) -> String {
        format!("openai-compatible:{}:{model}", self.alias)
    }
}

async fn endpoints(
    tx: &mut Tx,
    company: &str,
    only: Option<&str>,
) -> Result<Vec<Endpoint>, Problem> {
    sqlx::query(
        "SELECT id::text AS id,alias,version,base_url,credential_ref,price_per_1k_prompt_micros AS pr,
           price_per_1k_completion_micros AS cr,store_completions,retention_ack_base_url
         FROM model_endpoints WHERE company_id=$1::text::uuid AND ($2::text IS NULL OR id=$2::text::uuid)
         ORDER BY alias",
    )
    .bind(company)
    .bind(only)
    .fetch_all(&mut **tx)
    .await?
    .into_iter()
    .map(|r| {
        Ok(Endpoint {
            id: r.try_get("id")?,
            alias: r.try_get("alias")?,
            version: r.try_get("version")?,
            base_url: r.try_get("base_url")?,
            credential_ref: r.try_get("credential_ref")?,
            prompt_rate: r.try_get("pr")?,
            completion_rate: r.try_get("cr")?,
            store: r.try_get("store_completions")?,
            marker: r.try_get("retention_ack_base_url")?,
        })
    })
    .collect()
}

#[derive(Clone)]
struct MemberRow {
    position: i16,
    credential_ref: String,
    enabled: bool,
}

#[derive(Clone)]
struct Group {
    id: String,
    revision: i32,
    updated_by: String,
    updated_at: String,
    members: Vec<MemberRow>,
}

impl Group {
    fn body(&self, company: &str, endpoint: &str) -> Value {
        json!({
            "id": self.id, "companyId": company, "endpointId": endpoint, "revision": self.revision,
            "members": self.members.iter().map(|m| json!({"position":m.position,
                "credentialRef":m.credential_ref,"enabled":m.enabled})).collect::<Vec<_>>(),
            "updatedBy": self.updated_by, "updatedAt": self.updated_at,
        })
    }
}

async fn group(tx: &mut Tx, company: &str, endpoint: &str) -> Result<Option<Group>, Problem> {
    let Some(row) = sqlx::query(concat!(
        "SELECT id::text AS id,revision,updated_by::text AS updated_by,",
        ts!("updated_at"),
        " AS updated_at FROM model_key_groups WHERE company_id=$1::text::uuid AND endpoint_id=$2::text::uuid"
    ))
    .bind(company)
    .bind(endpoint)
    .fetch_optional(&mut **tx)
    .await?
    else {
        return Ok(None);
    };
    let id: String = row.try_get("id")?;
    let revision: i32 = row.try_get("revision")?;
    let members = sqlx::query(
        "SELECT position,credential_ref,enabled FROM model_key_group_members
         WHERE group_id=$1::text::uuid AND group_revision=$2 ORDER BY position",
    )
    .bind(&id)
    .bind(revision)
    .fetch_all(&mut **tx)
    .await?
    .into_iter()
    .map(|r| {
        Ok(MemberRow {
            position: r.try_get("position")?,
            credential_ref: r.try_get("credential_ref")?,
            enabled: r.try_get("enabled")?,
        })
    })
    .collect::<Result<_, Problem>>()?;
    Ok(Some(Group {
        id,
        revision,
        updated_by: row.try_get("updated_by")?,
        updated_at: row.try_get("updated_at")?,
        members,
    }))
}

/// The current version and state of each referenced company secret (never its value).
async fn references(
    tx: &mut Tx,
    company: &str,
    refs: &[String],
) -> Result<HashMap<String, (i32, String)>, Problem> {
    let names: Vec<&str> = refs
        .iter()
        .filter_map(|r| r.strip_prefix("vault:"))
        .collect();
    let rows = sqlx::query(
        "SELECT name,version,status FROM tenant_secrets WHERE company_id=$1::text::uuid AND name=ANY($2)",
    )
    .bind(company)
    .bind(&names)
    .fetch_all(&mut **tx)
    .await?;
    rows.into_iter()
        .map(|r| {
            Ok((
                format!("vault:{}", r.try_get::<String, _>("name")?),
                (r.try_get("version")?, r.try_get("status")?),
            ))
        })
        .collect()
}

/// Latest attempt per reference of a group, with the rate-limit backoff it imposes now.
async fn latest_attempts(
    tx: &mut Tx,
    group: &str,
) -> Result<HashMap<String, (Value, Option<i64>)>, Problem> {
    let rows = sqlx::query(concat!(
        "SELECT DISTINCT ON (a.credential_ref) a.credential_ref,",
        attempt_json!(),
        " AS body,
           CASE WHEN a.disposition='rateLimited' AND a.retry_after_until > now()
             THEN extract(epoch FROM a.retry_after_until)::bigint END AS backoff
         FROM model_key_attempts a WHERE a.group_id=$1::text::uuid
         ORDER BY a.credential_ref,a.claimed_at DESC,a.sequence DESC"
    ))
    .bind(group)
    .fetch_all(&mut **tx)
    .await?;
    rows.into_iter()
        .map(|r| {
            Ok((
                r.try_get::<String, _>("credential_ref")?,
                (parse_json(r.try_get("body")?)?, r.try_get("backoff")?),
            ))
        })
        .collect()
}

/// The rate-limit backoff (Unix seconds) each reference of a group is in now, decided by its
/// latest attempt of a reviewed batch or of a run's call (0232 `auth.model_key_backoffs`).
pub(crate) async fn backoffs(tx: &mut Tx, group: &str) -> Result<HashMap<String, i64>, Problem> {
    let rows: Vec<(String, Option<i64>)> = sqlx::query_as(
        "SELECT credential_ref,extract(epoch FROM backoff_until)::bigint
           FROM auth.model_key_backoffs($1::text::uuid)",
    )
    .bind(group)
    .fetch_all(&mut **tx)
    .await?;
    Ok(rows
        .into_iter()
        .filter_map(|(r, b)| b.map(|b| (r, b)))
        .collect())
}

async fn now_epoch(tx: &mut Tx) -> Result<i64, Problem> {
    Ok(
        sqlx::query_scalar("SELECT extract(epoch FROM now())::bigint")
            .fetch_one(&mut **tx)
            .await?,
    )
}

/// One selectable reference, in group order (the hook worker callers use).
#[derive(Clone, Debug)]
pub(crate) struct Reference {
    pub(crate) group_id: String,
    pub(crate) group_revision: i32,
    pub(crate) position: i16,
    pub(crate) credential_ref: String,
}

/// The references a call through this endpoint tries now, in order: enabled members not in a
/// rate-limit backoff. `None` when the endpoint has no key group (its single `credential_ref`
/// path applies unchanged). An empty list means no reference may be tried now.
pub(crate) async fn ordered_references(
    tx: &mut Tx,
    company: &str,
    endpoint: &str,
) -> Result<Option<Vec<Reference>>, Problem> {
    let Some(g) = group(tx, company, endpoint).await? else {
        return Ok(None);
    };
    let backoff = backoffs(tx, &g.id).await?;
    let now = now_epoch(tx).await?;
    let members: Vec<key_group::Member> = g
        .members
        .iter()
        .map(|m| key_group::Member {
            position: m.position as u8,
            enabled: m.enabled,
            backoff_until: backoff.get(&m.credential_ref).copied(),
        })
        .collect();
    Ok(Some(
        key_group::order(&members, now)
            .into_iter()
            .filter_map(|p| g.members.iter().find(|m| m.position == i16::from(p)))
            .map(|m| Reference {
                group_id: g.id.clone(),
                group_revision: g.revision,
                position: m.position,
                credential_ref: m.credential_ref.clone(),
            })
            .collect(),
    ))
}

/// Why a member's latest attempt no longer describes the reference as configured now.
fn stale_reason(
    attempt: &Value,
    endpoint: &Endpoint,
    reference: Option<&(i32, String)>,
) -> Option<&'static str> {
    if attempt["endpointVersion"] != json!(endpoint.version) {
        return Some("The endpoint changed after this check.");
    }
    match reference {
        None => Some("The secret no longer exists in this company."),
        Some((v, _)) if attempt["credentialRevision"] != json!(v) => {
            Some("The credential changed after this check.")
        }
        _ => None,
    }
}

fn model_ok(s: &str) -> bool {
    (1..=100).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:/-".contains(&b))
}

async fn item(
    tx: &mut Tx,
    company: &str,
    e: &Endpoint,
    allowed: &[String],
) -> Result<Value, Problem> {
    let destination = crate::resources::model_capabilities::endpoint_url(&e.base_url, "models")
        .map(|u| crate::resources::model_capabilities::destination_origin(&u));
    let g = group(tx, company, &e.id).await?;
    let prefix = format!("openai-compatible:{}:", e.alias);
    let mut members = Vec::new();
    let mut discovery = Value::Null;
    let mut batches = Vec::new();
    let mut in_flight = false;
    if let Some(g) = &g {
        let refs: Vec<String> = g.members.iter().map(|m| m.credential_ref.clone()).collect();
        let state = references(tx, company, &refs).await?;
        let latest = latest_attempts(tx, &g.id).await?;
        let backoff = backoffs(tx, &g.id).await?;
        let now = now_epoch(tx).await?;
        for m in &g.members {
            let r = state.get(&m.credential_ref);
            let last = latest.get(&m.credential_ref);
            let member = key_group::Member {
                position: m.position as u8,
                enabled: m.enabled,
                backoff_until: backoff.get(&m.credential_ref).copied(),
            };
            let stale = last.and_then(|(a, _)| stale_reason(a, e, r));
            members.push(json!({
                "position": m.position,
                "credentialRef": m.credential_ref,
                "enabled": m.enabled,
                "reference": match r {
                    Some((v, s)) => json!({"state": if s == "active" {"active"} else {"revoked"}, "revision": v}),
                    None => json!({"state":"missing","revision":null}),
                },
                "selection": {"eligible": key_group::excluded(&member, now).is_none(),
                    "excludedBy": key_group::excluded(&member, now)},
                "health": {"latest": last.map(|(a, _)| a.clone()), "current": last.is_some() && stale.is_none(),
                    "staleReason": stale},
            }));
        }
        let raw: Option<String> = sqlx::query_scalar(concat!(
            "SELECT ",
            attempt_json!(),
            " FROM model_key_attempts a WHERE a.group_id=$1::text::uuid AND a.operation='discover'
               AND a.disposition='ok' ORDER BY a.finished_at DESC,a.id LIMIT 1"
        ))
        .bind(&g.id)
        .fetch_optional(&mut **tx)
        .await?;
        if let Some(raw) = raw {
            let a = parse_json(raw)?;
            let current = a["endpointVersion"] == json!(e.version);
            discovery = json!({"attempt": a, "current": current,
                "staleReason": if current { Value::Null } else { json!("The endpoint changed after this discovery.") }});
        }
        let rows: Vec<String> = sqlx::query_scalar(concat!(
            "SELECT ",
            batch_json!(),
            " FROM model_key_batches b WHERE b.group_id=$1::text::uuid ORDER BY b.created_at DESC,b.id LIMIT 5"
        ))
        .bind(&g.id)
        .fetch_all(&mut **tx)
        .await?;
        for raw in rows {
            let b = parse_json(raw)?;
            in_flight |= b["pending"] == "inFlight";
            batches.push(b);
        }
    }
    // Named models of this endpoint: discovered, allowed by policy or declared. Each fact apart.
    let discovered: Vec<String> = discovery["attempt"]["observedModels"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();
    let declared: Vec<String> = sqlx::query_scalar(
        "SELECT DISTINCT route FROM model_capability_declarations WHERE company_id=$1::text::uuid AND starts_with(route,$2)",
    )
    .bind(company)
    .bind(&prefix)
    .fetch_all(&mut **tx)
    .await?;
    let mut names: Vec<String> = discovered
        .iter()
        .cloned()
        .chain(
            allowed
                .iter()
                .chain(&declared)
                .filter_map(|r| r.strip_prefix(prefix.as_str()).map(str::to_owned)),
        )
        .filter(|m| model_ok(m))
        .collect();
    names.sort_unstable();
    names.dedup();
    names.truncate(key_group::MAX_MODELS);
    let routes: Vec<String> = names.iter().map(|m| e.route(m)).collect();
    let facts = crate::resources::model_capabilities::route_facts(tx, company, &routes).await?;
    let (p, c) = e.rates();
    let models: Vec<Value> = names
        .iter()
        .zip(&routes)
        .map(|(m, r)| {
            let f = facts.get(r).cloned().unwrap_or(Value::Null);
            json!({"model": m, "route": r, "discovered": discovered.contains(m),
                "declared": f["declared"], "allowed": f["allowed"],
                "qualifiedOperations": f["qualifiedOperations"], "eligibleOperations": f["eligibleOperations"],
                "chatProbeMaxMicros": aicos_models::capability::max_charge(m, aicos_models::capability::Operation::Chat, p, c)})
        })
        .collect();
    Ok(json!({
        "endpoint": {"id": e.id, "alias": e.alias, "version": e.version, "destination": destination,
            "legacyCredentialRef": e.credential_ref, "storage": e.storage()},
        "group": g.as_ref().map(|g| g.body(company, &e.id)),
        "members": members,
        "discovery": discovery,
        "models": models,
        "quote": {"destination": destination, "location": {"kind":"platform"}, "storage": e.storage(),
            "maxConcurrency": key_group::MAX_CONCURRENCY, "outputTokenBound": aicos_models::capability::OUTPUT_BOUND,
            "maxTotalMicros": send::MAX_TOTAL},
        "inFlight": in_flight,
        "recentBatches": batches,
    }))
}

fn allowed_routes(policy: &Value) -> Vec<String> {
    policy["allowedModelRoutes"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default()
}

async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    headers: HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "run.read").await?;
        let company = uuid_param("companyId", &company)?;
        ensure_company(&mut ctx.tx, &company).await?;
        let policy = runtime_config::policy(&mut ctx.tx, &company).await?;
        let allowed = allowed_routes(&policy);
        let mut items = Vec::new();
        for e in endpoints(&mut ctx.tx, &company, None).await? {
            items.push(item(&mut ctx.tx, &company, &e, &allowed).await?);
        }
        ctx.tx.commit().await?;
        Ok::<_, Problem>(
            Entity(
                json!({"companyId": company, "policyVersion": policy["version"], "items": items}),
            )
            .into_response(),
        )
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// A batch with its attempts, in sequence order, and the reference a rotating call selected.
async fn batch_body(tx: &mut Tx, company: &str, batch: &str) -> Result<Value, Problem> {
    let raw: String = sqlx::query_scalar(concat!(
        "SELECT ",
        batch_json!(),
        " FROM model_key_batches b WHERE b.id=$1::text::uuid AND b.company_id=$2::text::uuid"
    ))
    .bind(batch)
    .bind(company)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(Problem::Missing)?;
    let mut body = parse_json(raw)?;
    let attempts: Vec<String> = sqlx::query_scalar(concat!(
        "SELECT ",
        attempt_json!(),
        " FROM model_key_attempts a WHERE a.batch_id=$1::text::uuid ORDER BY a.sequence"
    ))
    .bind(batch)
    .fetch_all(&mut **tx)
    .await?;
    let attempts: Vec<Value> = attempts
        .into_iter()
        .map(parse_json)
        .collect::<Result<_, _>>()?;
    body["selected"] = attempts
        .iter()
        .find(|a| a["disposition"] == "ok" && a["operation"] == "chat")
        .map_or(Value::Null, |a| {
            json!({"position": a["position"], "credentialRef": a["credentialRef"],
                "credentialRevision": a["credentialRevision"], "attemptId": a["id"]})
        });
    body["attempts"] = json!(attempts);
    Ok(body)
}

async fn batch_read(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((company, batch)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "run.read").await?;
        let company = uuid_param("companyId", &company)?;
        let batch = uuid_param("batchId", &batch)?;
        ensure_company(&mut ctx.tx, &company).await?;
        let body = batch_body(&mut ctx.tx, &company, &batch).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(body).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

async fn attempt_read(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((company, attempt)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "run.read").await?;
        let company = uuid_param("companyId", &company)?;
        let attempt = uuid_param("attemptId", &attempt)?;
        ensure_company(&mut ctx.tx, &company).await?;
        let raw: String = sqlx::query_scalar(concat!(
            "SELECT ",
            attempt_json!(),
            " FROM model_key_attempts a WHERE a.id=$1::text::uuid AND a.company_id=$2::text::uuid"
        ))
        .bind(&attempt)
        .bind(&company)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(parse_json(raw)?).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn endpoint() -> Endpoint {
        Endpoint {
            id: "e".into(),
            alias: "acme".into(),
            version: 3,
            base_url: "https://api.example.com/v1".into(),
            credential_ref: None,
            prompt_rate: 0,
            completion_rate: 0,
            store: false,
            marker: None,
        }
    }

    #[test]
    fn storage_terms_follow_the_consent_marker() {
        let mut e = endpoint();
        assert_eq!(e.storage(), "off");
        e.store = true;
        assert_eq!(e.storage(), "unacknowledged");
        e.marker = Some("https://other.example.com/v1".into());
        assert_eq!(e.storage(), "unacknowledged");
        e.marker = Some(e.base_url.clone());
        assert_eq!(e.storage(), "acknowledged");
        assert_eq!(e.route("gpt-x"), "openai-compatible:acme:gpt-x");
    }

    #[test]
    fn health_goes_stale_with_endpoint_or_credential_drift() {
        let e = endpoint();
        let a = json!({"endpointVersion":3,"credentialRevision":2});
        assert_eq!(stale_reason(&a, &e, Some(&(2, "active".into()))), None);
        assert!(stale_reason(&a, &e, Some(&(3, "active".into()))).is_some());
        assert!(stale_reason(&a, &e, None).is_some());
        let old = json!({"endpointVersion":2,"credentialRevision":2});
        assert!(stale_reason(&old, &e, Some(&(2, "active".into()))).is_some());
    }

    #[test]
    fn model_names_are_conservative() {
        assert!(model_ok("gpt-4o"));
        assert!(model_ok("org/model:v1"));
        assert!(!model_ok(""));
        assert!(!model_ok("has space"));
        assert!(!model_ok(&"x".repeat(101)));
    }
}
