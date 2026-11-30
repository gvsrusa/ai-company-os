use super::{
    detail::{rows, task_runs},
    *,
};
use aicos_js_json::stringify::ordinary;

fn observation(pull: &Value, checks: &[Value]) -> String {
    let mut entries: Vec<_> = checks
        .iter()
        .map(|c| {
            let item = json!([c["id"], c["name"], c["status"], c["conclusion"], c["url"]]);
            (ordinary(&item), item)
        })
        .collect();
    entries.sort_by(|(a, _), (b, _)| collation::COLLATOR.compare(a, b));
    let ordered: Vec<_> = entries.into_iter().map(|(_, item)| item).collect();
    let value = json!([
        "aicos.pr-observation.v1",
        pull["headSha"],
        pull["checksStatus"],
        pull["checksHeadSha"],
        pull["checksCompleteness"],
        pull["checksTotal"],
        ordered
    ]);
    aicos_workspace::revision(ordinary(&value).as_bytes())
}

pub(in crate::resources) fn pull_dto(mut pull: Value) -> Result<Value, Problem> {
    let checks = pull["checks"].as_array().ok_or(Problem::Internal)?;
    let hash = observation(&pull, checks);
    let mut display = Vec::with_capacity(checks.len());
    for c in checks {
        let mut check = json!({"id":c["id"]});
        for field in ["name", "status", "conclusion", "url"] {
            if let Some(value) = c.get(field) {
                check[field] = value.clone();
            }
        }
        for field in ["app", "startedAt", "completedAt"] {
            check[field] = c[field].clone();
        }
        display.push(check);
    }
    pull["checks"] = json!(display);
    pull["checksObservationSha256"] = json!(hash);
    Ok(pull)
}

pub(super) async fn pull(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let key = uuid_param("pullRequestId", &key)?;
        let row = rows(
            &mut ctx.tx,
            &key,
            concat!(include_str!("pull.sql"), " WHERE p.id=$1::text::uuid"),
        )
        .await?
        .pop()
        .ok_or(Problem::Missing)?;
        let dto = pull_dto(row)?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(dto).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}
pub(in crate::resources) async fn latest_pull(
    tx: &mut Tx,
    task: &str,
) -> Result<Option<Value>, Problem> {
    rows(
        tx,
        task,
        concat!(
            include_str!("pull.sql"),
            " WHERE p.task_id=$1::text::uuid ORDER BY p.created_at DESC,p.id DESC LIMIT 1"
        ),
    )
    .await?
    .pop()
    .map(pull_dto)
    .transpose()
}
async fn related(
    tx: &mut Tx,
    key: Option<&str>,
    query: &'static str,
) -> Result<Option<Value>, Problem> {
    match key {
        Some(id) => Ok(rows(tx, id, query).await?.pop()),
        None => Ok(None),
    }
}
pub(super) async fn task(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result=async {
        let mut ctx=scope(&app,&headers,None,"project.read").await?;
        let key=uuid_param("taskId",&key)?;
        let task=view(&mut ctx.tx,&key,false).await?;
        let runs=task_runs(&mut ctx.tx,&key).await?;
        let repo=related(&mut ctx.tx,task["repositoryId"].as_str(),catalog::REPOSITORY).await?;
        let brief=related(&mut ctx.tx,task["designBriefId"].as_str(),concat!(include_str!("../briefs/brief.sql")," WHERE b.id=$1::text::uuid")).await?;
        let concept=related(&mut ctx.tx,task["designBriefId"].as_str(),concat!(include_str!("../briefs/concepts.sql")," JOIN design_briefs b ON b.id=c.brief_id AND b.approved_concept_id=c.id WHERE b.id=$1::text::uuid")).await?;
        let prs=rows(&mut ctx.tx,&key,concat!(include_str!("pull.sql")," WHERE p.task_id=$1::text::uuid ORDER BY p.created_at")).await?.into_iter().map(pull_dto).collect::<Result<Vec<_>,_>>()?;
        let evidence=rows(&mut ctx.tx,&key,include_str!("evidence.sql")).await?;
        ctx.tx.commit().await?;
        Ok::<_,Problem>(Entity(json!({"task":task,"repository":repo,"designBrief":brief,"approvedConcept":concept,"runs":runs,"pullRequests":prs,"evidence":evidence})).into_response())
    }.await;
    result.unwrap_or_else(|e| e.response(&id))
}
