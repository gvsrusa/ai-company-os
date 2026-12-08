//! `GET /v1/objectives/{objective_id}/team-board?draftId=…`. Owner/admin/member/auditor read it
//! with `company.read` and `run.read`. The draft is resolved through the objective: without
//! `draftId` the latest applied draft (applied_at, then id, both descending); an explicit id that
//! is not an applied draft of this objective is a scoped miss (404), like any record the caller
//! cannot see. Readiness uses the launch rules (`readiness::assess`, ADR-0062/0139): a task the
//! board cannot fully read, or whose employee is unknown, is never reported as able to start.
use super::*;

/// Most dependency edges read per task (`TEAM_BOARD_DEPENDENCIES_MAX` in the contract).
const DEPENDENCIES: i64 = 30;
const APPROVALS: i64 = 10;
const EVIDENCE: i64 = 20;
const REVIEWS: i64 = 20;
const PLANS: i64 = 20;

pub(in crate::resources::plans) async fn board(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(objective): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    read(
        &app,
        &headers,
        &objective,
        raw.as_deref().unwrap_or_default(),
    )
    .await
    .map(|v| Entity(v).into_response())
    .unwrap_or_else(|e| e.response(&id))
}

fn draft_param(raw: &str) -> Result<Option<String>, Problem> {
    let fields = query::fields(raw);
    let mut errors = vec![];
    let draft = fields
        .contains_key("draftId")
        .then(|| query::uuid(&fields, "draftId", &mut errors).map(str::to_ascii_lowercase))
        .flatten();
    input::check_keys(&fields, &["draftId"], &mut errors);
    if errors.is_empty() {
        Ok(draft)
    } else {
        Err(input::invalid(errors))
    }
}

