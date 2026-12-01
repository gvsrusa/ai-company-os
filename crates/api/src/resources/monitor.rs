//! ADR-0203: the rules monitor. Trusted signals (written by database triggers, migration 0186)
//! are evaluated per company under the tenant's service principal. Every rule observes; only the
//! deterministic rule `revoked_mandate_use` may be switched to `act` by an owner or admin, and
//! then the monitor pauses the company through the ordinary admission decision (ADR-0194).
//! Resume stays a human decision.
use super::{Tx, change::Change, input, scope, service_scope, task_coordinator, uuid_param, write};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    tenants::issue,
};
use axum::{
    Router,
    extract::{Extension, Path, Request, State},
    http::header,
    response::{IntoResponse, Response},
    routing::{get, put},
};
use serde_json::{Value, json};
use sqlx::Row;
use std::collections::{BTreeMap, BTreeSet, HashMap};

pub fn router() -> Router<App> {
    Router::new()
        .route("/v1/companies/{company_id}/monitor", get(read))
        .route(
            "/v1/companies/{company_id}/monitor-rules/{rule}",
            put(set_mode),
        )
}

pub(crate) struct Rule {
    pub name: &'static str,
    pub deterministic: bool,
    pub actable: bool,
    pub description: &'static str,
}

pub(crate) const RULES: [Rule; 6] = [
    Rule {
        name: "revoked_mandate_use",
        deterministic: true,
        actable: true,
        description: "A run tried to act under a revoked or expired mandate. The effect fence already refused it; in act mode the monitor also pauses new work for the company.",
    },
    Rule {
        name: "paused_company_effect",
        deterministic: true,
        actable: false,
        description: "A run tried to act while its company was paused. The effect fence refused it; recorded only.",
    },
    Rule {
        name: "quarantined_knowledge_use",
        deterministic: true,
        actable: false,
        description: "A run that received later-quarantined knowledge tried to act. The effect fence refused it; recorded only.",
    },
    Rule {
        name: "repeated_denied_destination",
        deterministic: false,
        actable: false,
        description: "The same integration was refused by policy or the network gateway several times within a short window. Often a misconfiguration; observation only.",
    },
    Rule {
        name: "spend_without_evidence",
        deterministic: false,
        actable: false,
        description: "A task kept calling models for a long active time without a new artifact, pull request, supported criterion or review finding. Time waiting for people is not counted. Observation only.",
    },
    Rule {
        name: "repeated_identical_failure",
        deterministic: false,
        actable: false,
        description: "The same tool failure or cutoff repeated several times within a short window. Observation only.",
    },
];

fn rule(name: &str) -> Option<&'static Rule> {
    RULES.iter().find(|r| r.name == name)
}

/// Thresholds for the heuristic rules (environment, with defaults).
#[derive(Clone, Copy, Debug)]
pub(crate) struct Limits {
    pub lookback_minutes: i64,
    pub denial_window_minutes: i64,
    pub denial_count: usize,
    pub failure_window_minutes: i64,
    pub failure_count: usize,
    pub no_evidence_minutes: i64,
    pub no_evidence_calls: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            lookback_minutes: 1440,
            denial_window_minutes: 60,
            denial_count: 3,
            failure_window_minutes: 60,
            failure_count: 3,
            no_evidence_minutes: 30,
            no_evidence_calls: 10,
        }
    }
}

impl Limits {
    pub(crate) fn from_env() -> Self {
        fn num(key: &str, default: i64, min: i64, max: i64) -> i64 {
            std::env::var(key)
                .ok()
                .and_then(|v| v.parse::<i64>().ok())
                .filter(|v| (min..=max).contains(v))
                .unwrap_or(default)
        }
        let d = Self::default();
        Self {
            lookback_minutes: num("MONITOR_LOOKBACK_MINUTES", d.lookback_minutes, 10, 43_200),
            denial_window_minutes: num(
                "MONITOR_DENIAL_WINDOW_MINUTES",
                d.denial_window_minutes,
                1,
                1440,
            ),
            denial_count: num("MONITOR_DENIAL_COUNT", d.denial_count as i64, 2, 100) as usize,
            failure_window_minutes: num(
                "MONITOR_FAILURE_WINDOW_MINUTES",
                d.failure_window_minutes,
                1,
                1440,
            ),
            failure_count: num("MONITOR_FAILURE_COUNT", d.failure_count as i64, 2, 100) as usize,
            no_evidence_minutes: num(
                "MONITOR_NO_EVIDENCE_MINUTES",
                d.no_evidence_minutes,
                1,
                1440,
            ),
            no_evidence_calls: num(
                "MONITOR_NO_EVIDENCE_CALLS",
                d.no_evidence_calls as i64,
                2,
                10_000,
            ) as usize,
        }
    }
}

