use super::*;

const COVERAGE: &str = "Pull requests are matched when the deployed revision is their head commit or the merge commit the platform observed. Whether a revision contains a pull request through later commits is not computed, so an unknown link means \"not established\", not \"absent\".";

pub(super) async fn handle(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    headers: HeaderMap,
    Path(key): Path<String>,
) -> Response {
    trace(&app, &headers, &key)
        .await
        .unwrap_or_else(|p| p.response(&id))
}
fn unknown(reason: impl AsRef<str>) -> Value {
    json!({"status":"unknown","reason":reason.as_ref()})
}
async fn trace(app: &App, headers: &HeaderMap, key: &str) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "catalog.read").await?;
    let key = uuid_param("deploymentId", key)?;
    let d = deploy::detail(&mut ctx.tx, &key).await?;
    let row = sqlx::query(include_str!("trace_source.sql"))
        .bind(&key)
        .fetch_one(&mut *ctx.tx)
        .await?;
    let doc = |field| -> Result<Option<Value>, Problem> {
        row.try_get::<Option<&str>, _>(field)?
            .map(|s| serde_json::from_str(s).map_err(|_| Problem::Internal))
            .transpose()
    };
    let artifact = doc("artifact")?;
    let repository = doc("repository")?;
    let revision = d["revision"].as_str().ok_or(Problem::Internal)?;
    let prs = if let Some(repo) = &repository {
        let items = docs(
            sqlx::query_scalar(include_str!("trace_prs.sql"))
                .bind(repo["id"].as_str())
                .bind(revision)
                .fetch_all(&mut *ctx.tx)
                .await?,
        )?;
        if items.is_empty() {
            unknown(format!(
                "No tracked pull request of {}/{} has {} as its head or merge commit.",
                repo["ownerName"].as_str().ok_or(Problem::Internal)?,
                repo["repoName"].as_str().ok_or(Problem::Internal)?,
                revision.chars().take(12).collect::<String>()
            ))
        } else {
            json!({"status":"known","value":items})
        }
    } else {
        unknown("The repository is unknown, so pull requests cannot be matched to the revision.")
    };
    let repo = match repository {
        Some(value) => json!({"status":"known","value":value}),
        None if artifact.is_some() => {
            unknown("No built_from relation records the repository this artifact was built from.")
        }
        None => unknown("The artifact is unknown, so the repository it was built from is unknown."),
    };
    let art = match artifact {
        Some(value) => json!({"status":"known","value":value}),
        None => unknown("No deployed_as relation records which artifact this deployment deployed."),
    };
    let verification = verification::view(&mut ctx.tx, &key).await?;
    let staging = staging_view::view(&mut ctx.tx, &d).await?;
    let status = doc("reads")?;
    ctx.tx.commit().await?;
    Ok(Entity(json!({"deployment":d,"artifact":art,"repository":repo,"revision":revision,"pullRequests":prs,"coverage":COVERAGE,
        "verification":verification,"stagingEvidence":staging,"statusReads":status})).into_response())
}
