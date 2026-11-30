use super::*;
use chrono::SecondsFormat;
use std::{collections::BTreeMap, time::Duration};

pub(in crate::resources::releases) async fn handle(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    headers: HeaderMap,
    Path(key): Path<String>,
) -> Response {
    sync(&app, &id, &headers, &key)
        .await
        .unwrap_or_else(|p| p.response(&id))
}

async fn sync(
    app: &App,
    id: &RequestId,
    headers: &HeaderMap,
    key: &str,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "integration.manage").await?;
    let key = uuid_param("repositoryId", key)?;
    let repo = Repository::load(app, &mut ctx, &key).await?;
    let rows=sqlx::query("SELECT id::text,head_sha,merge_commit_sha FROM pull_requests WHERE repository_id=$1::text::uuid ORDER BY created_at DESC LIMIT 20")
        .bind(&key).fetch_all(&mut *ctx.tx).await?;
    let mut revisions: Vec<(String, Vec<String>)> = vec![];
    for row in rows {
        let pr: String = row.try_get("id")?;
        for sha in [
            row.try_get::<Option<String>, _>("head_sha")?,
            row.try_get("merge_commit_sha")?,
        ]
        .into_iter()
        .flatten()
        {
            if let Some((_, prs)) = revisions.iter_mut().find(|(r, _)| r == &sha) {
                prs.push(pr.clone());
            } else {
                revisions.push((sha, vec![pr.clone()]));
            }
        }
    }
    ctx.tx.commit().await?;
    let deadline = Instant::now() + Duration::from_secs(45);
    let mut pages = 40usize;
    let mut inspected = vec![];
    let mut attempts = BTreeMap::new();
    let mut incomplete = 0;
    for (revision, prs) in revisions {
        let mut runs = vec![];
        let (coverage, used, reason) = if pages == 0 || Instant::now() >= deadline {
            (
                "unavailable",
                0,
                Some(
                    "Not read: this sync’s page budget was spent on the revisions before it."
                        .into(),
                ),
            )
        } else {
            match repo.list(app, &revision, pages.min(5), deadline).await {
                Ok(r) => {
                    pages -= r.pages.max(1);
                    let coverage = r.coverage();
                    runs = r.runs;
                    (
                        coverage,
                        r.pages,
                        r.reason.map(|m| {
                            repo.clean(
                                format!("GitHub’s listing was not read completely: {m}."),
                                300,
                            )
                        }),
                    )
                }
                Err(ReadError::Json) => return Err(Problem::Internal),
                Err(e) if e.transient() => {
                    return Err(Problem::NotReadyDetail(
                        "GitHub is unavailable right now. Try again shortly.".into(),
                    ));
                }
                Err(e) if e.status() == 401 => {
                    return Err(Problem::LifecycleConflict(repo.clean(
                        format!("GitHub refused to list workflow runs: {}", e.message()),
                        500,
                    )));
                }
                Err(e) => {
                    pages -= 1;
                    (
                        "unavailable",
                        0,
                        Some(repo.clean(
                            format!("GitHub refused to list workflow runs: {}.", e.message()),
                            300,
                        )),
                    )
                }
            }
        };
        incomplete += usize::from(coverage != "complete");
        inspected.push(json!({"revision":revision,"pullRequestIds":prs,"runs":runs.len(),"coverage":coverage,"pages":used,"reason":reason}));
        for run in runs {
            attempts.insert((run.id, run.attempt), run);
        }
    }
    let observed =
        DateTime::from_timestamp_millis(Utc::now().timestamp_millis()).ok_or(Problem::Internal)?;
    let mut ctx = scope(app, headers, None, "integration.manage").await?;
    let mut ids = Vec::with_capacity(attempts.len());
    let (mut recorded, mut updated) = (0i32, 0i32);
    for run in attempts.into_values() {
        let (id, change) = run
            .store(&mut ctx.tx, &ctx.user, &ctx.tenant, &repo, observed)
            .await?;
        ids.push(id);
        recorded += i32::from(change == "recorded");
        updated += i32::from(change == "updated");
    }
    let result = if !ids.is_empty() {
        "runs_found"
    } else if incomplete == 0 {
        "none"
    } else {
        "incomplete"
    };
    let sync:String=sqlx::query_scalar("INSERT INTO build_syncs(tenant_id,company_id,application_id,repository_id,result,revisions,recorded,updated,synced_by,observed_at)
        VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6::text::jsonb,$7,$8,$9::text::uuid,$10) RETURNING id::text")
        .bind(&ctx.tenant).bind(&repo.company).bind(&repo.application).bind(&key).bind(result).bind(json!(inspected).to_string()).bind(recorded).bind(updated).bind(&ctx.user).bind(observed)
        .fetch_one(&mut *ctx.tx).await?;
    audit(&mut ctx.tx,&Change{tenant:&ctx.tenant,user:&ctx.user,id,key:&key,kind:"repository",version:1},None,"repository.builds_synced","RepositoryBuildsSynced",
        json!({"syncId":sync,"revisions":inspected.len(),"incompleteRevisions":incomplete,"runs":ids.len(),"recorded":recorded,"updated":updated,"result":result})).await?;
    let builds = docs(
        sqlx::query_scalar(concat!(
            include_str!("../build_rows.sql"),
            " WHERE b.id=ANY($1::text[]::uuid[]) ORDER BY b.created_at DESC"
        ))
        .bind(&ids)
        .fetch_all(&mut *ctx.tx)
        .await?,
    )?;
    ctx.tx.commit().await?;
    Ok(Entity(json!({"repositoryId":key,"syncId":sync,"result":result,"revisions":inspected,"scope":SYNC_SCOPE,
        "recorded":recorded,"updated":updated,"builds":builds,"observedAt":observed.to_rfc3339_opts(SecondsFormat::Millis,true)})).into_response())
}