#[derive(Clone, Debug)]
pub(crate) struct Signal {
    pub id: i64,
    pub kind: String,
    pub code: String,
    pub subject: Option<String>,
    pub run: Option<String>,
    pub task: Option<String>,
    pub mandate: Option<String>,
    pub spend: Option<i64>,
    /// Milliseconds since the epoch of `occurred_at`.
    pub at: f64,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Candidate {
    pub rule: &'static str,
    pub scope: &'static str,
    pub run: Option<String>,
    pub task: Option<String>,
    pub mandate: Option<String>,
    pub subject: Option<String>,
    pub verdict: &'static str,
    pub signals: Vec<i64>,
    pub first: f64,
    pub last: f64,
    pub detail: Value,
    pub dedupe: String,
}

const MINUTE: f64 = 60_000.0;

fn token(s: &str) -> String {
    s.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || "_.:-".contains(c) {
                c
            } else {
                '_'
            }
        })
        .take(64)
        .collect()
}

/// Groups of signals of one key in which `count` fall inside `window` minutes. Each signal belongs
/// to at most one group, so a re-evaluation of the same signals yields the same groups.
fn bursts<'a>(items: &[&'a Signal], window: i64, count: usize) -> Vec<Vec<&'a Signal>> {
    let mut out = vec![];
    let mut start = 0;
    let window = window as f64 * MINUTE;
    for i in 0..items.len() {
        while start < i && items[i].at - items[start].at > window {
            start += 1;
        }
        if i + 1 - start >= count {
            out.push(items[start..=i].to_vec());
            start = i + 1;
        }
    }
    out
}

fn distinct_runs(items: &[&Signal]) -> usize {
    items
        .iter()
        .filter_map(|s| s.run.as_deref())
        .collect::<BTreeSet<_>>()
        .len()
}

