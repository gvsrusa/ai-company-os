use super::*;
pub(super) struct Delivery {
    pub activation: Value,
    pub first: Value,
    pub focus: Option<Focus>,
    names: HashMap<String, String>,
    user: String,
}
pub(super) struct Focus {
    pub task: Value,
    pub latest: Value,
    rework: Value,
    prs: Vec<Value>,
    evidence: i64,
    reviewers: Vec<String>,
    basis: Option<String>,
    stranded: Option<String>,
    authorization: Value,
    waits: Value,
    source: Value,
}
impl Delivery {
    fn name(&self, id: &str) -> String {
        if id == self.user {
            "you".into()
        } else {
            self.names.get(id).cloned().unwrap_or_else(|| {
                format!(
                    "a former member ({})",
                    id.chars().take(8).collect::<String>()
                )
            })
        }
    }
    pub fn rescanning(&self) -> bool {
        self.activation.is_null() && !self.first.is_null() && self.focus.is_none()
    }
    pub fn started(&self) -> Option<&Value> {
        if self.rescanning() || self.first.is_null() {
            return None;
        }
        if self.activation.is_null()
            && let Some(f) = &self.focus
            && f.task["id"] != self.first["taskId"]
            && !f.latest.is_null()
        {
            return Some(&f.latest);
        }
        Some(&self.first)
    }
    pub fn first_view(&self) -> Value {
        if self.first.is_null() {
            return Value::Null;
        }
        let mut obj = json!({});
        for k in [
            "id",
            "taskId",
            "taskTitle",
            "taskState",
            "state",
            "createdAt",
        ] {
            obj[k] = self.first[k].clone();
        }
        obj
    }
}
fn from_raw(s: Option<String>) -> Result<Value, Problem> {
    s.map(|s| serde_json::from_str(&s))
        .transpose()
        .map(|v| v.unwrap_or(Value::Null))
        .map_err(|_| Problem::Internal)
}
pub(super) async fn load(ctx: &mut TenantScope, project: &str) -> Result<Delivery, Problem> {
    let names = sqlx::query_as::<_, (String, String)>(
        "SELECT user_id::text,display_name FROM auth.tenant_members()",
    )
    .fetch_all(&mut *ctx.tx)
    .await?
    .into_iter()
    .collect();
    let activation = from_raw(
        sqlx::query_scalar(include_str!("activation.sql"))
            .bind(project)
            .fetch_optional(&mut *ctx.tx)
            .await?,
    )?;
    let first = from_raw(
        sqlx::query_scalar(concat!(
            include_str!("attempt.sql"),
            " ORDER BY r.created_at,r.id LIMIT 1"
        ))
        .bind(project)
        .fetch_optional(&mut *ctx.tx)
        .await?,
    )?;
    let focus_id = if let Some(id) = activation["taskId"].as_str() {
        Some(id.to_owned())
    } else if !first.is_null() {
        sqlx::query_scalar("SELECT t.id::text FROM agent_runs r JOIN tasks t ON t.id=r.task_id WHERE r.project_id=$1::text::uuid AND t.state<>'cancelled' AND 'workspace_write'=ANY(r.effective_tools) ORDER BY r.created_at DESC,r.id DESC LIMIT 1").bind(project).fetch_optional(&mut *ctx.tx).await?
    } else {
        None
    };
    let mut d = Delivery {
        activation,
        first,
        focus: None,
        names,
        user: ctx.user.clone(),
    };
    let Some(task) = focus_id else { return Ok(d) };
    let latest = from_raw(
        sqlx::query_scalar(concat!(
            include_str!("attempt.sql"),
            " AND t.id=$2::text::uuid ORDER BY r.created_at DESC,r.id DESC LIMIT 1"
        ))
        .bind(project)
        .bind(&task)
        .fetch_optional(&mut *ctx.tx)
        .await?,
    )?;
    let run = latest["id"].as_str();
    let row = sqlx::query(include_str!("focus.sql"))
        .bind(&task)
        .bind(run)
        .fetch_one(&mut *ctx.tx)
        .await?;
    let info = from_raw(row.try_get("task")?)?;
    let (mut reviewers, mut basis, mut stranded) = (vec![], None, None);
    if info["state"] == "in_review" {
        let roles = project_insights::review_roles();
        reviewers = sqlx::query_scalar::<_, String>(include_str!("reviewers.sql"))
            .bind(&task)
            .bind(&roles)
            .fetch_all(&mut *ctx.tx)
            .await?
            .iter()
            .map(|id| d.name(id))
            .collect();
        basis = sqlx::query_scalar(concat!(
            "SELECT ",
            include_str!("../../../review_basis.sql"),
            " FROM tasks t WHERE t.id=$1::text::uuid"
        ))
        .bind(&task)
        .bind(&ctx.user)
        .bind(&roles)
        .fetch_one(&mut *ctx.tx)
        .await?;
        if !info["reviewer"].is_null() {
            stranded = project_insights::ineligibility(
                info["reviewRole"].as_str(),
                info["reviewState"].as_str(),
            )
            .map(|(_, text)| text);
        }
    }
    let (mut authorization, mut waits, mut source) = (Value::Null, Value::Null, Value::Null);
    if let Some(run) = run
        && !matches!(
            latest["state"].as_str(),
            Some("succeeded" | "queued" | "running")
        )
    {
        authorization = from_raw(
            sqlx::query_scalar(include_str!("authorization.sql"))
                .bind(&task)
                .fetch_optional(&mut *ctx.tx)
                .await?,
        )?;
        if let Some(dep) = open_dependency(&mut ctx.tx, &task).await? {
            waits = json!({"taskId":dep.try_get::<&str,_>("id")?,"title":dep.try_get::<&str,_>("title")?});
        }
        source = file_starts::continuation_summary(&mut ctx.tx, run).await?;
    }
    d.focus = Some(Focus {
        task: info,
        latest,
        rework: from_raw(row.try_get("rework")?)?,
        prs: serde_json::from_str(row.try_get("prs")?).map_err(|_| Problem::Internal)?,
        evidence: row.try_get("evidence")?,
        reviewers,
        basis,
        stranded,
        authorization,
        waits,
        source,
    });
    Ok(d)
}
fn run_link(id: &str, label: &str) -> Value {
    link(label, subject("run", id))
}
fn ended(run: &Value) -> &Value {
    if run["endedAt"].is_null() {
        &run["createdAt"]
    } else {
        &run["endedAt"]
    }
}
fn failure(run: &Value) -> String {
    run["reason"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(|s| format!(": {}", s.strip_suffix('.').unwrap_or(s)))
        .unwrap_or_default()
}
impl Delivery {
    pub fn steps(&self, role: &str, next: &Value) -> Vec<Value> {
        let a = &self.activation;
        if !a.is_null() {
            let id = s(a, "taskId");
            let title = s(a, "taskTitle");
            let who = self.name(s(a, "acceptedBy"));
            let when = &a["acceptedAt"];
            let run = a["runId"].as_str();
            let pr = &a["pullRequest"];
            let mut links = Vec::new();
            let mut what = Vec::new();
            if let Some(id) = run {
                links.push(run_link(id, "Accepted run"));
                what.push("the run reviewed".to_owned());
            }
            if !pr.is_null() {
                links.push(link(
                    format!("Pull request #{}", pr["number"]),
                    json!({"type":"pull_request","id":pr["id"],"taskId":id}),
                ));
                what.push(format!(
                    "pull request #{} at {}",
                    pr["number"],
                    s(pr, "headSha").chars().take(12).collect::<String>()
                ));
            }
            let evidence = link("Evidence", subject("task_evidence", id));
            links.push(evidence.clone());
            let receipt = if a["attribution"] == "unspecified" {
                "It was accepted before acceptance receipts were kept, so which run or pull request it accepted is not recorded.".to_owned()
            } else if what.is_empty() {
                "The acceptance receipt names no particular run or pull request.".into()
            } else {
                format!("The acceptance receipt names {}.", what.join(" and "))
            };
            return vec![
                step(
                    "inspect_result",
                    "done",
                    if run.is_some() {
                        "The accepted run's result was inspected in review.".into()
                    } else {
                        format!("\"{title}\" was inspected in review.")
                    },
                    json!({"subject":run.map(|id|subject("run",id)).unwrap_or_else(||subject("task",id)),"links":if run.is_some(){vec![]}else{vec![evidence]}}),
                ),
                step(
                    "review_decision",
                    "done",
                    format!("{} accepted \"{title}\".", cap(&who)),
                    json!({"observedAt":when,"subject":subject("task",id)}),
                ),
                step(
                    "first_deliverable_accepted",
                    "done",
                    format!("\"{title}\" was accepted by {who}. {receipt}"),
                    json!({"observedAt":when,"subject":subject("task",id),"links":links}),
                ),
            ];
        }
        let mut not_yet = waiting(
            "first_deliverable_accepted",
            "Completed when a person accepts a deliverable of this project. A succeeded run, passing checks or an opened pull request alone does not complete it.",
        );
        if self.rescanning() {
            let run = &self.first;
            let agent = s(run, "agentName");
            let title = s(run, "taskTitle");
            let state = s(run, "state");
            let advice = if next["type"] == "task" {
                "The next task can start now."
            } else {
                "Another task needs to be ready to run next."
            };
            return vec![
                step(
                    "inspect_result",
                    "todo",
                    format!(
                        "{agent}'s first coding run on \"{title}\" {state}{}, and the task was cancelled, so it stays in the history. {advice}",
                        failure(run)
                    ),
                    json!({"observedAt":ended(run),"subject":subject("run",s(run,"id")),"links":[run_link(s(run,"id"),"First attempt"),link("Cancelled task",subject("task",s(run,"taskId")))],"nextAction":remedy::action(role,"choose_task","Choose the next task",next.clone())}),
                ),
                waiting(
                    "review_decision",
                    "Needs a finished coding run on the next task to review.",
                ),
                not_yet,
            ];
        }
        let Some(f) = self.focus.as_ref().filter(|f| !f.latest.is_null()) else {
            return vec![
                waiting("inspect_result", "Needs the first coding run."),
                waiting("review_decision", "Needs a finished coding run to review."),
                not_yet,
            ];
        };
        let run = &f.latest;
        let task = &f.task;
        let id = s(task, "id");
        let title = s(task, "title");
        let state = s(task, "state");
        let run_id = s(run, "id");
        let employee = s(run, "agentName");
        let run_state = s(run, "state");
        let awaiting = !f.rework.is_null() && s(&f.rework, "at") > s(run, "createdAt");
        let which = if !f.rework.is_null() && s(&f.rework, "at") < s(run, "createdAt") {
            "the replacement run after rework"
        } else {
            "coding run"
        };
        let history = (!self.first.is_null()
            && self.first["id"] != run_id
            && self.first["state"] != "succeeded")
            .then(|| {
                run_link(
                    s(&self.first, "id"),
                    &format!("First attempt ({})", s(&self.first, "state")),
                )
            })
            .into_iter()
            .collect::<Vec<_>>();
        let evidence = link(
            format!("Evidence ({})", f.evidence),
            subject("task_evidence", id),
        );
        let inspect = if awaiting {
            let who = cap(&self.name(s(&f.rework, "actor")));
            let reason = s(&f.rework, "reason");
            let (kind, label) = if state == "ready" {
                ("start_run", "Start the replacement run")
            } else {
                ("prepare_task", "Open the task")
            };
            step(
                "inspect_result",
                "todo",
                format!(
                    "{who} requested changes: \"{reason}\". The replacement run has not started."
                ),
                json!({"observedAt":f.rework["at"],"subject":subject("task",id),"links":[run_link(run_id,"Run sent back")],"nextAction":remedy::action(role,kind,label,subject("task",id))}),
            )
        } else if matches!(run_state, "queued" | "running") {
            step(
                "inspect_result",
                "todo",
                format!(
                    "{employee}'s {which} is {run_state}; its result appears here when it finishes."
                ),
                json!({"observedAt":run["createdAt"],"subject":subject("run",run_id),"links":history,"nextAction":remedy::action(role,"inspect_run","Follow the run",subject("run",run_id))}),
            )
        } else if run_state != "succeeded" {
            let (rec, note, action) =
                recovery::action(role, task, run, &f.authorization, &f.waits, &f.source);
            let mut message = format!(
                "{employee}'s {which} {run_state}{}. \"{title}\" is {}.",
                failure(run),
                state.replace('_', " ")
            );
            if !note.is_empty() {
                message.push(' ');
                message += &note;
            }
            let mut links = vec![run_link(run_id, "Inspect failed run")];
            links.extend(history);
            links.push(evidence);
            step(
                "inspect_result",
                "todo",
                message,
                json!({"observedAt":ended(run),"subject":subject("run",run_id),"links":links,"nextAction":action,"recovery":rec}),
            )
        } else {
            let mut links = Vec::new();
            let opened = if f.prs.is_empty() {
                "No files were changed, so no pull request was opened.".into()
            } else {
                let mut names = Vec::new();
                for p in &f.prs {
                    let number = &p["number"];
                    names.push(format!(
                        "pull request #{number} (checks {})",
                        s(p, "checks")
                    ));
                    links.push(link(
                        format!("Pull request #{number}"),
                        json!({"type":"pull_request","id":p["id"],"taskId":id}),
                    ));
                }
                format!("It opened {}.", names.join(", "))
            };
            links.extend(history);
            links.push(evidence);
            step(
                "inspect_result",
                "done",
                format!(
                    "{employee}'s {which} succeeded. {opened} {} evidence record{}.",
                    f.evidence,
                    if f.evidence == 1 { "" } else { "s" }
                ),
                json!({"observedAt":ended(run),"subject":subject("run",run_id),"links":links}),
            )
        };
        let review = if state == "in_review" && !awaiting {
            let names = match f.reviewers.as_slice() {
                [] => "nobody".into(),
                [a] => a.clone(),
                [xs @ .., last] if xs.len() < 3 => format!("{} and {last}", xs.join(", ")),
                list => format!("{} and {} others", list[..3].join(", "), list.len() - 3),
            };
            let reviewer = task["reviewer"].as_str().map(|r| self.name(r));
            let (text, action) = if let Some(detail) = &f.stranded {
                let allowed = matches!(role, "owner" | "admin");
                (
                    format!(
                        "\"{title}\" names {} as reviewer, who {detail}. Nobody else may decide it until an owner or admin reassigns the review.",
                        reviewer.unwrap_or_default()
                    ),
                    json!({"kind":"reassign_reviewer","label":if allowed{"Reassign the review"}else{"Owners and admins can: reassign the review"},"permitted":allowed,"target":subject("task",id)}),
                )
            } else {
                let text = if let Some(name) = reviewer {
                    format!(
                        "\"{title}\" waits for its named reviewer, {name}, to accept it or request changes."
                    )
                } else {
                    format!(
                        "\"{title}\" waits for review. {} can accept it or request changes{}.",
                        cap(&names),
                        if f.basis.as_deref() == Some("sole_reviewer") {
                            "; nobody else here may review work, so you review your own task"
                        } else {
                            ""
                        }
                    )
                };
                let permitted = f.basis.is_some();
                (
                    text,
                    json!({"kind":"review_task","label":if permitted{"Review the work".into()}else{format!("{} can: review the work",cap(&names))},"permitted":permitted,"target":subject("task",id)}),
                )
            };
            step(
                "review_decision",
                "todo",
                text,
                json!({"subject":subject("task",id),"nextAction":action}),
            )
        } else if awaiting {
            step(
                "review_decision",
                "waiting",
                "Changes were requested; the replacement run comes back here for review.",
                json!({"subject":subject("task",id),"observedAt":f.rework["at"]}),
            )
        } else {
            step(
                "review_decision",
                "waiting",
                format!(
                    "Needs a finished run to review; \"{title}\" is {}.",
                    state.replace('_', " ")
                ),
                json!({"subject":subject("task",id)}),
            )
        };
        if state == "in_review" {
            not_yet["state"] = json!("todo");
        }
        vec![inspect, review, not_yet]
    }
}
