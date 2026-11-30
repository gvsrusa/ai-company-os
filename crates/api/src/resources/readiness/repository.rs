use super::*;

pub(super) async fn blocker(tx: &mut Tx, repo: &str) -> Result<Option<Value>, Problem> {
    let Some(r)=sqlx::query("SELECT r.id::text,r.provider,r.owner_name||'/'||r.repo_name AS name,r.verification_status,r.application_id::text,
        a.owning_project_id::text,c.id::text AS connection_id,c.provider AS connection_provider,c.display_name,c.status,c.credential_ref
        FROM repositories r JOIN applications a ON a.id=r.application_id LEFT JOIN connections c ON c.id=r.connection_id WHERE r.id=$1::text::uuid")
        .bind(repo).fetch_optional(&mut **tx).await? else{return Ok(None);};
    let name: &str = r.try_get("name")?;
    let provider: &str = r.try_get("provider")?;
    let verification: &str = r.try_get("verification_status")?;
    let connection = r.try_get::<Option<&str>, _>("display_name")?;
    let status = r.try_get::<Option<&str>, _>("status")?.unwrap_or("");
    let (code, message) = if provider != "github" {
        (
            "repository_local_only",
            format!(
                "{name} is a local git repository. Its catalog verification lets the company inspect it, but a coding run can only prepare a working copy from GitHub today, so this run could not change it. Choose a GitHub repository for this task, or register one on the project's application."
            ),
        )
    } else if verification != "verified" {
        let state = if verification == "unverified" {
            "has never been verified".into()
        } else {
            format!("is {} at GitHub", verification.replace('_', " "))
        };
        (
            "repository_unverified",
            format!(
                "{name} {state}; a coding run needs it verified through an active GitHub connection."
            ),
        )
    } else if r.try_get::<Option<&str>, _>("connection_id")?.is_none() {
        (
            "repository_connection_inactive",
            format!(
                "{name} has no GitHub connection; verify it through an active one before a coding run."
            ),
        )
    } else if r.try_get::<Option<&str>, _>("connection_provider")? != Some("github") {
        (
            "repository_connection_inactive",
            format!(
                "{name} is linked to {}, which is not a GitHub connection; verify it through an active GitHub connection.",
                connection.unwrap_or("a connection")
            ),
        )
    } else if status != "active" {
        (
            "repository_connection_inactive",
            format!(
                "{name} is read through {}, which is {status}; reconnect GitHub or verify the repository through an active connection.",
                connection.unwrap_or("its connection")
            ),
        )
    } else if r
        .try_get::<Option<&str>, _>("credential_ref")?
        .is_none_or(str::is_empty)
    {
        (
            "repository_credential_missing",
            format!(
                "{} of {name} names no credential; reconnect GitHub so a coding run can read the repository.",
                connection.unwrap_or("The connection")
            ),
        )
    } else {
        return Ok(None);
    };
    let mut v = reason(code, true, message);
    v["repository"] = json!({"id":repo,"name":name,"provider":provider,"applicationId":r.try_get::<&str,_>("application_id")?,"projectId":r.try_get::<&str,_>("owning_project_id")?});
    Ok(Some(v))
}