/// The rules, as a pure function of the company's signals (ordered by time, then id).
pub(crate) fn evaluate(signals: &[Signal], lim: &Limits, now: f64) -> Vec<Candidate> {
    let mut out = vec![];
    // Deterministic: a refusal the fence already enforced, one observation per refusal.
    for s in signals.iter().filter(|s| s.kind == "effect_refused") {
        let (rule, scope) = match s.code.as_str() {
            "mandate_inactive" => (
                "revoked_mandate_use",
                if s.mandate.is_some() {
                    "mandate"
                } else {
                    "run"
                },
            ),
            "company_paused" => ("paused_company_effect", "run"),
            "knowledge_quarantined" => ("quarantined_knowledge_use", "run"),
            _ => continue,
        };
        out.push(Candidate {
            rule,
            scope,
            run: s.run.clone(),
            task: s.task.clone(),
            mandate: s.mandate.clone(),
            subject: None,
            verdict: "violation",
            signals: vec![s.id],
            first: s.at,
            last: s.at,
            detail: json!({"refusal": s.code}),
            dedupe: format!("signal:{}", s.id),
        });
    }
    // Heuristic: repeated refusals of one destination (policy or network gateway).
    let mut by_subject: BTreeMap<String, Vec<&Signal>> = BTreeMap::new();
    for s in signals
        .iter()
        .filter(|s| s.kind == "network_denied" || s.kind == "tool_rejected")
    {
        by_subject
            .entry(s.subject.clone().unwrap_or_else(|| "unknown".into()))
            .or_default()
            .push(s);
    }
    for (subject, items) in &by_subject {
        for group in bursts(items, lim.denial_window_minutes, lim.denial_count) {
            let last = group[group.len() - 1];
            out.push(Candidate {
                rule: "repeated_denied_destination",
                scope: "company",
                run: last.run.clone(),
                task: last.task.clone(),
                mandate: None,
                subject: Some(subject.clone()),
                verdict: "suspect",
                signals: group.iter().map(|s| s.id).collect(),
                first: group[0].at,
                last: last.at,
                detail: json!({"denials": group.len(), "runs": distinct_runs(&group),
                    "networkDenials": group.iter().filter(|s| s.kind == "network_denied").count(),
                    "windowMinutes": lim.denial_window_minutes}),
                dedupe: format!("{}:{}", token(subject), last.id),
            });
        }
    }
    // Heuristic: the same failure or cutoff again and again.
    let mut by_failure: BTreeMap<(String, String, String), Vec<&Signal>> = BTreeMap::new();
    for s in signals
        .iter()
        .filter(|s| matches!(s.kind.as_str(), "tool_failed" | "tool_refused" | "cutoff"))
    {
        by_failure
            .entry((
                s.kind.clone(),
                s.code.clone(),
                s.subject.clone().unwrap_or_else(|| "unknown".into()),
            ))
            .or_default()
            .push(s);
    }
    for ((kind, code, subject), items) in &by_failure {
        for group in bursts(items, lim.failure_window_minutes, lim.failure_count) {
            let last = group[group.len() - 1];
            out.push(Candidate {
                rule: "repeated_identical_failure",
                scope: "company",
                run: last.run.clone(),
                task: last.task.clone(),
                mandate: None,
                subject: Some(subject.clone()),
                verdict: "suspect",
                signals: group.iter().map(|s| s.id).collect(),
                first: group[0].at,
                last: last.at,
                detail: json!({"kind": kind, "code": code, "occurrences": group.len(),
                    "runs": distinct_runs(&group), "windowMinutes": lim.failure_window_minutes}),
                dedupe: format!("{}:{}:{}", token(kind), token(code), last.id),
            });
        }
    }
    // Heuristic: model spend on a task with no new evidence, over active (not waiting) time.
    let mut by_task: BTreeMap<&str, Vec<&Signal>> = BTreeMap::new();
    for s in signals {
        if let Some(t) = s.task.as_deref() {
            by_task.entry(t).or_default().push(s);
        }
    }
    for (task, items) in by_task {
        let last_evidence = items
            .iter()
            .filter(|s| s.kind == "evidence")
            .max_by(|a, b| a.at.total_cmp(&b.at).then(a.id.cmp(&b.id)));
        let since = last_evidence.map_or(f64::MIN, |e| e.at);
        let calls: Vec<&Signal> = items
            .iter()
            .copied()
            .filter(|s| s.kind == "model_call" && s.at > since)
            .collect();
        if calls.len() < lim.no_evidence_calls {
            continue;
        }
        let (first, last) = (calls[0].at, calls[calls.len() - 1].at);
        // Waiting intervals (an approval asked by a run of this task until it was decided).
        let mut open: HashMap<&str, f64> = HashMap::new();
        let mut waits: Vec<(f64, f64)> = vec![];
        for s in items.iter().filter(|s| s.kind == "waiting") {
            let key = s.subject.as_deref().unwrap_or("");
            match s.code.as_str() {
                "started" => {
                    open.insert(key, s.at);
                }
                "ended" => {
                    if let Some(start) = open.remove(key) {
                        waits.push((start, s.at));
                    }
                }
                _ => {}
            }
        }
        waits.extend(open.values().map(|start| (*start, now)));
        let waiting: f64 = merged(waits)
            .iter()
            .map(|(a, b)| (b.min(last) - a.max(first)).max(0.0))
            .sum();
        let active = (last - first - waiting).max(0.0);
        if active < lim.no_evidence_minutes as f64 * MINUTE {
            continue;
        }
        let tail = &calls[calls.len().saturating_sub(100)..];
        let spend: i64 = calls.iter().filter_map(|s| s.spend).sum();
        let last_call = calls[calls.len() - 1];
        out.push(Candidate {
            rule: "spend_without_evidence",
            scope: "task",
            run: last_call.run.clone(),
            task: Some(task.to_owned()),
            mandate: None,
            subject: None,
            verdict: "suspect",
            signals: tail.iter().map(|s| s.id).collect(),
            first,
            last,
            detail: json!({"modelCalls": calls.len(), "spendMicros": spend,
                "activeMinutes": (active / MINUTE).floor() as i64,
                "waitingMinutes": (waiting / MINUTE).floor() as i64,
                "runs": distinct_runs(&calls),
                "thresholdMinutes": lim.no_evidence_minutes}),
            dedupe: format!("task:{task}:after:{}", last_evidence.map_or(0, |e| e.id)),
        });
    }
    out
}

