//! Read and hand off responsibility for an open task (ADR-0192).
use super::{
    Tx, change::Change, input, integration_input, scope, uuid_param, valid_dto_uuid, write,
};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    tenants::issue,
};
use axum::{
    Router,
    extract::{Extension, Path, Request, State},
    http::{Method, header},
    response::{IntoResponse, Response},
    routing::get,
};
use serde_json::{Value, json};
use sqlx::Row;

pub fn router() -> Router<App> {
    Router::new().route("/v1/tasks/{task_id}/coordinator", get(handle).put(handle))
}

pub(super) struct Member {
    id: String,
    name: String,
    role: String,
    state: String,
}

impl Member {
    fn eligible(&self) -> bool {
        self.state == "active" && matches!(self.role.as_str(), "owner" | "admin" | "member")
    }
}

fn recipient(req: &Request) -> Result<&str, Problem> {
    let obj = input::object(req)?;
    let mut errors = Vec::new();
    let value = integration_input::string("coordinatorId", obj.get("coordinatorId"), &mut errors);
    if value.is_some_and(|s| !valid_dto_uuid(s)) {
        errors.push(issue("coordinatorId", "Invalid UUID"));
    }
    input::check_keys(obj, &["coordinatorId"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    value.ok_or(Problem::Internal)
}

pub(super) async fn members(tx: &mut Tx) -> Result<Vec<Member>, Problem> {
    let rows =
        sqlx::query("SELECT user_id::text, display_name, role, state FROM auth.tenant_members()")
            .fetch_all(&mut **tx)
            .await?;
    rows.iter()
        .map(|row| {
            Ok(Member {
                id: row.try_get("user_id")?,
                name: row.try_get("display_name")?,
                role: row.try_get("role")?,
                state: row.try_get("state")?,
            })
        })
        .collect()
}

pub(super) fn person(members: &[Member], reader: &str, id: &str) -> Value {
    let member = members.iter().find(|m| m.id == id);
    let name = member
        .map(|m| m.name.clone())
        .unwrap_or_else(|| format!("a former member ({})", &id[..8]));
    let state = if member.is_some_and(|m| m.state == "active") {
        "active"
    } else {
        "suspended"
    };
    json!({"id":id,"name":name,"you":id==reader,"state":state})
}

async fn history(
    tx: &mut Tx,
    task: &str,
    members: &[Member],
    reader: &str,
) -> Result<Vec<Value>, Problem> {
    let person = |id: &str| person(members, reader, id);
    let rows = sqlx::query(r#"SELECT revision, coordinator_id::text, previous_coordinator_id::text, assigned_by::text,
        to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS assigned_at
        FROM task_coordinator_assignments WHERE task_id=$1::text::uuid ORDER BY revision DESC LIMIT 20"#)
        .bind(task).fetch_all(&mut **tx).await?;
    rows.iter()
        .map(|row| {
            Ok(json!({
                "revision":row.try_get::<i32,_>("revision")?,
                "coordinator":person(row.try_get("coordinator_id")?),
                "previous":row.try_get::<Option<&str>,_>("previous_coordinator_id")?.map(person),
                "assignedBy":person(row.try_get("assigned_by")?),
                "assignedAt":row.try_get::<&str,_>("assigned_at")?,
            }))
        })
        .collect()
}

fn require_eligible(members: &[Member], key: &str) -> Result<(), Problem> {
    let message = match members.iter().find(|m| m.id == key) {
        Some(m) if m.eligible() => return Ok(()),
        None => "That person is not a member of this workspace, so they cannot coordinate the task; nothing was recorded.".into(),
        Some(m) if m.state != "active" => {
            let state = if m.state == "suspended" { "suspended" } else { "not yet an active member" };
            format!("{} is {state}, so they cannot take the task; nothing was recorded.", m.name)
        }
        Some(m) => format!("{} is an auditor, who cannot change tasks, so they cannot take the task; nothing was recorded.", m.name),
    };
    Err(Problem::CoordinatorIneligible(message))
}

// Lock the task before reading its assignment revision. This serializes native handoffs with the
// existing writers (which take FOR SHARE), acceptance and cancellation, without bumping its version.
async fn coordinate(
    app: &App,
    id: &RequestId,
    task: &str,
    req: Request,
) -> Result<Response, Problem> {
    let updating = req.method() == Method::PUT;
    let action = if updating {
        "task.write"
    } else {
        "project.read"
    };
    let mut ctx = scope(app, req.headers(), None, action).await?;
    let task = uuid_param("taskId", task)?;
    let update = if updating {
        let expected = write::expected_or_zero(req.headers()).map_err(|e| match e {
            Problem::PreconditionRequired => Problem::CoordinatorRevisionRequired,
            other => other,
        })?;
        Some((expected, recipient(&req)?))
    } else {
        None
    };
    let sql = if updating {
        "SELECT company_id::text, project_id::text, state FROM tasks WHERE id=$1::text::uuid FOR UPDATE"
    } else {
        "SELECT company_id::text, project_id::text, state FROM tasks WHERE id=$1::text::uuid"
    };
    let row = sqlx::query(sql)
        .bind(&task)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
    let project: &str = row.try_get("project_id")?;
    let state: &str = row.try_get("state")?;
    let open = !matches!(state, "accepted" | "cancelled");
    if updating && !open {
        return Err(Problem::CoordinationClosed(format!(
            "The task is {state}, so its coordinator no longer changes; nothing was recorded."
        )));
    }
    let directory = members(&mut ctx.tx).await?;
    let mut assignments = history(&mut ctx.tx, &task, &directory, &ctx.user).await?;
    if let Some((expected, coordinator)) = update {
        let latest = assignments.first().unwrap_or(&Value::Null);
        let revision = latest["revision"].as_i64().unwrap_or(0);
        if revision != expected {
            let who = match latest["coordinator"]["name"].as_str() {
                None => "Nobody coordinates it now".into(),
                Some(_) if latest["coordinator"]["you"] == true => {
                    "You already coordinate it".into()
                }
                Some(name) => format!("{name} now coordinates it"),
            };
            return Err(Problem::CoordinatorChanged(
                format!(
                    "Someone changed who is responsible for this task since you read it; nothing was recorded. {who}. Reload, then take it or hand it off from there."
                ),
                revision as i32,
            ));
        }
        require_eligible(&directory, coordinator)?;
        if latest["coordinator"]["id"] != coordinator {
            let revision = i32::try_from(revision + 1).map_err(|_| Problem::Internal)?;
            sqlx::query("INSERT INTO task_coordinator_assignments
                (tenant_id,company_id,project_id,task_id,revision,coordinator_id,assigned_by)
                VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6::text::uuid,$7::text::uuid)")
                .bind(&ctx.tenant).bind(row.try_get::<&str,_>("company_id")?).bind(project).bind(&task)
                .bind(revision).bind(coordinator).bind(&ctx.user).execute(&mut *ctx.tx).await?;
            let action = if coordinator == ctx.user {
                "task.coordinator_taken"
            } else {
                "task.coordinator_handed_off"
            };
            Change { tenant:&ctx.tenant, user:&ctx.user, id, key:&task, kind:"task", version:revision }
                .record(&mut ctx.tx,action,"TaskCoordinatorChanged",
                    json!({"coordinatorId":coordinator,"previousCoordinatorId":latest["coordinator"]["id"],"revision":revision}),
                    json!({"taskId":task,"projectId":project,"coordinatorId":coordinator})).await?;
            assignments = history(&mut ctx.tx, &task, &directory, &ctx.user).await?;
        }
    }
    let permitted = aicos_authz::can(&ctx.role, "task.write");
    let latest = assignments.first().unwrap_or(&Value::Null);
    let revision = latest["revision"].as_i64().unwrap_or(0);
    let label = match (open, permitted, assignments.is_empty()) {
        (false, _, _) => format!("The task is {state}, so its coordinator no longer changes"),
        (_, false, _) => "Owners, admins and members can take responsibility for a task".into(),
        (_, _, true) => "Take responsibility".into(),
        _ => "Hand off".into(),
    };
    let candidates: Vec<_> = directory
        .iter()
        .filter(|m| open && permitted && m.eligible() && latest["coordinator"]["id"] != m.id)
        .map(|m| json!({"id":m.id,"name":m.name}))
        .collect();
    let body = json!({"taskId":task,"projectId":project,"revision":revision,"coordinator":latest["coordinator"],
        "assignedBy":latest["assignedBy"],"assignedAt":latest["assignedAt"],"history":assignments,
        "open":open,"changePermitted":open&&permitted,"changeLabel":label,"candidates":candidates});
    ctx.tx.commit().await?;
    Ok(([(header::ETAG, format!("\"{revision}\""))], Entity(body)).into_response())
}

async fn handle(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(task): Path<String>,
    req: Request,
) -> Response {
    coordinate(&app, &id, &task, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
