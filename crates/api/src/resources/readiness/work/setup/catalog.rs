//! The first four checklist entries follow the selected task's repository.
use super::*;
#[derive(Deserialize)]
pub(super) struct Application {
    pub id: String,
    pub name: String,
}
#[derive(Deserialize)]
pub(super) struct Repo {
    pub id: String,
    pub name: String,
    pub application: String,
    pub provider: String,
    pub status: String,
    observed: Option<String>,
    connection: Option<String>,
    conn_provider: Option<String>,
    conn_status: Option<String>,
    display: Option<String>,
    login: Option<String>,
    verified_at: Option<String>,
    error: Option<String>,
}
impl Repo {
    pub fn usable(&self) -> bool {
        self.provider == "local_git" || self.active_connection()
    }
    fn active_connection(&self) -> bool {
        self.conn_provider.as_deref() == Some("github")
            && self.conn_status.as_deref() == Some("active")
    }
    fn subject(&self) -> Value {
        json!({"type":"repository","id":self.id,"applicationId":self.application})
    }
}
pub(super) fn steps(
    role: &str,
    project: &str,
    company: &str,
    apps: &[Application],
    repos: &[Repo],
    repo: Option<&Repo>,
    task: Option<(&str, &str)>,
) -> Vec<Value> {
    let action = |kind, label, target| remedy::action(role, kind, label, target);
    let app = repo
        .and_then(|r| apps.iter().find(|a| a.id == r.application))
        .or_else(|| apps.first());
    let names = apps
        .iter()
        .map(|a| a.name.as_str())
        .collect::<Vec<_>>()
        .join(", ");
    let app_step = if let Some(app) = app {
        let mut evidence = format!("This project owns {names}.");
        if let (Some((_, title)), Some(r)) = (task, repo) {
            evidence += &format!(" \"{title}\" changes {} of {}.", r.name, app.name);
        }
        step(
            "application",
            "done",
            evidence,
            json!({"subject":subject("application",&app.id)}),
        )
    } else {
        step(
            "application",
            "todo",
            "No application names this project as its owner.",
            json!({"nextAction":action("register_application","Register an application",subject("project",project))}),
        )
    };
    let registered = match (app, repo) {
        (None, _) => waiting("repository_registered", "Needs an application first."),
        (Some(app), None) => step(
            "repository_registered",
            "todo",
            format!("No repository is registered on {names}."),
            json!({"nextAction":action("register_repository","Register a repository",subject("application",&app.id))}),
        ),
        (Some(app), Some(r)) => {
            let evidence = if let Some((_, t)) = task {
                let more = if repos.len() > 1 {
                    format!(
                        " The project has {} repositories; these steps follow this task's.",
                        repos.len()
                    )
                } else {
                    String::new()
                };
                format!(
                    "\"{t}\" changes {}, registered on {}.{more}",
                    r.name, app.name
                )
            } else {
                format!(
                    "{} {} registered.",
                    repos
                        .iter()
                        .map(|r| r.name.as_str())
                        .collect::<Vec<_>>()
                        .join(", "),
                    if repos.len() == 1 { "is" } else { "are" }
                )
            };
            step(
                "repository_registered",
                "done",
                evidence,
                json!({"subject":r.subject()}),
            )
        }
    };
    let Some(r) = repo else {
        return vec![
            app_step,
            registered,
            waiting("repository_verified", "Needs a registered repository."),
            waiting("github_connection", "Needs a registered repository."),
        ];
    };
    let verified = if r.status == "verified" {
        step(
            "repository_verified",
            "done",
            format!("{} was verified with its provider.", r.name),
            json!({"subject":r.subject(),"observedAt":r.observed}),
        )
    } else {
        let evidence = if r.status == "unverified" {
            format!("{} has never been verified.", r.name)
        } else {
            format!("{} is {} at its provider.", r.name, r.status)
        };
        let links = task
            .map(|(id, title)| link(format!("Task: {title}"), subject("task", id)))
            .into_iter()
            .collect::<Vec<_>>();
        step(
            "repository_verified",
            "todo",
            evidence,
            json!({"subject":r.subject(),"observedAt":r.observed,"links":links,"nextAction":action("verify_repository",if r.provider=="local_git"{"Verify local repository"}else{"Verify the repository"},r.subject())}),
        )
    };
    let connection = r.connection.as_deref().map(|s| subject("connection", s));
    let github = if r.provider == "local_git" {
        step(
            "github_connection",
            "not_applicable",
            format!(
                "{} is a local git repository; it needs no GitHub connection.",
                r.name
            ),
            json!({"subject":r.subject()}),
        )
    } else if r.active_connection() {
        let login = r
            .login
            .as_ref()
            .filter(|s| !s.is_empty())
            .map(|s| format!(" ({s})"))
            .unwrap_or_default();
        step(
            "github_connection",
            "done",
            format!(
                "{} is read through {}{login}, which is active.",
                r.name,
                r.display.as_deref().unwrap_or("")
            ),
            json!({"observedAt":r.verified_at,"subject":connection}),
        )
    } else {
        let text = if let Some(name) = &r.display {
            let status = r.conn_status.as_deref().unwrap_or("");
            let end = r
                .error
                .as_deref()
                .filter(|s| !s.is_empty())
                .map(|e| format!(": {e}"))
                .unwrap_or_else(|| ".".into());
            format!("{} uses {name}, which is {status}{end}", r.name)
        } else {
            format!(
                "{} has no GitHub connection yet; verifying it through one sets it.",
                r.name
            )
        };
        step(
            "github_connection",
            "todo",
            text,
            json!({"observedAt":r.verified_at,"subject":connection,"links":[link(format!("Repository {}",r.name),r.subject())],"nextAction":action("connect_github","Connect GitHub",subject("company",company))}),
        )
    };
    vec![app_step, registered, verified, github]
}