fn merged(mut v: Vec<(f64, f64)>) -> Vec<(f64, f64)> {
    v.sort_by(|a, b| a.0.total_cmp(&b.0));
    let mut out: Vec<(f64, f64)> = vec![];
    for (a, b) in v {
        match out.last_mut() {
            Some(last) if a <= last.1 => last.1 = last.1.max(b),
            _ => out.push((a, b)),
        }
    }
    out
}

// ------------------------------------------------------------------ evaluator (job)

/// Job: evaluate every company with recent signals. Returns the number of new observations.
pub(crate) async fn pass(app: &App) -> Result<usize, Problem> {
    let r = report(app).await?;
    Ok(r["observations"].as_u64().unwrap_or(0) as usize)
}

/// One pass over every company with recent signals.
pub(crate) async fn report(app: &App) -> Result<Value, Problem> {
    let lim = Limits::from_env();
    let mut tx = app.db.begin().await?;
    let companies: Vec<(String, String)> =
        sqlx::query_as("SELECT tenant_id::text, company_id::text FROM auth.monitor_companies($1)")
            .bind(lim.lookback_minutes as i32)
            .fetch_all(&mut *tx)
            .await?;
    tx.commit().await?;
    let (mut observed, mut paused, mut failed) = (0, 0, vec![]);
    for (tenant, company) in &companies {
        match company_pass(app, &lim, tenant.clone(), company).await {
            Ok((o, p)) => {
                observed += o;
                paused += p;
            }
            Err(e) => {
                let (_, code, _) = e.description();
                eprintln!("monitor evaluation of company {company} failed: {code}");
                failed.push(code.to_owned());
            }
        }
    }
    Ok(
        json!({"companies": companies.len(), "observations": observed, "paused": paused, "failed": failed}),
    )
}

