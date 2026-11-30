use super::*;
pub(super) fn who(permission: &str) -> String {
    let mut names = ["owner", "admin", "member", "auditor"]
        .into_iter()
        .filter(|role| aicos_authz::can(role, permission))
        .map(|r| format!("{r}s"))
        .collect::<Vec<_>>();
    let last = names.pop().unwrap_or_else(|| "nobody".into());
    let mut text = if names.is_empty() {
        last
    } else {
        format!("{} and {last}", names.join(", "))
    };
    text[..1].make_ascii_uppercase();
    text
}
pub(super) fn action(role: &str, kind: &str, label: &str, target: Value) -> Value {
    let permission = match kind {
        "register_application" | "register_repository" | "verify_repository" => "catalog.write",
        "connect_github" => "integration.manage",
        "configure_employee" => "agent.manage",
        "edit_policy" | "raise_spend_limit" => "policy.manage",
        "start_run" | "choose_task" => "run.start",
        "inspect_run" => "project.read",
        "review_task" | "retry_task" => "task.review",
        "create_task" | "prepare_task" | "reassign_reviewer" => "task.write",
        _ => unreachable!("unknown coding setup action"),
    };
    let permitted = aicos_authz::can(role, permission);
    let label = if permitted {
        label.to_owned()
    } else {
        format!("{} can: {}", who(permission), label.to_lowercase())
    };
    json!({"kind":kind,"label":label,"permitted":permitted,"target":target})
}
pub(super) async fn add(
    ctx: &mut TenantScope,
    view: &mut Value,
    pair: &Pair<'_>,
    company: &str,
    project: &str,
    policy: &Value,
) -> Result<(), Problem> {
    let blockers = pair.blocking();
    let reason = blockers.first().copied().unwrap_or(&Value::Null);
    let repo = &reason["repository"];
    let company = json!({"type":"company","id":company});
    let task = json!({"type":"task","id":pair.member.task.id});
    let agent = json!({"type":"agent","id":pair.member.agent.id});
    let code = reason["code"].as_str();
    let (kind, label, target) = match code {
        Some("repository_local_only") if !repo.is_null() => {
            let github:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM repositories r JOIN applications a ON a.id=r.application_id WHERE a.owning_project_id=$1::text::uuid AND r.provider='github')").bind(repo["projectId"].as_str()).fetch_one(&mut *ctx.tx).await?;
            if github {
                (
                    "prepare_task",
                    "Choose a GitHub repository for the task".into(),
                    json!({"type":"task","id":pair.member.task.id,"agentId":pair.member.agent.id}),
                )
            } else {
                (
                    "register_repository",
                    "Register a GitHub repository".into(),
                    json!({"type":"application","id":repo["applicationId"]}),
                )
            }
        }
        Some("repository_unverified" | "repository_connection_inactive") if !repo.is_null() => (
            "verify_repository",
            if code == Some("repository_unverified") {
                "Verify the repository"
            } else {
                "Verify through an active GitHub connection"
            }
            .into(),
            json!({"type":"repository","id":repo["id"],"applicationId":repo["applicationId"]}),
        ),
        Some("repository_unverified" | "repository_connection_inactive") => {
            ("connect_github", "Connect GitHub".into(), company)
        }
        Some("repository_credential_missing") => {
            ("connect_github", "Reconnect GitHub".into(), company)
        }
        Some("no_model_route") => ("edit_policy", "Edit the execution policy".into(), company),
        Some("task_not_ready") => ("prepare_task", "Move the task to ready".into(), task),
        Some("dependency_open") => {
            match open_dependency(&mut ctx.tx, &pair.member.task.id).await? {
                Some(row) => (
                    "prepare_task",
                    format!(
                        "Open \"{}\", which it waits for",
                        row.try_get::<&str, _>("title")?
                    ),
                    json!({"type":"task","id":row.try_get::<&str,_>("id")?}),
                ),
                None => ("prepare_task", "Open the task".into(), task),
            }
        }
        Some("spend_limit_exhausted") => (
            "raise_spend_limit",
            "Raise the project spend limit".into(),
            json!({"type":"project","id":project}),
        ),
        Some("agent_paused") => ("configure_employee", "Resume the AI employee".into(), agent),
        Some(
            "agent_retired"
            | "pools_disabled"
            | "pool_revoked"
            | "pool_offline"
            | "pool_worker_outdated"
            | "pool_paid_route_capped"
            | "pool_paid_route_unbounded",
        ) => ("configure_employee", "Open the AI employee".into(), agent),
        None if includes(&policy["allowedTools"], "workspace_write") => {
            ("configure_employee", "Open the AI employee".into(), agent)
        }
        None => ("edit_policy", "Edit the execution policy".into(), company),
        _ => ("prepare_task", "Open the task".into(), task),
    };
    view["blockers"] = json!(blockers);
    view["remedy"] = action(&ctx.role, kind, &label, target);
    Ok(())
}