async fn read(
    app: &App,
    headers: &HeaderMap,
    objective: &str,
    raw: &str,
) -> Result<Value, Problem> {
    let mut ctx = scope(app, headers, None, "company.read").await?;
    if !aicos_authz::can(&ctx.role, "run.read") {
        return Err(Problem::Forbidden);
    }
    let objective = uuid_param("objectiveId", objective)?;
    let wanted = draft_param(raw)?;
    sqlx::query("SELECT 1 FROM objectives WHERE id=$1::text::uuid")
        .bind(&objective)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
    let plans: Vec<(String, String, i64)> = sqlx::query_as(
        r#"SELECT d.id::text, to_char(d.applied_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
             (SELECT count(*) FROM plan_draft_tasks k WHERE k.tenant_id=d.tenant_id AND k.draft_id=d.id AND k.created_task_id IS NOT NULL)
           FROM plan_drafts d
          WHERE d.objective_id=$1::text::uuid AND d.status='applied'
          ORDER BY d.applied_at DESC, d.id DESC LIMIT $2"#,
    )
    .bind(&objective)
    .bind(PLANS)
    .fetch_all(&mut *ctx.tx)
    .await?;
    // The selected plan, resolved through this objective and its project.
    let selected = sqlx::query(
        r#"SELECT d.id::text AS id, d.version, d.project_id::text AS project_id, p.name AS project_name,
             to_char(d.applied_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS applied_at,
             d.applied_by::text AS applied_by
           FROM plan_drafts d
           JOIN projects p ON p.tenant_id=d.tenant_id AND p.company_id=d.company_id AND p.id=d.project_id
          WHERE d.objective_id=$1::text::uuid AND d.status='applied'
            AND ($2::text IS NULL OR d.id=$2::text::uuid)
          ORDER BY d.applied_at DESC, d.id DESC LIMIT 1"#,
    )
    .bind(&objective)
    .bind(&wanted)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    let Some(d) = selected else {
        if wanted.is_some() {
            return Err(Problem::Missing);
        }
        let observed = observed_at(&mut ctx.tx).await?;
        ctx.tx.commit().await?;
        return Ok(
            json!({"objectiveId":objective,"plan":null,"plans":[],"tasks":[],
            "viewer":viewer(&ctx.role),"observedAt":observed}),
        );
    };
    let draft: String = d.try_get("id")?;
    let rows = sqlx::query(include_str!("board.sql"))
        .bind(&draft)
        .bind(DEPENDENCIES)
        .bind(APPROVALS)
        .bind(EVIDENCE)
        .bind(REVIEWS)
        .bind(runs::PAGE_SIZE as i32)
        .fetch_all(&mut *ctx.tx)
        .await?;
    let mut tasks = Vec::with_capacity(rows.len());
    for row in &rows {
        let mut dto: Value =
            serde_json::from_str(row.try_get("dto")?).map_err(|_| Problem::Internal)?;
        let total: i32 = row.try_get("dependency_total")?;
        let hidden: i32 = row.try_get("dependency_hidden")?;
        let complete = hidden == 0 && i64::from(total) <= DEPENDENCIES;
        dto["dependenciesComplete"] = json!(complete);
        let facts = Facts {
            complete,
            state: row.try_get("state")?,
            launch: launch_facts(&dto["launch"]),
            run_active: matches!(dto["run"]["state"].as_str(), Some("queued" | "running")),
            blocker: row
                .try_get::<Option<String>, _>("blocker_id")?
                .map(|id| -> Result<_, Problem> {
                    Ok(Blocker {
                        id,
                        title: row.try_get("blocker_title")?,
                        state: row.try_get("blocker_state")?,
                    })
                })
                .transpose()?,
            implementer: row.try_get("implementer_id")?,
        };
        let readiness = match decide(&facts) {
            Decision::Final(v) => v,
            Decision::Assess(agent) => {
                let task: String = row.try_get("task_id")?;
                let company: String = row.try_get("company_id")?;
                assess(app, &mut ctx, &task, &company, &agent).await?
            }
        };
        dto["readiness"] = readiness;
        dto["stage"] = json!(stage(&dto));
        tasks.push(dto);
    }
    // Cowork 15b (ADR-0221): the admission disposition of each run the board shows, read once in
    // this scoped transaction. A run without an admission record (older work) is absent.
    let runs: Vec<String> = tasks
        .iter()
        .filter_map(|t| t["run"]["id"].as_str().map(str::to_owned))
        .collect();
    let admission =
        crate::resources::admission::status::dispositions(&mut ctx.tx, &ctx.tenant, &runs).await?;
    let observed = observed_at(&mut ctx.tx).await?;
    ctx.tx.commit().await?;
    Ok(json!({
        "objectiveId": objective,
        "plan": {"draftId":draft,"version":d.try_get::<i32,_>("version")?,
            "project":{"id":d.try_get::<&str,_>("project_id")?,"name":d.try_get::<&str,_>("project_name")?},
            "appliedAt":d.try_get::<&str,_>("applied_at")?,"appliedBy":d.try_get::<&str,_>("applied_by")?},
        "plans": plans.iter().map(|(id, at, n)| json!({"draftId":id,"appliedAt":at,"taskCount":n})).collect::<Vec<_>>(),
        "tasks": tasks,
        "admission": admission,
        "viewer": viewer(&ctx.role),
        "observedAt": observed,
    }))
}

fn viewer(role: &str) -> Value {
    json!({"canStart":aicos_authz::can(role,"run.start"),"canReview":aicos_authz::can(role,"task.review")})
}

async fn observed_at(tx: &mut Tx) -> Result<String, Problem> {
    Ok(sqlx::query_scalar(
        r#"SELECT to_char(now() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')"#,
    )
    .fetch_one(&mut **tx)
    .await?)
}

/// The launch rules for an employee chosen for a task with no current blocker: the first blocking
/// reason `readiness::assess` reports, other than the task's own state and its dependencies (which
/// the board already decided), holds it; none means it can start once authorized.
async fn assess(
    app: &App,
    ctx: &mut TenantScope,
    task: &str,
    company: &str,
    agent: &str,
) -> Result<Value, Problem> {
    let t = readiness::task_row(&mut ctx.tx, task, false).await?;
    let Some(employee) = readiness::employee(&mut ctx.tx, company, agent, false).await? else {
        return Ok(readiness(
            "held",
            Some("agent_missing"),
            Some("The chosen AI employee is no longer in this company."),
            None,
        ));
    };
    let preview = readiness::assess(ctx, task, &t, agent, &employee, app.pools.enabled)
        .await?
        .preview;
    let reasons = preview["reasons"].as_array().ok_or(Problem::Internal)?;
    Ok(held_by(reasons).unwrap_or_else(|| {
        readiness(
            "startable",
            None,
            Some("Nothing blocks it; it starts once execution is authorized."),
            None,
        )
    }))
}

/// The first blocking launch reason that is not the task's own state or a dependency.
fn held_by(reasons: &[Value]) -> Option<Value> {
    reasons
        .iter()
        .find(|r| {
            r["blocking"] == true && r["code"] != "task_not_ready" && r["code"] != "dependency_open"
        })
        .map(|r| readiness("held", r["code"].as_str(), r["message"].as_str(), None))
}

fn readiness(
    status: &str,
    code: Option<&str>,
    message: Option<&str>,
    blocker: Option<&str>,
) -> Value {
    json!({"status":status,"code":code,"message":message,"blockerTaskId":blocker})
}

#[cfg_attr(test, derive(Debug, Clone))]
struct Blocker {
    id: String,
    title: String,
    state: String,
}

#[cfg_attr(test, derive(Debug, Clone, PartialEq))]
enum Launch {
    None,
    Started,
    Authorized { intent: Option<String> },
}

#[cfg_attr(test, derive(Debug, Clone))]
struct Facts {
    complete: bool,
    state: String,
    launch: Launch,
    run_active: bool,
    blocker: Option<Blocker>,
    implementer: Option<String>,
}

#[cfg_attr(test, derive(Debug, PartialEq))]
enum Decision {
    Final(Value),
    /// Run the launch rules for this employee.
    Assess(String),
}

fn launch_facts(v: &Value) -> Launch {
    match v["outcome"].as_str() {
        Some("started") => Launch::Started,
        Some("authorized") => Launch::Authorized {
            intent: v["intentState"].as_str().map(str::to_owned),
        },
        _ => Launch::None,
    }
}

/// Where a task stands before the employee-specific launch rules run. A partial dependency read
/// decides nothing; a current blocker always wins over anything that would say "can start".
fn decide(f: &Facts) -> Decision {
    let done = |status: &str, message: String| {
        Decision::Final(readiness(status, None, Some(&message), None))
    };
    if !f.complete {
        return Decision::Final(readiness(
            "unknown",
            Some("dependencies_unread"),
            Some(
                "Not every dependency of this task could be read, so whether it can start is not known.",
            ),
            None,
        ));
    }
    match f.state.as_str() {
        "accepted" | "cancelled" => return done("finished", format!("The task is {}.", f.state)),
        "running" | "in_review" => {
            return done(
                "underway",
                format!("The task is {}.", f.state.replace('_', " ")),
            );
        }
        "blocked" | "failed" => return done("stopped", format!("The task is {}.", f.state)),
        _ => {}
    }
    if f.run_active {
        return done(
            "underway",
            "A run of this task is queued or running.".into(),
        );
    }
    if let Launch::Authorized { intent: Some(i) } = &f.launch {
        if i == "active" {
            return Decision::Final(readiness(
                "authorized",
                None,
                Some(&match &f.blocker {
                    Some(b) => format!("Authorized: it starts once \"{}\" is accepted.", b.title),
                    None => "Authorized: it starts when it is ready.".into(),
                }),
                f.blocker.as_ref().map(|b| b.id.as_str()),
            ));
        }
        if i == "failed" {
            return Decision::Final(readiness(
                "held",
                Some("authorization_failed"),
                Some("The authorization to start it failed; the task says why."),
                None,
            ));
        }
    }
    if let Some(b) = &f.blocker {
        return Decision::Final(readiness(
            "waiting",
            Some("dependency_open"),
            Some(&format!(
                "It waits for \"{}\", which is {} and not accepted yet.",
                b.title,
                b.state.replace('_', " ")
            )),
            Some(&b.id),
        ));
    }
    match &f.implementer {
        None => Decision::Final(readiness(
            "unassigned",
            Some("no_employee"),
            Some("No AI employee is chosen for it yet; choose one when you authorize execution."),
            None,
        )),
        Some(agent) => Decision::Assess(agent.clone()),
    }
}

/// How far the work has come; each value rests on its own record.
fn stage(t: &Value) -> &'static str {
    if t["state"] == "cancelled" {
        return "cancelled";
    }
    if !t["acceptance"].is_null() {
        return "accepted";
    }
    let run = &t["run"];
    if run.is_null() {
        return "applied";
    }
    match run["state"].as_str() {
        Some("queued" | "running") => return "run_active",
        Some("succeeded") => {}
        _ => return "run_ended",
    }
    let Some(latest) = t["reviews"].as_array().and_then(|r| r.first()) else {
        return "completed_unverified";
    };
    if latest["current"] != true {
        "review_stale"
    } else if latest["state"] == "succeeded" {
        "findings_received"
    } else {
        "review_requested"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn facts() -> Facts {
        Facts {
            complete: true,
            state: "proposed".into(),
            launch: Launch::None,
            run_active: false,
            blocker: None,
            implementer: None,
        }
    }
    fn blocker() -> Option<Blocker> {
        Some(Blocker {
            id: "0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b".into(),
            title: "Design the schema".into(),
            state: "in_review".into(),
        })
    }
    fn status(d: Decision) -> String {
        match d {
            Decision::Final(v) => v["status"].as_str().unwrap().to_owned(),
            Decision::Assess(a) => format!("assess:{a}"),
        }
    }

    #[test]
    fn a_partial_dependency_read_never_claims_readiness() {
        let f = Facts {
            complete: false,
            implementer: Some("a".into()),
            ..facts()
        };
        assert_eq!(status(decide(&f)), "unknown");
        let f = Facts {
            complete: false,
            state: "accepted".into(),
            ..facts()
        };
        assert_eq!(status(decide(&f)), "unknown");
    }

    #[test]
    fn a_current_blocker_wins_over_an_employee() {
        let f = Facts {
            blocker: blocker(),
            implementer: Some("a".into()),
            ..facts()
        };
        let Decision::Final(v) = decide(&f) else {
            panic!("expected a final decision")
        };
        assert_eq!(v["status"], "waiting");
        assert_eq!(v["blockerTaskId"], "0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b");
        assert!(v["message"].as_str().unwrap().contains("in review"));
    }

    #[test]
    fn without_a_blocker_an_employee_is_assessed_and_nobody_is_unassigned() {
        assert_eq!(status(decide(&facts())), "unassigned");
        let f = Facts {
            implementer: Some("a".into()),
            ..facts()
        };
        assert_eq!(decide(&f), Decision::Assess("a".into()));
    }

    #[test]
    fn task_states_outside_launch_are_reported_as_such() {
        for (state, want) in [
            ("accepted", "finished"),
            ("cancelled", "finished"),
            ("running", "underway"),
            ("in_review", "underway"),
            ("blocked", "stopped"),
            ("failed", "stopped"),
        ] {
            let f = Facts {
                state: state.into(),
                ..facts()
            };
            assert_eq!(status(decide(&f)), want, "{state}");
        }
    }

    #[test]
    fn authorizations_are_distinct_from_startable_work() {
        let f = Facts {
            launch: Launch::Authorized {
                intent: Some("active".into()),
            },
            blocker: blocker(),
            implementer: Some("a".into()),
            ..facts()
        };
        assert_eq!(status(decide(&f)), "authorized");
        let f = Facts {
            launch: Launch::Authorized {
                intent: Some("failed".into()),
            },
            implementer: Some("a".into()),
            ..facts()
        };
        let Decision::Final(v) = decide(&f) else {
            panic!()
        };
        assert_eq!(v["status"], "held");
        assert_eq!(v["code"], "authorization_failed");
        // A cancelled authorization is evaluated afresh.
        let f = Facts {
            launch: Launch::Authorized {
                intent: Some("cancelled".into()),
            },
            ..facts()
        };
        assert_eq!(status(decide(&f)), "unassigned");
    }

    #[test]
    fn only_a_blocking_policy_reason_holds_work() {
        let r =
            |code: &str, blocking: bool| json!({"code":code,"blocking":blocking,"message":code});
        assert!(held_by(&[r("task_not_ready", true), r("dependency_open", true)]).is_none());
        assert!(held_by(&[r("pool_offline_soon", false)]).is_none());
        let v = held_by(&[r("task_not_ready", true), r("agent_paused", true)]).unwrap();
        assert_eq!(v["status"], "held");
        assert_eq!(v["code"], "agent_paused");
    }

    #[test]
    fn stages_keep_run_review_and_acceptance_apart() {
        let base = json!({"state":"proposed","acceptance":null,"run":null,"reviews":[]});
        assert_eq!(stage(&base), "applied");
        let with = |run: Value, reviews: Value| {
            let mut t = base.clone();
            t["run"] = run;
            t["reviews"] = reviews;
            t
        };
        assert_eq!(
            stage(&with(json!({"state":"running"}), json!([]))),
            "run_active"
        );
        assert_eq!(
            stage(&with(json!({"state":"failed"}), json!([]))),
            "run_ended"
        );
        assert_eq!(
            stage(&with(json!({"state":"succeeded"}), json!([]))),
            "completed_unverified"
        );
        assert_eq!(
            stage(&with(
                json!({"state":"succeeded"}),
                json!([{"state":"queued","current":true}])
            )),
            "review_requested"
        );
        assert_eq!(
            stage(&with(
                json!({"state":"succeeded"}),
                json!([{"state":"succeeded","current":true}])
            )),
            "findings_received"
        );
        assert_eq!(
            stage(&with(
                json!({"state":"succeeded"}),
                json!([{"state":"succeeded","current":false}])
            )),
            "review_stale"
        );
        let mut accepted = with(
            json!({"state":"succeeded"}),
            json!([{"state":"succeeded","current":true}]),
        );
        accepted["acceptance"] = json!({"transitionId":"x"});
        assert_eq!(stage(&accepted), "accepted");
        let mut cancelled = base.clone();
        cancelled["state"] = json!("cancelled");
        assert_eq!(stage(&cancelled), "cancelled");
    }

    #[test]
    fn the_draft_parameter_is_optional_and_strict() {
        assert_eq!(draft_param("").ok().flatten(), None);
        assert_eq!(
            draft_param("draftId=0B9E6A3C-1D2E-4F50-8A6B-7C8D9E0F1A2B")
                .ok()
                .flatten()
                .as_deref(),
            Some("0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b")
        );
        assert!(draft_param("draftId=nope").is_err());
        assert!(draft_param("draft=0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b").is_err());
    }
}