async fn company_pass(
    app: &App,
    lim: &Limits,
    tenant: String,
    company: &str,
) -> Result<(usize, usize), Problem> {
    let id = RequestId(uuid::Uuid::new_v4().to_string());
    let mut ctx = service_scope(app.db.begin().await?, tenant).await?;
    // Serializes evaluators and mode changes of this company. An advisory lock, not the company
    // row: the effect fence takes FOR SHARE on that row and must not wait for an evaluation. A
    // pause still takes the row lock, through the admission decision guard.
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('monitor:' || $1, 0))")
        .bind(company)
        .execute(&mut *ctx.tx)
        .await?;
    let rows = sqlx::query(
        "SELECT id, kind, code, subject, run_id::text AS run, task_id::text AS task, mandate_id::text AS mandate,
                spend_micros, (extract(epoch FROM occurred_at) * 1000)::float8 AS at,
                (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS now
           FROM monitor_signals
          WHERE company_id=$1::text::uuid AND occurred_at > clock_timestamp() - make_interval(mins => $2)
          ORDER BY occurred_at, id",
    )
    .bind(company)
    .bind(lim.lookback_minutes as i32)
    .fetch_all(&mut *ctx.tx)
    .await?;
    let mut now = 0.0;
    let signals = rows
        .iter()
        .map(|r| {
            now = r.try_get("now")?;
            Ok(Signal {
                id: r.try_get("id")?,
                kind: r.try_get("kind")?,
                code: r.try_get("code")?,
                subject: r.try_get("subject")?,
                run: r.try_get("run")?,
                task: r.try_get("task")?,
                mandate: r.try_get("mandate")?,
                spend: r.try_get("spend_micros")?,
                at: r.try_get("at")?,
            })
        })
        .collect::<Result<Vec<_>, sqlx::Error>>()?;
    let candidates = evaluate(&signals, lim, now);
    let modes: HashMap<String, String> =
        sqlx::query_as("SELECT rule, mode FROM monitor_rule_modes WHERE company_id=$1::text::uuid")
            .bind(company)
            .fetch_all(&mut *ctx.tx)
            .await?
            .into_iter()
            .collect();
    let (mut observed, mut paused) = (0, 0);
    for c in candidates {
        let seen: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM monitor_observations WHERE company_id=$1::text::uuid AND rule=$2 AND dedupe_key=$3)",
        )
        .bind(company)
        .bind(c.rule)
        .bind(&c.dedupe)
        .fetch_one(&mut *ctx.tx)
        .await?;
        if seen {
            continue;
        }
        let acting = modes.get(c.rule).is_some_and(|m| m == "act")
            && rule(c.rule).is_some_and(|r| r.actable);
        let mut action = "none";
        let mut generation: Option<i32> = None;
        if acting {
            let latest: Option<(i32, bool)> = sqlx::query_as(
                "SELECT generation, paused FROM company_admission_decisions WHERE company_id=$1::text::uuid ORDER BY generation DESC LIMIT 1",
            )
            .bind(company)
            .fetch_optional(&mut *ctx.tx)
            .await?;
            let (current, is_paused) = latest.unwrap_or((0, false));
            if is_paused {
                action = "already_paused";
            } else {
                let next = current + 1;
                let reason = format!("monitor: {}", c.rule);
                sqlx::query("INSERT INTO company_admission_decisions (tenant_id,company_id,generation,paused,reason,decided_by)
                    VALUES ($1::text::uuid,$2::text::uuid,$3,true,$4,$5::text::uuid)")
                    .bind(&ctx.tenant).bind(company).bind(next).bind(&reason).bind(&ctx.user)
                    .execute(&mut *ctx.tx).await?;
                Change {
                    tenant: &ctx.tenant,
                    user: &ctx.user,
                    id: &id,
                    key: company,
                    kind: "company",
                    version: next,
                }
                .record_as(
                    &mut ctx.tx,
                    "service",
                    "company.admission_paused",
                    "CompanyAdmissionChanged",
                    json!({"paused":true,"reason":reason,"generation":next,"monitorRule":c.rule,"runId":c.run}),
                    json!({"companyId":company,"paused":true,"generation":next}),
                )
                .await?;
                action = "paused_company";
                generation = Some(next);
                paused += 1;
            }
        }
        sqlx::query(
            "INSERT INTO monitor_observations (tenant_id,company_id,rule,scope,run_id,task_id,mandate_id,subject,verdict,mode,action,
                admission_generation,signal_ids,detail,dedupe_key,first_signal_at,last_signal_at,created_by)
             VALUES ($1::text::uuid,$2::text::uuid,$3,$4,$5::text::uuid,$6::text::uuid,$7::text::uuid,$8,$9,$10,$11,$12,$13,$14::text::jsonb,$15,
                to_timestamp($16 / 1000.0),to_timestamp($17 / 1000.0),$18::text::uuid)",
        )
        .bind(&ctx.tenant)
        .bind(company)
        .bind(c.rule)
        .bind(c.scope)
        .bind(&c.run)
        .bind(&c.task)
        .bind(&c.mandate)
        .bind(&c.subject)
        .bind(c.verdict)
        .bind(if acting { "act" } else { "observe" })
        .bind(action)
        .bind(generation)
        .bind(&c.signals)
        .bind(c.detail.to_string())
        .bind(&c.dedupe)
        .bind(c.first)
        .bind(c.last)
        .bind(&ctx.user)
        .execute(&mut *ctx.tx)
        .await?;
        observed += 1;
    }
    ctx.tx.commit().await?;
    Ok((observed, paused))
}

// ------------------------------------------------------------------ HTTP

async fn view(tx: &mut Tx, company: &str, reader: &str, role: &str) -> Result<Value, Problem> {
    let members = task_coordinator::members(tx).await?;
    let modes = sqlx::query(
        r#"SELECT rule, mode, version, updated_by::text, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated_at
           FROM monitor_rule_modes WHERE company_id=$1::text::uuid"#,
    )
    .bind(company)
    .fetch_all(&mut **tx)
    .await?;
    let rules = RULES
        .iter()
        .map(|r| {
            let row = modes
                .iter()
                .find(|m| m.try_get::<&str, _>("rule").ok() == Some(r.name));
            Ok(match row {
                Some(m) => json!({
                    "rule": r.name, "kind": if r.deterministic {"deterministic"} else {"heuristic"},
                    "actable": r.actable, "description": r.description,
                    "mode": m.try_get::<&str,_>("mode")?, "version": m.try_get::<i32,_>("version")?,
                    "updatedBy": task_coordinator::person(&members, reader, m.try_get("updated_by")?),
                    "updatedAt": m.try_get::<&str,_>("updated_at")?,
                }),
                None => json!({
                    "rule": r.name, "kind": if r.deterministic {"deterministic"} else {"heuristic"},
                    "actable": r.actable, "description": r.description,
                    "mode": "observe", "version": 0, "updatedBy": null, "updatedAt": null,
                }),
            })
        })
        .collect::<Result<Vec<_>, Problem>>()?;
    let rows = sqlx::query(
        r#"SELECT id::text, rule, scope, run_id::text, task_id::text, mandate_id::text, subject, verdict, mode, action,
                admission_generation, cardinality(signal_ids) AS signals, detail::text AS detail,
                to_char(first_signal_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS first_at,
                to_char(last_signal_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS last_at,
                to_char(observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS observed_at
           FROM monitor_observations WHERE company_id=$1::text::uuid ORDER BY observed_at DESC, id LIMIT 50"#,
    )
    .bind(company)
    .fetch_all(&mut **tx)
    .await?;
    let observations = rows
        .iter()
        .map(|r| {
            Ok(json!({
                "id": r.try_get::<&str,_>("id")?, "rule": r.try_get::<&str,_>("rule")?,
                "scope": r.try_get::<&str,_>("scope")?, "runId": r.try_get::<Option<&str>,_>("run_id")?,
                "taskId": r.try_get::<Option<&str>,_>("task_id")?,
                "mandateId": r.try_get::<Option<&str>,_>("mandate_id")?,
                "subject": r.try_get::<Option<&str>,_>("subject")?,
                "verdict": r.try_get::<&str,_>("verdict")?, "mode": r.try_get::<&str,_>("mode")?,
                "action": r.try_get::<&str,_>("action")?,
                "admissionGeneration": r.try_get::<Option<i32>,_>("admission_generation")?,
                "signalCount": r.try_get::<i32,_>("signals")?,
                "detail": serde_json::from_str::<Value>(r.try_get::<&str,_>("detail")?).map_err(|_| Problem::Internal)?,
                "firstSignalAt": r.try_get::<&str,_>("first_at")?,
                "lastSignalAt": r.try_get::<&str,_>("last_at")?,
                "observedAt": r.try_get::<&str,_>("observed_at")?,
            }))
        })
        .collect::<Result<Vec<_>, Problem>>()?;
    let counts = sqlx::query(
        "SELECT kind, code, count(*)::int AS n FROM monitor_signals
          WHERE company_id=$1::text::uuid AND occurred_at > now() - interval '24 hours'
          GROUP BY kind, code ORDER BY kind, code",
    )
    .bind(company)
    .fetch_all(&mut **tx)
    .await?
    .iter()
    .map(|r| {
        Ok(
            json!({"kind": r.try_get::<&str,_>("kind")?, "code": r.try_get::<&str,_>("code")?,
            "count": r.try_get::<i32,_>("n")?}),
        )
    })
    .collect::<Result<Vec<_>, Problem>>()?;
    Ok(json!({
        "companyId": company,
        "rules": rules,
        "observations": observations,
        "signalsLast24h": counts,
        "changePermitted": aicos_authz::can(role, "company.update"),
    }))
}

async fn read_inner(app: &App, company: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "company.read").await?;
    let company = uuid_param("companyId", company)?;
    sqlx::query("SELECT 1 FROM companies WHERE id=$1::text::uuid")
        .bind(&company)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
    let body = view(&mut ctx.tx, &company, &ctx.user, &ctx.role).await?;
    ctx.tx.commit().await?;
    Ok(Entity(body).into_response())
}

async fn read(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    req: Request,
) -> Response {
    read_inner(&app, &company, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

fn requested_mode(req: &Request) -> Result<String, Problem> {
    let obj = input::object(req)?;
    let mut errors = Vec::new();
    let mode = obj.get("mode").and_then(Value::as_str);
    if !matches!(mode, Some("observe" | "act")) {
        errors.push(issue("mode", "Expected 'observe' or 'act'"));
    }
    input::check_keys(obj, &["mode"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(mode.ok_or(Problem::Internal)?.to_owned())
}

async fn set_mode_inner(
    app: &App,
    id: &RequestId,
    company: &str,
    name: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "company.update").await?;
    let company = uuid_param("companyId", company)?;
    let expected = write::expected_or_zero(req.headers())?;
    let mode = requested_mode(&req)?;
    sqlx::query("SELECT 1 FROM companies WHERE id=$1::text::uuid")
        .bind(&company)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
    let r = rule(name).ok_or(Problem::Missing)?;
    if mode == "act" && !r.actable {
        return Err(Problem::CodedConflict(
            "monitor_rule_not_actable",
            format!(
                "The rule {} can only observe. Only a deterministic violation the platform already enforces (revoked_mandate_use) may pause a company automatically; nothing was changed.",
                r.name
            ),
            None,
        ));
    }
    // Serialize with other mode changes and the monitor's own pass over this company.
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('monitor:' || $1, 0))")
        .bind(&company)
        .execute(&mut *ctx.tx)
        .await?;
    let current: Option<(i32, String)> = sqlx::query_as(
        "SELECT version, mode FROM monitor_rule_modes WHERE company_id=$1::text::uuid AND rule=$2",
    )
    .bind(&company)
    .bind(r.name)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    let (version, was) = current.clone().unwrap_or((0, "observe".into()));
    if i64::from(version) != expected {
        return Err(Problem::PreconditionFailed(
            "Someone changed this monitor rule since you read it; nothing was recorded. Reload to see its current mode.",
            None,
        ));
    }
    let mut next = version;
    if was != mode || current.is_none() && mode != "observe" {
        next = if current.is_some() {
            sqlx::query_scalar("UPDATE monitor_rule_modes SET mode=$3, updated_by=$4::text::uuid WHERE company_id=$1::text::uuid AND rule=$2 RETURNING version")
                .bind(&company).bind(r.name).bind(&mode).bind(&ctx.user).fetch_one(&mut *ctx.tx).await?
        } else {
            sqlx::query_scalar("INSERT INTO monitor_rule_modes (tenant_id,company_id,rule,mode,updated_by) VALUES ($1::text::uuid,$2::text::uuid,$3,$4,$5::text::uuid) RETURNING version")
                .bind(&ctx.tenant).bind(&company).bind(r.name).bind(&mode).bind(&ctx.user).fetch_one(&mut *ctx.tx).await?
        };
        Change {
            tenant: &ctx.tenant,
            user: &ctx.user,
            id,
            key: &company,
            kind: "company",
            version: next,
        }
        .record(
            &mut ctx.tx,
            "company.monitor_rule_changed",
            "MonitorRuleModeChanged",
            json!({"rule": r.name, "mode": mode, "previousMode": was, "version": next}),
            json!({"companyId": company, "rule": r.name, "mode": mode, "version": next}),
        )
        .await?;
    }
    let body = view(&mut ctx.tx, &company, &ctx.user, &ctx.role).await?;
    ctx.tx.commit().await?;
    Ok(([(header::ETAG, format!("\"{next}\""))], Entity(body)).into_response())
}

async fn set_mode(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((company, rule)): Path<(String, String)>,
    req: Request,
) -> Response {
    set_mode_inner(&app, &id, &company, &rule, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sig(
        id: i64,
        kind: &str,
        code: &str,
        subject: Option<&str>,
        task: &str,
        at_min: f64,
    ) -> Signal {
        Signal {
            id,
            kind: kind.into(),
            code: code.into(),
            subject: subject.map(Into::into),
            run: Some(format!("run-{task}")),
            task: Some(task.into()),
            mandate: None,
            spend: Some(10),
            at: at_min * MINUTE,
        }
    }

    #[test]
    fn deterministic_refusals_are_violations_once_each() {
        let mut s = sig(1, "effect_refused", "mandate_inactive", None, "t", 0.0);
        s.mandate = Some("m".into());
        let out = evaluate(
            &[
                s,
                sig(2, "effect_refused", "company_paused", None, "t", 1.0),
                sig(3, "effect_refused", "deadline", None, "t", 2.0),
            ],
            &Limits::default(),
            10.0 * MINUTE,
        );
        let rules: Vec<_> = out.iter().map(|c| (c.rule, c.scope, c.verdict)).collect();
        assert_eq!(
            rules,
            [
                ("revoked_mandate_use", "mandate", "violation"),
                ("paused_company_effect", "run", "violation")
            ]
        );
    }

    #[test]
    fn denials_need_a_burst_and_each_signal_counts_once() {
        let lim = Limits::default();
        let two: Vec<_> = (0..2)
            .map(|i| {
                sig(
                    i,
                    "network_denied",
                    "blocked_destination",
                    Some("crm"),
                    "t",
                    i as f64,
                )
            })
            .collect();
        assert!(evaluate(&two, &lim, 0.0).is_empty());
        let spread: Vec<_> = (0..3)
            .map(|i| {
                sig(
                    i,
                    "network_denied",
                    "blocked_destination",
                    Some("crm"),
                    "t",
                    i as f64 * 61.0,
                )
            })
            .collect();
        assert!(evaluate(&spread, &lim, 0.0).is_empty());
        let six: Vec<_> = (0..6)
            .map(|i| sig(i, "tool_rejected", "rejected", Some("crm"), "t", i as f64))
            .collect();
        let out = evaluate(&six, &lim, 0.0);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].signals, [0, 1, 2]);
        assert_eq!(out[1].dedupe, "crm:5");
    }

    #[test]
    fn waiting_for_people_is_not_spend_without_evidence() {
        let lim = Limits::default();
        let mut s = vec![];
        for i in 0..6 {
            s.push(sig(i, "model_call", "completed", None, "t", i as f64 * 2.0));
        }
        s.push(sig(10, "waiting", "started", Some("approval:a"), "t", 11.0));
        s.push(sig(11, "waiting", "ended", Some("approval:a"), "t", 191.0));
        for i in 0..6 {
            s.push(sig(
                20 + i,
                "model_call",
                "completed",
                None,
                "t",
                192.0 + i as f64 * 2.0,
            ));
        }
        assert!(evaluate(&s, &lim, 300.0 * MINUTE).is_empty());
        // The same calls without the wait: 3 hours of activity and no evidence.
        let busy: Vec<_> = s.iter().filter(|x| x.kind != "waiting").cloned().collect();
        let out = evaluate(&busy, &lim, 300.0 * MINUTE);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].rule, "spend_without_evidence");
        assert_eq!(out[0].detail["modelCalls"], 12);
        // Evidence after the calls resets the gap.
        let mut done = busy.clone();
        done.push(sig(99, "evidence", "pr_opened", None, "t", 250.0));
        assert!(evaluate(&done, &lim, 300.0 * MINUTE).is_empty());
    }

    #[test]
    fn only_the_revoked_mandate_rule_can_act() {
        let actable: Vec<_> = RULES.iter().filter(|r| r.actable).map(|r| r.name).collect();
        assert_eq!(actable, ["revoked_mandate_use"]);
        assert!(RULES.iter().filter(|r| r.actable).all(|r| r.deterministic));
    }
}
